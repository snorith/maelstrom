# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

An unofficial **Foundry VTT game system** for the Maelstrom RPG (Domesday / Gothic / Rome),
targeting **Foundry v13 (13.347+) and v14**. Rewritten in 2026 from a Foundry-v9 codebase —
the rewrite's plan, behavioral spec, and manual QA checklist live in `z/` (see `z/PLAN.md`
and `z/SPEC.md`; `z/SPEC.md` is the contract for what the system must do).

**There is no build step.** The repository root IS the system directory: Foundry loads
`module/*.mjs` (plain ES modules), `styles/maelstrom.css` (plain CSS, native nesting),
`templates/*.hbs`, and `lang/en.json` directly. No TypeScript, no SASS, no bundler, no
`node_modules` needed to run.

## Commands

```shell
(for f in module/*.mjs module/*/*.mjs; do node --check "$f" || exit 1; done)   # syntax (node --check reads only its first file; the subshell keeps the failure status)
node scripts/check-load.mjs       # imports the entry module; catches circular-import crashes
mise install                      # node 24 — needed only for release tooling/scripts
```

Regressions use Node's built-in test runner with installed Foundry v13/v14 fields
and custom-socket forwarding: `FOUNDRY_APP_PATH=/path/to/resources/app node --test tests/*.mjs`.
Worker clients and database transport/sheet enrichment fixtures do not
replace live-world verification. Further verification is: `node --check`, the static audit pattern in
`z/phase-7-plan.md` (actions ↔ handlers, lang keys, field paths, PARTS paths), and the
manual checklist `z/phase-7-checklist.md` run inside Foundry.

To develop: symlink or clone this repo as `<FoundryUserData>/Data/systems/maelstrom`
(directory name must be exactly `maelstrom`), edit, reload Foundry (F5). See README_DEV.md.

## Architecture

Entry: `system.json` → `esmodules: ["module/maelstrom.mjs"]`, whose single `init` hook
registers everything: data models (`CONFIG.*.dataModels`), document classes, sheets,
settings. `migrateWorld()` runs on `ready` (GM only).

- **Data schemas**: `module/data/*-data.mjs` — `TypeDataModel` subclasses. Types are
  declared in `system.json` `documentTypes` (no template.json — deprecated in v14).
  `CharacterData.prepareDerivedData()` computes `attributes.*.current`, `hp.*`
  (max = endurance + 20; wounds = sum of the 11-slot array whose LAST slot is bloodloss
  damage). `hp` is persisted schema so token bars can bind to it, but always recomputed.
- **Legacy migration**: two layers. Per-document shape fixes in each model's static
  `migrateData` (runs automatically on load AND on update deltas — this is why wound
  inputs submitting `{0:…,10:…}` objects get coerced to arrays). Worlds from v0.3.3
  stored the slots under bracketed keys (`{"[0]":…}`), which are read the same way. One-time world-level
  fixes in `module/migrations.mjs` gated by the hidden `systemMigrationVersion` world
  setting (e.g. legacy weapon `system.order` → core `sort`, read from `_source`). The version is
  stamped only after each write is read back: core also returns normally when a
  hook refuses an update.
  WeaponData deliberately retains nullable `order`: v14 prunes undeclared source
  keys before ready. Successful sort writes atomically clear it to null so retries
  cannot undo subsequent manual sorting. Already-stamped worlds require explicit
  recovery (README_DEV.md), not an automatic migration-version reset.
  `migrateData` must stay idempotent; blank-string numerics must become `null` BEFORE
  NumberField cleaning (`Number("") === 0` would turn "no value" into a 0 override).
  On v14 `cleanData` runs BEFORE `_preUpdate`: Actor.cleanData merges partial wound
  objects using the cleaning source before system migration converts them to arrays.
  v13 migrates even before cleaning, so the instance Actor.update override preserves
  raw indexed edits as well. `_preUpdate` is only a compatibility fallback.
  On v14 synthetic actor.update also runs Actor.cleanData before the outgoing
  request is rewritten to ActorDelta. Live synthetic-token persistence still needs QA.
