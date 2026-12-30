Status: reviewed implementation · rev 10 · reviewers: Droid Sonnet 5.5, Droid GLM 5.3, Devin SWE-2 High, Codex Terra, Claude Opus 5.6 · verification: 90 tests passed on Foundry 14.365 and 13.351, live QA pending

# Combat and recovery

Goal: playable, referee-confirmed combat for Domesday, Gothic and Rome on Foundry 13/14. Keep standalone rolls, existing worlds, wound coordinator, unlinked tokens and manual corrections. No redistribution of books. Include smarter rolls, rollable abilities and characteristics, hotbar and a compact combat/NPC view.

## Rules audit and decisions

Use PDF page numbers including covers. Domesday 75,78–90, Gothic 89–90,94–107, Rome 143–144,149–173. Compare special options, abilities and injury tables in a rules reference. Resolve attack vs defence with the four by four grid, doubles before protection, halves per edition below, separate net wounds. Use prose >=10 (Domesday diagram differs), blood for edge/point or Gothic firearm, stun for blunt. Use bands below. Death strictly above END+20 per health chapters (Rome combat wording differs). Domesday recovery below END. Treat blood loss as one wound. Rest/care, rest alone, active/care, active alone intervals in days: D 1/2/7/14, G 1/2/2/7, R 1/2/7/7. Bandage one bleed in two rounds or one trained, Rome untrained save. Special effects requiring choices, treatment, herbs, equipment, movement and narrative consequences are referee adjudicated with editable adjustments and persistent condition tracking.

## Ordered work and acceptance (each step updates z/SPEC.md in the same change)