- **Wound coordination**: `wound-journal.mjs` owns immutable revision streams and
  request deduplication; `wound-service.mjs` supplies authenticated GM socket transport,
  server-backed reads, and durable in-tab requests with automatic retry.
  Each GM window queues requests per actor. Non-retryable errors retain the request
  in an explicit blocked state; manual retry after correction reuses its ID.
  `wound-database.mjs` scopes expected-collision acknowledgement handling to registered
  revision creations, leaving other core requests/errors unchanged. It reads fresh
  initial baseline numerics and token overrides from storage, then uses CharacterData
  to migrate/clean them. Explicit world index fields are required for these reads.
  Derived preparation uses a full-content-checked projection cache; authoritative
  commit reads always replay history. Never cache validation by last revision ID
  alone, which would miss same-ID corruption or changed inherited history.
  A fixed embedded equipment-item ID claims each next actor-scoped revision.
  Core serialized duplicate-ID rejection arbitrates competing/late writers.
  Players own their characters, so the server lets them create, change and delete
  these records (the item class refuses them only on the client that calls it). The same holds
  for the stored wound numbers and the repair epoch: a player's write of the numbers on a character
  with a history, or change of the epoch on any, is reported from `updateActor` (a token's arrives there through
  its synthetic actor). The epoch is compared with the one last seen, since a whole replacement of the
  flags shows nothing of what it drops. A player-made copy under an ID of a token's base actor is
  discarded, not deleted, and never kept: deleting it leaves the base record deleted for the token. The active GM always warns, naming the user. It removes a record it
  saw a player create (unless valid records were since built on it) and recreates
  a record at the moment a player deletes it, from the deleted document. A rewritten record is only reported. Never restore from a
  copy kept earlier: it goes stale (second GM, lost reply, import) and putting it
  back destroys valid history. Two designs that did were rejected (`z/review-fixes.md`).
  A kept player-made record is recreated like any other when its author deletes it. That it
  was kept is remembered (`keptForged`) and it is not judged again; one never judged is judged then, as when it is
  changed: it stays when it sits under the ID its revision belongs to and a record no player made
  follows it, and is known as kept from then on. Whether the whole history reads is not asked: unrelated
  damage would fail that. A gap under an ID of a token's base actor is always closed, whatever was deleted there.
  A token's commit waits while its base actor's records are being put back.
  Deleted records of an actor wait together and are judged in its queue, whatever request or
  user they came from: core removes a whole batch before it reports any, and a second deletion
  can arrive while the first is being undone.
  Core returns normally when a hook refuses a deletion, so each removal is checked:
  a stray item that cannot be cleared blocks the request (`recordBlocked`).
  Never persist an asynchronously computed wound snapshot back to Actor.system:
  journal history is authoritative, projected by CharacterData.prepareDerivedData.
  First edit snapshots the old numeric baseline; unlinked tokens and imported clones
  branch from inherited history. Keep all revisions, including conflict outcomes:
  deleting old receipts would make delayed requests unsafe. No automatic compaction.
  The one exception is `repairWoundJournal`, for an invalid journal only: it changes the
  actor's `woundEpoch` first, so requests made before the repair are rejected. Before
  that, a token's own copies and deletions of its base actor's records are discarded
  (never valid, and it writes no epoch when that alone mends the history). `woundRepairPlan`
  plans as if that were done and sets `restores`, so the GM is asked about what will happen.
  A broken history whose first record names a parent that cannot be read, or none,
  is repaired to the stored numbers: no other readable history is adopted. Whenever a repair
  leaves only stored numbers the plan is `uncertain`, so the GM is told.
  `inheritedHead` picks the stream a copy or token starts from. Streams of a token's
  former Represented Actor are ignored; anything ambiguous fails closed.
  No leases/release/recovery for journal operations. Reload/reconnect resumes pending
  requests with unchanged IDs. Old unpublished lease data is inert; deployment must
  close old clients and restart once. README_DEV.md describes the legacy-pending
  exception, raw-source/export compatibility, and privileged API bypass boundary.
- **Documents**: `module/documents/actor.mjs` owns standalone rolls and the targeted
  attack entry point. `module/documents/combat.mjs` coordinates the exchange between
  actors and chat cards. A card's author can delete or alter it: never treat a card as
  proof. A counterattack depends on the parent attack's wound record, which the GM's
  commit checks again (`requires`, kept out of the stored operation), and not while a
  record of that history is being put back: the shortened history can read as valid. The active GM
  records each attack as posted, and the defence selected for it when that defence is
  posted (whether or not the attack can be resolved at that moment: its author controls that), in the hidden `exchangeLedger` world setting, which players cannot write. An
  attack that stops matching its record is void; a recorded defence that stops matching
  is withdrawn and rolled again only by a GM. So is one that no longer qualifies (its
  author lost the character, or a GM changed who sees it). The GM's new roll names the one it
  replaces (`replaces`): a GM roll that merely competed with it does not count. Replacements are followed by what they name, not by chat order, which follows a time the author supplies. Cards on screen are
  drawn again when a character's ownership changes. No other card can take a recorded one's place.
  An attack with no record cannot be defended or resolved at all, and every client
  compares the card with its record again whenever it is used, Correction included. The GM's
  working copy of the record is kept until the stored setting is seen to match it; a refused
  or failed write is tried again. One write at a time: while one is on its way, storage says nothing about a later copy. A window that stops being the active GM drops its copy and
  starts no further write (one already sent cannot be recalled). It keeps the withdrawals that never
  reached storage, and stores them when it is active again (the audit on taking over queues them).
  A trimmed record is never stored before the boundary that covers what it drops. An evicted record is
  kept as spent, and when spent records are forgotten the `exchangeFloor` setting keeps
  the server's creation time of the newest one: no older attack is learnt again. The audit
  reads the 300 newest attacks by the server's creation time (the chat log follows a time the
  author supplies) and records the rest as spent, by ID (a boundary in time can be tied, and
  Foundry 14 fills in a missing creation time on update). Only a card seen as it is posted is
  learnt without a creation time, and not a player's posted under an ID it chose (`keepId`), also when an update makes it an attack later: that is a card posted again. A lost
  record must never be worth anything to a player. The record is not private storage:
  the server sends every chat message to every client, whispered or not, and Foundry
  has no world storage that players cannot read. `module/ability-rolls.mjs` adapts Foundry visibility modes,
  dice fulfilment, roll presentation and macros. `module/roll-target.mjs`
  supplies the named target terms for both sheet rolls and combat. Keep `module/rolls.mjs` free of
  Foundry imports. Its shared d100 bands drive previews and outcomes. Rolls ≥96
  fail, critically when the target is ≤90 or combat uses Domesday or Rome.
  Otherwise rolls ≤ floor(target/10) critically succeed. Named terms floor at zero.
- **Recovery**: `module/recovery-service.mjs` owns encounter commits, round tracking
  and status notifications. Rounds are tracked from the live `combat.round`, not
  `combat.previous`: core rolls the round over in memory, without an update, when the
  last combatant is deleted on its turn. A round is applied only to the state it had
  at the boundary. `module/apps/recovery.mjs` owns the dialogs and GM
  action registry used by the combat desk. `healStep` and `healDays` in
  `module/encounter.mjs` replay stored revisions: changing their results (including
  blank slots becoming 0) invalidates existing histories. Gate no-op healing with
  `canHeal` instead.
- **Sheets**: ApplicationV2 + `HandlebarsApplicationMixin` (`module/apps/`). PARTS per
  template file, `static TABS` + `_prepareTabs("primary")`, declarative `actions` map
  instead of listeners — a `data-action` in a template MUST have a matching entry in
  the sheet's actions (the Phase 7 audit checks this). ALL display logic (zero-blank
  numbers, flavour label swap, tooltip HTML, sorted item lists) is computed in
  `_prepareContext` — there are deliberately NO custom Handlebars helpers.
  Item tooltip notes must pass through TextEditor.enrichHTML with the item's
  ownership setting; HTML sanitization alone does not remove secret sections.
- **Drag-sort**: weapon rows rely on ActorSheetV2's built-in drag/drop — `class="draggable"`
  + `data-item-id` is the entire wiring. Don't add manual DragDrop.
  Core redraws discard typed text: `_preSyncPartState`/`_syncPartState` carry unsaved fields
  over (`module/apps/unsaved-text.mjs`, shared with the item sheets), and wound numbers have separate drafts. A native `change` can fire while core
  replaces a focused input, so check the render state before acting on one. The biography is
  saved only by its own editor (`#saveBiography`), never with the rest of the form. Saves by others are collected while it writes
  or asks (the same user's other window counts as another), and what it stored itself is not asked about. Limited viewers get only the header part.
- **Dialogs**: `DialogV2` only (`module/apps/modifiers-dialog.mjs` uses
  `DialogV2.wait` with `rejectClose: false` so dismissal = cancel).

## Conventions and constraints

- **No jQuery, no external assets** (fonts included), no `@ts-ignore`-era idioms —
  `actor.system`, namespaced APIs (`foundry.documents.collections.Actors`,
  `foundry.applications.ux.TextEditor`), async `roll.evaluate()`.
- CSS is scoped under `.maelstrom`, colors ride v13 theme variables (works in
  `.theme-dark`); no `@layer` wrapper of our own — v13 auto-wraps manifest
  stylesheets in the `system` cascade layer, which already orders them above core.
  Never set `display` on `.tab` sections — core toggles their visibility.
- Active Effects are not supported by this system: no AE UI is provided, and
  derived fields (`attributes.*.current`, `hp.*`) are recomputed in data
  preparation so they are not AE-targetable.
- `lang/en.json`: add keys, never repurpose existing ones.
- Game flavour (world setting `characterSheet`: 1 Domesday / 2 Gothic / 3 Rome)
  selects combat outcomes, damage and recovery rules as well as the Favour/Renown
  label. Read it through `edition()` and keep new flavour logic keyed on it.
- The Arion Games trademark/legal text (module header, settings hint, README) must be
  preserved verbatim **per location as inherited from v0.3.3** — the README's public
  wording has always differed slightly from the module header; that divergence is
  historical, not an error to "fix".

## Releasing

Bump `version` in `system.json`, `package.json` and the `src/system.json` tombstone (also the
download URLs), commit, tag `v<version>`,
push the tag. `.github/workflows/release.yml` verifies tag == both manifest versions and that the
entry module loads, stamps
`download`/`manifest` URLs, zips the system (archive root = system root), and publishes a
GitHub Release. The installable manifest URL is
`https://github.com/snorith/maelstrom/releases/latest/download/system.json`.

**Do not delete `src/system.json`.** It is a tombstone: every pre-1.0 install polls that
raw-GitHub path for updates. It carries BOTH legacy (`minimumCoreVersion`) and modern
(`compatibility`) keys so old Foundry clients refuse the incompatible update. It does not
move anyone to the Releases channel: a v0.3.x install has no `id` in its manifest, so
Foundry v13+ does not load it at all, and those users reinstall from the manifest URL
above (README.md says so). It is not part of the installed system.