1. Pure module/combat-rules.mjs and Node fixtures for matrices, free attacks/fumbles, damage threshold, healing, injury table routing, round progression. Extend weapon and ability models/templates additively. Defaults prompt for unknown weapon class. New DialogV2 modifier preview with presets, quick roll, labelled terms, roll visibility and named ability/characteristic checks, safe hotbar by UUID. Keep old text/ranks.
2. Add a validated journal operation for expected snapshot -> replacement of numeric wounds plus optional encounter metadata. Preserve exact legacy replay shape when absent, projection, fork and token override semantics. Bound fields, compare full state and revision, use stable event keys in accepted history for duplicate prevention across reload. Fail closed on full track, stale edits or unavailable coordinator. One revision for damage plus bleed/status. Undo latest via compensating GM action. History from receipts. Keep permission checks on authoritative writes.
3. Foundry adapter and compact sheet view. Chat attack to one exact token, owner/GM defence with weapon/shield choice, GM reviews linked results and rolls special table/damage, confirms target and editable effects. Treat chat as untrusted suggestions, never automatic writes. Preserve visibility across follow-ups, escape labels. Handle cancelled, stale and repeated actions. Offer free attacks, next attack bonus and fumbles. Injury manager records penalty, duration, treatment and recovery with referee overrides. Apply relevant penalties to rolls.
4. Active GM tracker hooks on forward round boundaries, deduplicate linked actors and journal events per combat/round, handle rewind, jumps and failed writes explicitly. Tick bleeding, stun and bandaging. Downtime dialog uses elapsed days, rest and care with preview and GM confirmation. Preserve manual controls. Update README and QA guide.
5. Run node --check across modules and tests, Foundry-backed node --test tests/*.mjs, static action/template/lang audit and exercise adapters with fixtures (permissions, privacy, duplicate clicks, races, missing targets, linked/unlinked, retries, overrides, undo). Report live Foundry coverage separately. Review full diff including new files before commit and normal push.

## Review ledger

### Plan round 1
Terra found no blockers in journal or sheet scope. Detached Droid processes died, reran foreground. Sonnet 5.5 raised authorization, event identity, rejection handling, compatibility, downtime accounting, roll bands, history growth, ledger and roll/injury integration. Accepted below. The first review populates this ledger. Verification gates commit.

### Binding implementation decisions
- Keep v1 receipt envelope and protocol including retries, require backup, all clients closed, restart and matching versions before use. No downgrade after new events. Only active GM initiates automatic actions. Only GM senders may submit new encounter operations, checked before queue and before persistence. Reject locally before pending storage too. Legacy owner operations unchanged.
- Keep request IDs random. Store bounded event string in new operation with expected revision and complete prior state. Replay checks prior accepted event in this scope only, revision and state. Stale or duplicate yields existing conflict receipt. Malformed input invalidOperation. Full track rejected in UI before submission. Carry optional structured conditions in journal state through legacy operations, cache, fork baseline and numeric overrides without adding keys to old records. Keep free text intact. No compaction. Skip idle ticks, cap conditions and notes, measure 500 events.
- Downtime covers a single declared interval common to existing wounds, apply complete periods only, show leftover days to GM to carry forward manually. Keep existing heal and bleed buttons independent. All ordinary slots plus accumulated loss heal together except marked exceptions.
- Rome half hits round down (PDF 151), Gothic default up, Domesday up. Use existing rollOutcome conventions for ordinary checks, combat 96+ critical failures for Domesday/Rome, Gothic ordinary bands. Penalties via named roll stack. Attack flags on roll message, separate reply referencing original ID. Structured roll results. GM confirms against original actor/token and equipment, no trusting chat formulas. For private exchanges GM can roll defence, never widen recipients. Self-only rolls remain standalone if GM cannot see them.
- GLM 5.3 also raised event identity, replay rejection, HP isolation, audit order, SPEC timing, pending ticks, legacy weapons and undo. Accepted. Keep random transport IDs because operations own event identity across GM senders. Damage threshold is distinct from critical bands. Host verified matrices, intervals and bands before code against pages above. Use existing inclusive critical tenth convention. Optional tactics and rank-specific saving throws are entered by referee in labelled modifier field. Preset replaces situational value. Update SPEC alongside corresponding implementation, one change set.
- Use compact DialogV2 from character sheet, blank weapon class until selected at attack, no schema choices. Reject positive wounds without a blank or zero ordinary slot. Undo last successful local revision by restoring prior complete state (or baseline), CAS against latest revision, never erase event keys. One downtime revision per confirmed period. Tracker serializes locally, skips rewind, warns GM on jumps or pending/blocked/conflict with exact actor and round and offers manual round replay by key. No independent retry storm. Stable event key uses original attack message ID or combat ID plus round, scoped by actor. Idle rounds require no receipt unless effect active.

### Plan round 2 and rules reference
Terra clear on plan consistency. Sonnet 5.5 requested replay signature, exact bands, tables and pending UI below. Accepted clarifications. Fork event IDs deliberately start fresh per scope. Retain v1 transport with coordinated restart because changing it strands persisted retry requests. Old software cannot interpret any new op, so backup and closed clients remain mandatory.

PDFs reviewed locally by host. This is the fixture oracle. Rows attack, columns defence in order critical success, success, failure, critical failure (D 78, G 95, R 150).
|A / D|CS|S|F|CF|
|---|---|---|---|---|
|CS|miss|hit|serious|critical|
|S|free|miss|hit|serious|
|F|free|defender +10 next attack|miss|half|
|CF|free and fumble|free and fumble|fumble|fumble|

Use combatOutcome(roll,target,edition) overriding rollOutcome at 96–100 for D and R even above 90. Gothic uses fail above 90, critical fail otherwise for 96–100. All editions ordinary 1..floor(target/10) critical success subject to 96+ precedence. Free attack uses failed defence, no options, Gothic missile allows movement instead. Serious and critical double damage. Table d100 routing by PDF page:
|Edition|Serious cutting / blunt|Critical cutting / blunt|Fumble hand or thrown / missile / firearm|
|---|---|---|---|
|D|88 / 88|89 / 89|90 / 90 / n.a.|
|G|104 / 104|105 / 105|106 / 106 / 107|
|R|168 / 169|170 / 171|172 / 173 / n.a.|

G firearm uses penetrating track subject to referee confirmation. D/R critical 90–92 missing → referee ruling, never interpolate. Prompt for table specifics, secondary saves, additional bleeding, damaged limbs, stun, treatment, permanent loss, instant death and narrative effects. Record GM adjudication, no automatic surgery. D Medicine 69,75 rank shortfall −10/rank, treatment usually 20 minutes, herbal care qualifies. G 89–90 Medicine for rest, Surgery also fast bandages. R 143–144 physician, untrained bandage requires save. No inferring training from free text.
Optional tactics D 86–87, G 102–103, R 163–167 are manual declarations. Examples D Heavy Blow −20 AS plus 1d10, Feint −10 AS/DS and enemy DS −20 with +2 damage, Defensive Stance +30 DS, Rapid Strike +20 initiative −10 AS/DS. Manually assign split defence, single weapon R −10 AS or DS, style, shield, range and situation modifiers. Do not combine optional actions on free attacks.

Implement outcome(state,operation,revision,events) in wound-journal at proposal and replay before pure applyWoundOperation. Pass previous local revision (index on replay, head.revision on proposal), Set of operation.event from preceding accepted encounter requests in current stream, initially empty. Canonical optional state.encounter after wounds,bloodloss, containing conditions, bandage, stun and flags. Preserve through validState, projection and overrides. Only add key when present. New op fields type, event, revision, before, after, label. Exact CAS before/after via validated state. Sheet and desk gate pending/blocked via woundStatus, refuse overlapping clicks with feedback, keep existing retry controls. Never silently enqueue behind blocked.

GLM 5.3 raised target sources, downtime gating, critical guard and SPEC timing. Accepted. Choose actor attribute per characteristic check. Ability selects attribute with configurable numeric bonus per rank (Roman I–V or number, unknown zero) plus fixed modifier, or custom formula. No parsing text as formula. Downtime requires no active bleed, bandage, stun, timed round effect or death. GM resolves these first. Permanent conditions and excluded slots remain until explicitly treated. Combat bands above intentionally override target guard in D/R. SPEC timing corrected.

Round timing: bleed first then finish bandage. One round of stun blocks the next round, track via expiry counter with current partial round included. Manual bleed remains an explicit extra tick with warning when tracker automation enabled. Undo never reopens keys. GM must verify narrative effects and resolve outstanding manual consequences. Include optional automated ticks via world setting, default off for existing worlds. All UI event entry points check owners or GM and validate input. No automatic status writes on data preparation.

### Plan round 3 — stop before implementation
Terra found no outstanding consistency defects. Sonnet 5.5 flagged missing undo identity, corrected reapplication and full-track handling. GLM 5.3 found a conflict between automatic healing exclusions and the ordinary Heal button. Both Droid runs verified their requested models and returned ok. No independent PDF review. Host baseline passed 46/46 on Node 24 with Foundry 14.365 (Node 22 lacks Error.isError). These dispositions have not received confirmation.

- Accepted Sonnet's identity concern. Use undo:<accepted local revision number> as the compensating event, CAS against current head. The original attack remains consumed. A deliberate GM correction immediately after undo uses correction:<original attack message id>:<undo revision>, checked against the latest successful undo of that attack. Never create this key from an ordinary replay click. Test duplicate clicks, stale correction, undo, correction and replay. On full track show remaining damage and explain manual recording in injuries and numeric adjustment by GM. Never silently combine separate wounds.
- Accepted GLM's exclusion concern. Preserve existing owner permissions, but route both manual healAll and downtime through a common exclusion-aware reducer. Store excluded slot indices in encounter metadata and clear only on explicit treatment or removal of that wound. Existing revisions without metadata retain exact previous behavior. Test every healing path including socket submissions and inherited state.
- The remaining issues cross operation boundaries. Before resuming, split verification into an event lifecycle transition table (attack, duplicate, undo, correction, fork, retry) and a healing entry-point matrix (manual, downtime, owner, GM, excluded, legacy). No implementation or build review yet.

### Isolated wound review follow-up
[Wound operations review](wound-review.md) revision 2 supersedes the preceding wound decisions. In particular, use the last successful local revision plus complete state for encounter comparisons. Physical numbering still includes rejected receipts. Both lifecycle and healing designs cleared the three-model review. This follow-up did not review a build.

### Implementation review, rev 5 → 6

- Terra found chat flags could misrepresent outcomes. Recompute against the message die and current equipment and show the breakdown before GM approval. Terra confirmed the change and ran 16 focused tests.
- Droid Sonnet 5.5 found duplicate defence and empty downtime writes. Require the first eligible defence before and after prompting and on GM resolution. Avoid unchanged downtime. Sonnet confirmed these changes.
- Droid GLM 5.3 reported no blockers and ran 73 tests. Its initial dialog observation predates the final desk renderer. The installed Foundry options object is frozen. The desk now implements _renderHTML directly.
- Devin SWE-2 High broad run blocked on a permission check. Its partial comments on old desk rendering and the missing test renderer were superseded by the current implementation and passing installed-core fixture. Accepted the deterministic round replay check. The completed repository-only review raised fractional fields, a negative slot treated as full, and counterattack cancellation consuming a parent. Explicit integer validation supplements HTML step and validity checks. Treat nonpositive ordinary slots as reusable. Post a counter before committing and store its ID in the winning parent operation. Only that counter can resolve.
- Host measured a 500-receipt synthetic replay at about 3 ms and 252 KB serialized without conditions. This is a local example, not a bound on world size. Tested Node 24 with Foundry 14.365, including the existing forwarding fixture, template compilation, key and action checks. No live-world or v13 run.

### Implementation confirmation, rev 6

Droid Sonnet 5.5, Droid GLM 5.3 and Devin SWE-2 High all returned clean on the scoped confirmation covering numeric validation, slot reuse, counter cancellation and winning receipt, round replay, first defence and roll verification. Terra separately cleared the chat verification changes. Confirmed the latest build with 74 passing tests, including a cancelled counter, an orphan card, negative slot reuse and deterministic round rejection. Syntax and template checks passed. Checked 15 distinct sheet template actions including core editImage. No live multiplayer run or v13 installation was available for verification. See phase-7-checklist.md for manual coverage.

### Pre-merge review, rev 7

Claude Opus 5.6 reviewed the branch and ran the suite against installed Foundry 14.365 and 13.351, so the earlier notes about a missing v13 installation no longer apply to automated tests. Fixed: raw coordinator codes and duplicate conflict notices in chat, desk and round tracking; the injury note limit, which core strips from dialog content; desk controls staying disabled after a GM reconnects; Shift-click on hotbar shortcuts, since core passes no click event to macros; and public error cards for private invalid damage rolls on v13. The one v13 test failure was a missing HTMLElement in the desk fixture. Hotbar shortcuts created by earlier builds keep the old command. Delete those macros and drag the control again. Live multiplayer QA remains open on both versions.

### External review of a55efd6, rev 8

Scope: commit a55efd6 first, then the module and template diff from 35a23bf. Codex (`ask`, default model) and Droid GLM 5.3 (model verified by the wrapper) both returned ok. Both checked the five fixes against the installed 14.365 and 13.351 source and found them sound, with no P1 or P2 defects. Codex had no findings.

- Droid P3-1, folded. If the browser could not store a wound request, it was dropped but reported as a write that would retry. The service now raises `storageFailed` with its own message. The mapping predated a55efd6.
- Droid P3-2, rejected. Open sheets and desks re-render when any user connects or disconnects. The event is rare, the render is cheap and the sheet already did this.
- Droid P3-3, no change. The target's player cannot see a GM-only or blind attack, so the GM defends. This is the documented behavior in README.md.
- Both noted that the tests stub core's visibility and dialog rendering. Those links were checked by reading core source, so live QA still has to cover them.

A search of every card creation, maxlength attribute, macro event use, status hook and raw error message in module/ found no further instances of the five defects.

### Pasted review, rev 9

Seventeen findings (10 P2, 7 P3) from a review supplied without the reviewer's name, covering the branch against 35a23bf. Each was checked against the code and installed core source on 14.365 and 13.351.

- Folded as reported: 2, 4, 6 to 17. Invalid recovery input now keeps the dialog open. A locked hotbar is respected. Combat, desk, recovery and setting text comes from lang/en.json, while stored outcome ids stay raw. Sheet and combat targets, health status, the extra-bleeding prompt and healing intervals each have one definition. Unused roll options are gone. The desk retitles on rename and is not reused while closing. README, SPEC, the damage-type field and escaped notices are corrected. Dice icons are draggable.
- 1, rejected. Core sends delta requests to the ActorDelta, but EmbeddedCollectionDelta.createDocument sets the item's parent to the synthetic actor. Running that method from both installed versions returned the synthetic actor. Item hooks therefore already match entry.scope and the desk's actor.
- 3, partly folded. Healing is now offered only when a non-excluded wound is above 0, and downtime uses the same test. Blank slots still become 0 inside healStep: stored revisions replay through it and are compared exactly, so preserving blanks would make existing histories invalid. A test covers such a history. The macro API is not gated.
- 5, partly folded. Core catches hook errors, so the drop logged an error and then created core's sheet shortcut. The lookup is now non-strict, which removes the error and keeps the sheet shortcut. Roll shortcuts for items inside compendium actors remain unsupported, since the hook must answer before such an item can be loaded.

### Second pasted review, rev 10

Five findings (1 P2, 4 P3), reviewer not named, against 43d5588.

- Truncated language keys, folded. Comparing each new combat key with its text found 11 cut short. Those were renamed, along with one containing a literal 0 and one near duplicate. The keys were never on develop, so no released key changed.
- Combat Desk button, folded with a correction. Core disables every form button on a sheet the viewer cannot edit, in 14.365 and 13.351, so observers saw a disabled button rather than an enabled one. The button now appears only for owners, the same test the desk uses.
- Attribute drag markers, folded. They appear only on editable sheets, so observers no longer get a grab cursor.
- CLAUDE.md edition note and the SPEC 1.3 signature, folded.
