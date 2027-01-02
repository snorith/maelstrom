Status: implemented and reviewed · rev 2

# Whole-repo review fixes (v1.1.0)

Three independent reviews of develop at 2e7ab6f. Every claim was checked against this code and the
installed 14.365 and 13.351 source. Item numbers are used in commits and tests.

## Release
R1. Published v1.0.0 cannot load (circular import, fixed on develop). Bump system.json, package.json
    and the src/system.json tombstone to 1.1.0, including the tombstone download URL, which would
    otherwise send legacy v13+ clients to the broken zip. README changelog.
R2. Release workflow: import the entry module under stubs before zipping, check tombstone version and
    download against the tag, pin both actions to commit SHAs.
R3. HUMAN GATE, not done in this change: live smoke test, tag v1.1.0, verify the public manifest, and
    only THEN merge to main. Main serves the legacy update channel, so merging first would point old
    installs at a release that does not exist yet.

## Wound history
W1. Choosing the inherited stream. Own scope always wins. For a token: ignore streams found only in
    its delta that belong to a different actor id (Represented Actor changed); then the single leaf
    among delta-only streams; then the base actor's own stream; then the general rule. General rule:
    single leaf, after dropping a world-actor leaf when a token stream of the same actor id is
    present (an exported token). Anything still ambiguous fails closed. Token base scopes are always
    supplied, not only when numeric overrides exist. Stored records do not change.
W2. Creating a journal-flagged item outside createWoundRevision is refused in _preCreate. The active
    GM also removes a journal record whose creating user (server-supplied) is not a GM. Honest-client
    enforcement: a modified client can still write; the GM backstop limits it.
W3. GM-only "Repair history" desk action, shown only for invalidJournal: confirm, delete the actor's
    journal items, and store the last verifiable numbers as the new baseline. Conditions, bandage,
    stun and undo history are lost and the dialog says so.
W4. Compendium actors: new "unsupportedActor" status disables wound controls with an explanation;
    submit refuses before saving; saved requests for them are dropped on load.
W5. Persist the cleared blockedError before resending.
W6. Token HUD edits of hp are refused with a notice (modifyTokenAttribute).
W7. Character migration: primitive wounds/initiative skip their own branch only; languages:null
    adopts the "languages:" data; wound array initial becomes a function.

## Rounds and combat
C1. Track the last observed round per combat from the in-memory round, on updateCombat and on
    combatant create/update/delete, seeded at ready. Deleting the last combatant on its turn rolls
    the round over in memory with no updateCombat, so combat.previous misses it.
C2. Compute each actor's before/after at the boundary. Queued jobs chain onto an unfinished earlier
    job for the same actor. If the actor's state differs when the job runs, warn and do not write;
    the GM uses Round.
C3. GM handover mid-pass: one warning naming the unprocessed actors.
C4. Round button: only for a combatant; uses a combat containing the actor, asks when several do.
C5. Counterattack: recheck the parent receipt immediately before the commit. The two actors have
    separate journals, so an undo landing after that check is not blocked; recheck after the commit
    and warn the GM to undo the counter too.
C6. Validate the attack card outcome in binding(). Show the zero-floor note on combat cards.
C7. Injury saved without changes writes nothing, so Undo and Correction stay available.

## Sheets and desk
S1. Desk closes, and never renders content, once the viewer is not an owner. Also listens to the base
    actor (core emits no updateActor for an unlinked token when its base changes) and to user updates.
S2. Limited viewers get portrait and name only; a live downgrade removes the other parts.
S3. Unsaved text survives a redraw: typed-but-uncommitted inputs and textareas are captured in
    _preSyncPartState, restored with their selection in _syncPartState, and submitted on focusout if
    the browser fires no change. A part with an open ProseMirror editor is not redrawn until it closes.
S4. Wound inputs with validity.badInput are neither drafted nor submitted; warn and keep the draft's
    original expected value.
S5. Observers see no roll, create or delete controls that do nothing.

## Not changed, needs a decision
- Public defence cards show NPC target numbers (SPEC 1.3 asks for named terms).
- Unlinked player tokens are Foundry's default. README explains linking player characters.

## Verification
A regression test per behavioural item, shown to fail on develop where practical. Full suite on
14.365 and 13.351, syntax, language/action audit. Live multiplayer QA stays a human gate.

## Rev 2 amendments
These override the items above. Sources: Sonnet plan review (P1-P8) and the advisor model (A).
- W1 (A, P): the actor's own stream always wins before any filtering. Former-actor streams are dropped
  before parents and leaves are computed. All streams are still validated, so corruption fails closed.
- W2 (A, P3): core copies the operation before _preCreate, so our own creates are recognised by record
  ID and request ID. The GM backstop runs in the actor's queue and removes only the newest revision of a
  stream. If something was already stacked on it, the GM is warned and corrects the
  wounds with the normal controls; Repair is only for a history that cannot be read.
- W3 (A, P2): active GM only, in the actor's queue. Step 1 writes the recovered numbers and a new
  flags.maelstrom.woundEpoch. Step 2 deletes the records. A crash between them leaves the journal invalid
  and repair can simply be run again. Requests carry the epoch they were made under; a mismatch is rejected
  as historyReset and never applied, so a lost-acknowledgement bleed cannot be charged twice. On a token
  only records owned by its delta are deleted (deleting inherited ones leaves tombstones and a gap); a
  broken base must be repaired first. Residual: a create already in flight can still land afterwards. A
  gap fails closed and can be repaired again.
- C1 (P1, adapted): track the in-memory round, observed in a microtask after combatant hooks because core
  rolls over after them. A lower round without a round change in the update is core re-reading its source
  and is ignored. On reload with an unsaved rollover, warn instead of guessing. Tracking only the persisted
  round, as P1 proposed, would report a false jump when Next Round follows a rollover.
- C2 (P4): a chained job starts from the earlier job's computed result. Processed events are checked first.
  One unreadable actor does not stop the others.
- S1 (P7): also close when the token is reassigned, relinked or deleted, or its scene is deleted.
- S2 (A, P8): losing all visibility closes the sheet. This is presentation only; core still sends the data.
- S3 (P5): restore selections only on text inputs and textareas. Redraw a skipped part on the editor's close.
- S4 (P6): bad input marks the draft invalid instead of leaving the older one submittable.

## Implementation review, round 1
Sheets and release (Sonnet): six findings, all fixed. The serious one was that a biography editor kept
open across redraws submitted its older text with any other field.
History, repair and rounds (Opus): five findings.
1. Fixed. A repaired token could inherit the base's wounds and conditions, because core drops values equal
   to the merged source. Numbers are written with diff:false, a repaired token no longer inherits, and
   nothing is deleted until the token's own data holds the numbers.
2. Fixed. Repair no longer falls back to a former actor's stream.
3. Declined. After an unsaved rollover is re-read, the stored round goes 3, 4, 5: two boundaries, two ticks.
4. Fixed. Receipts are checked before the epoch.
5. Plan corrected (W2 above).
Residual: a token repaired and then given a different Represented Actor that has no wound history shows
the repaired numbers, as any stored token override does.

## Cleanup and implementation review, round 2
Four cleanup lenses (Sonnet): shared helpers and one history replay per round instead of two. Skipped as
not worth the change: a shared state comparison, a source-item helper, a flag for the repair action.
Repair and rounds (Opus, on both cores' real client classes): four findings, all fixed.
1. A reply lost with the connection blocked the actor's queue until reload.
2. An actor made from a repaired, unedited token took the base actor's wounds.
3. Repairing a reassigned token deleted the former actor's readable history.
4. Repairing a base actor retired its tokens' waiting requests.
Rounds: no defects. 218,638 reads against the old reader: no differences outside the intended cases.
Sheet and desk (Opus, real sheet and core in a browser, both versions): six findings, all fixed.
1. A redraw submitted a half-typed wound. 2. A biography saved during a redraw was lost.
3. An open editor overwrote a newer biography. 4. Reopening the editor before the save returned lost it.
5. v13's ownership dialog did not close the desk. 6. Text sent late carried the whole stale form.
Residual: in ordinary fields the last save wins, without a warning. An actor exported from a token that was
reassigned while holding two histories is unreadable until repaired. A repaired token always has a history
of its own, so this applies to it even if it was not edited after the repair.

## Implementation review, round 3 (Opus, both cores)
Six findings. 1 and 2: dropping records when an actor is created from a repaired token could delete valid
history and missed Import Data. Replaced: repair writes the token one record of its own.
3. Fixed for a wound cut off by a redraw. A finished change made while another is pending stays a draft and
is not sent automatically: that is the existing, tested behaviour.
4, 5. Fixed. Biography saves run one after another, and a save stops waiting when the connection drops.
6. Fixed. An update refused by another module is no longer treated as stored, by repair or by the biography.

## Implementation review, round 4 (Sonnet, both cores)
Four small findings. Fixed: a biography save pending across a close and reopen was overwritten; repair now
compares the stored numbers, not only its marker; a failed save on close has its own message. The fourth
only widens the accepted export limit in round 2, which is updated.

## Final check and second cleanup pass
Fixed: saving failed biography text again unchanged did nothing. Added a test for a save whose reply is lost.
Cleanup applied: shared blank-equals-zero comparison and active-GM check, one predicate for a stored repair,
and no GM rule inside `untilDisconnect`. Skipped as not worth the change: an early exit in the Limited
view's context, moving the epoch helpers and the repair-button rule, and tidying older call sites.

## Readiness review (Opus, both cores)
Not ready, one defect: a failed save could not be retried from an editor opened again before the failure
arrived. Fixed, with a test. Also fixed: a failure message for a save that a newer, successful one replaced.
Second verdict: ready. Accepted limit: if the connection drops with two biography saves waiting and does not
come back, core leaves the page and that text is lost with only core's connection messages.

## Fit-for-purpose review and outside findings (December 2026)
A whole-repository review plus findings pasted from other reviewers. Fixed, each with a test:
1. Wounds from v0.3.3 worlds were read as zero: their slots are stored under `"[0]"`-style keys.
2. A hotbar shortcut reused any macro carrying the system's flag, so a player's script could run as the GM.
   Only the user's own macro with the exact command is reused.
3. Only a created journal record was handled. Now the active GM also recreates a record at the moment a
   player deletes it, clears a stray item on the next record's ID, discards a token's deleted copy of a
   base record, and warns, naming the user, when a record is rewritten or written through the actor or
   token. Descoped after three review rounds: putting a REWRITTEN record back. Two designs tried it from a
   copy kept by the GM's client (the last two readings of the history, then a copy of every record). Each
   round showed the copy going stale and the GM's client deleting or reverting valid history: a harmless
   rename, a second GM, a lost reply after a repair, a GM import, a relinked token, a forged base item.
   A rewritten record therefore stays as the player left it until the GM corrects the wounds or repairs.
4. Repair chose the inherited history with the most revisions. It now follows the broken history's parent,
   and says so in the confirmation when it had to fall back to the stored numbers.
5. A counterattack depended on its parent's chat card. It now depends on the parent's wound record, in
   Correction and in every retried write (`requires`, checked by the GM's commit, not stored).
6. A player could delete or conceal a defence to roll again, or alter an attack card. The active GM keeps
   its own record (`exchangeLedger` setting) of each attack as posted and of the defence selected for it
   when that defence is posted. A card that no longer matches is withdrawn and the GM is warned: the
   attack is void, or its defence is GM-only. No other card can take a recorded one's place. An attack with
   no record cannot be defended or resolved, and a record pushed out by newer ones is kept as spent.
   Earlier versions marked the cards themselves, then recorded every card and worked out the first defence
   afterwards, then let a GM defend an unrecorded attack; three review rounds got round each (stripped
   flags, a planted or second card, a reposted ID, a card made by update, a flood of cards, eviction).
7. Item sheets lost typed text on a redraw. They share the character sheet's handling, and an open notes
   editor is neither redrawn nor sent by other fields.
8. Two biographies saved at the same moment: the later writer is asked, as for an edit made earlier.
9. The world migration was stamped done without reading the writes back.
Left as it is: `processRound` refuses an encounter whose round is behind the entered one, not clamping it.
A silent clamp would apply a round the GM did not ask for.
Not verified in a live world: all of the above ran against fixtures and the installed field classes only.
Limits: everything in 3 and 6 needs the active GM's client to be running. A defence rolled and deleted
while that client is still loading, with only a passive GM connected, is not noticed, and a card that GM changes in that time is reported as withdrawn when the other arrives.
A GM's reroll of a
withdrawn defence is a new roll. Correction of a counterattack has no check after the write for a parent
undone in the same instant. Restoring a token's deleted copy depends on core's `restoreDocuments`.
Also known, none reproduced in a live world: a player may be able to open that loading window by sending
activity for an offline, higher-ranked GM account (traced in the server code only); a GM's scene import
that replaces tokens may leave the list of player-made items stale; a private attack posted before a user
was made a GM is refused; after a reply lost in a short disconnect a GM's client can show an unreadable
history until it reloads; a failed save of item notes loses the typed text; the whole card record is
written and sent to every client for each card, and its size has not been measured; a record emptied on an
unlinked token's own history after a reload is noticed only when the next change clears it.
Live checks are listed at the end of `z/phase-7-checklist.md`. They do not block merging to `develop`.
They do block a release.

### Second outside review (31 December 2026)

Fixed, each with a test: a card is compared with its record on every client whenever it is used; the
counterattack's parent is read from storage, and an unreadable parent history holds the request
(`dependencyUnreadable`) and does not refuse it; each Foundry operation gets its own options object; repair
stops when core did not restore a token's copies; a replacement defence that was already made when the GM
first saw the exchange is the defence; forgotten spent records leave a creation-time boundary
(`exchangeFloor`); repair warns when none of a character's own records can be read; a biography that the
other owner shortened or cleared is a conflict; a player-made record that valid records follow is not
removed; a player's Import Data on a character with no wound records is not reported; the unused author
field is gone from the card record, and a withdrawn card's content is dropped from it.
Disputed: "private rolls are exposed by the card record". The server has no code that reads `whisper`
(`dist/` in 13.351 and 14.365), it broadcasts every document change to every socket, and
`ChatMessage#visible` is decided on the client. Every client already holds every private card, so the
record shows a player with a console nothing new. No GM-only store was built: Foundry has none.
Documented, not changed: a token repair discards the token's copies of base records before the epoch.
Found while checking those fixes: a player-made record was kept whenever a higher revision followed it
(now only when the history reads with it and not without it); a card whose record changed with a GM's edit
was not drawn again on other clients, which the new comparison would have turned into a missing Defend
button; keeping both biographies when the other was cleared added an empty section.
New limits: a player-made record that valid records were built on stays and is built on further; an
unreadable parent history holds a counterattack until a GM repairs it; the check after restoring a token's
copies has not been run against live core.

### Third outside review (1 January 2027)

Eight findings, all reproduced and fixed, each with a test that fails on the earlier code.
- The GM's working copy of the card record was dropped even when the write failed or a hook refused it.
  It is now kept until the stored setting is seen to match, the write is tried again (ten times, then with
  the next card), and the GM is told after the third failure. `exchangeFloor` is stored the same way.
- A counterattack's parent history was read while a deleted record of it was being put back. The shortened
  history reads as valid: with the undo gone the attack "stands", with the attack gone it was "undone" for
  good. The commit now waits (`retryableWrite`) while that character has a record being restored.
- Repair adopted an unrelated readable history when the broken history's named parent could not be read.
  It now takes the stored numbers, as it does when the first record says the history began from them.
  A token's named parent is looked for among its base actor's records too, and is then not "uncertain".
- A recorded defence that stopped qualifying (its author lost the character, or a GM changed who sees it)
  left the attack with no usable defence. It is now the GM's to roll again, like a withdrawn one.
- Correction did not compare the attack with its record. It does, before the question and before the write;
  so does Defend after its question.
- A second Keep Both in one biography save dropped the text kept by the first. Kept texts accumulate,
  unless the newer text already contains them. Use Mine no longer keeps the text it was asked about when
  the other owner's save landed last.
- A player-made record that was kept because valid records follow it was not put back when its author
  deleted it. It is now recreated from the deleted document, and is still known as player-made.
- The stray-item warning was shown before the deletion, which was never checked. The removal is verified,
  the warning follows it, and a refused removal blocks the request (`recordBlocked`). The removal of a
  forged record is verified the same way.

Found by Codex while checking these fixes: a GM window whose write was still being retried could, after
another GM became the active one, write its older copy over the newer stored record. A window that is not
the active GM now drops its copy before any write, and when the stored record changes.

Codex's second round, on that fix: a write already sent when another GM takes over cannot be recalled
(core has no conditional write; documented, not fixable on a client), and dropping the copy also dropped
withdrawals that never reached storage. Those marks are now kept apart and stored when the window is the
active GM again.

Two further outside findings, both fixed with tests:
- The repair prompt for a token described deleting history and restoring stored numbers when the repair
  would only put back the token's copies of its actor's records. The plan is now made as it will be after
  that step, and the prompt says what is put back (`repairCopies`).
- The audit reads the last 300 attacks. Older ones had no record and no boundary, so a later update of one
  made it a new attack. The audit now records them as spent, by ID, ahead of the other spent records so
  that the oldest are the first forgotten; a card with no server creation time is learnt only as it is
  posted. A first version moved `exchangeFloor` past them instead: Codex found that an attack waiting for
  a GM in the same millisecond was then never learnt, and that Foundry 14 gives an old card a creation
  time when it is updated. With more than 2,300 attack cards the oldest are still covered only by the
  boundary in time. The audit reads the 300 newest attacks by the server's creation time, not by their place
  in the chat log, which follows a time the author supplies (Codex, rounds 4 and 5): where a card sits in
  the log decides neither whether it is read nor where the boundary falls, and the ones forgotten are the
  oldest of all. A card with no creation time at all that is among
  those forgotten could still be learnt after an update on Foundry 14; attack cards have only ever been
  made on cores that stamp one.

Found by the in-session advisor before the pull request was marked ready: a token repaired before, whose
own history breaks again, got its stored numbers without the warning that they are stored numbers. Fixed.

Limits left. Three are not availability-only: the write already on its way, the record that cannot be
stored, and the defence that qualifies again. Each needs a GM's settings write to fail, a GM handoff or a
GM's change of ownership, none of which a player can cause.
- The record is bounded, so it can be flooded. An attack posted while no GM is connected is not learnt if
  300 or more attack cards are created at or after its own creation time before a GM returns; it has to be made again. Nothing is
  gained by the flood, and the cards that did it are in the log under their author's name.
- On overflow of the spent records an attack waiting for a GM is refused if it shares its millisecond with
  the newest card forgotten, which is at least 2,000 attack cards older.
- A setting write already on its way when another GM becomes the active one can land after that GM's
  and replace it. It needs a handoff within one round trip of a card being recorded.
- While the record cannot be stored, players and other GMs work from the stored one. A defence withdrawn
  in that time can still show Defend on a player's client; the active GM's client refuses the second roll,
  and a second GM resolving meanwhile is not covered.
- A recorded defence that qualifies again (ownership returned) is the defence again, over a GM's replacement
  made meanwhile, unless the exchange was already resolved.
- Correction now needs the attack's record: an attack made before this version, evicted from the record
  (300 live attacks later) or whose card a GM deleted cannot be corrected. Edit the wounds directly.
- When a broken history has no legible first record, repair still follows the one remaining history and
  says the numbers are "stored wound numbers", which is then inexact. Unchanged from before.
- A record deleted by a player is noticed only when the deletion reaches the GM: a commit that read storage
  in the moment before still sees the shortened history.

### Fourth outside review (1 January 2027)

Seven findings, all reproduced and fixed, each with a test that fails on the earlier code.
- Core removes every item of one deletion before it reports any. A kept player-made record and the GM's
  record after it, deleted together, each looked unneeded alone; only the second was put back, into an
  invalid history. The records of one deletion are now judged and put back together.
- The trimmed card record was stored even when the write of its boundary (`exchangeFloor`) was refused,
  which lost the only evidence that the dropped attacks were spent. The record now waits for the boundary.
- When a withdrawn defence made the roll GM-only, a GM roll that had merely competed with it and lost was
  taken as the replacement. A GM's replacement now names the defence it replaces (`replaces`), and only
  such a roll counts. A GM reroll made under the earlier code carries no name and has to be rolled again.
- Withdrawals that never reached storage were stored only on the next change of the record. The audit
  that runs when a window becomes the active GM now queues them.
- Use Mine at a second biography question dropped the text kept at the first when the other save landed
  after this one's write, and kept it when it landed before. It now keeps what was accepted before in
  both cases, and refuses only the text it was asked about.
- Nothing redrew the cards when a defender's player lost the character, so the GM was not offered the
  replacement defence without a reload. Cards on screen are drawn again when an actor's ownership changes.
  A change of a user's role, or of a base actor's ownership seen through an unlinked token, arrives the
  same way only if core reports it as an actor update; otherwise a reload is needed.
- A copy with no record of its own and a wholly unreadable inherited history was repaired to its stored
  numbers without the warning that says so. The plan is now `uncertain` there too.

Codex, on those fixes: the marks for withdrawals that never reached storage were unbounded, and a deletion
batch named only its first user. A cap on the marks was tried and removed again in the next round: a
forgotten mark makes a withdrawn card usable, and each mark is one card a player withdrew, so they are kept
for the session. Found by the agent relaying that review: two requests, the second arriving while the first
was being undone, reproduced the broken history of the first finding. Deleted records now wait per actor
and are judged when the actor's queue reaches them, with each user named for their own deletion.

Limits left by this round:
- The marks for withdrawals that never reached storage are kept for the session without a bound. They
  grow only while a GM's settings write keeps failing through handoffs.
- Whether this window is the active GM is decided when a deletion is reported, not when it is judged. A
  window that stops being the active GM in between still puts the record back; a second attempt by the
  new active GM fails on the duplicate ID.
- If putting one record back throws, the records after it in the same waiting list are not attempted, and
  every user with a record in it is named in a "could not be put back" warning.
- A GM reroll made under the earlier code names no defence (`replaces`) and has to be rolled again.
- Cards are redrawn on an actor's ownership update only. A user's role change, or a base actor's
  ownership seen through an unlinked token, may need a reload.

### Fifth outside review (1 January 2027)

Ten findings, all real.
- A biography text already answered for (X, Y, then X again, or the text that was there at the start)
  ended the save loop although it had replaced the save, which was then lost and reported as stored.
  Such a text is no longer asked about, but the save is written again, at most five times.
- A kept player-made record was put back on deletion only if the whole history then read. With another
  record damaged it was dropped for good. The decision to keep it is now remembered; a record no GM was
  active to judge is put back when the history does not read without it and a record that is not a
  player's follows it in its history.
- A deleted attack known only by a withdrawal mark (no copy of the card) threw while the warning was
  built. The deleted card is used for the warning.
- Any write of an unlinked token's delta was reported as a change to the wound history. Only a delta
  that writes items, `system.wounds` or the system's own flags (the repair epoch), or replaces a part
  that holds them whole, is reported. Dotted keys are followed.
- The documented syntax loop returned success on a failure (`|| break`). It now runs in a subshell
  and exits 1.
- The live tamper checks could not reach the GM: the item class refuses those writes on the calling
  client. The checklist now says how to remove that guard in the player's console.
- Four language keys removed earlier in this branch are back. They are unused; the rule is add-only.
- `dependencyStands` no longer takes a reader that only the tests passed.
- The map of drawn card states is pruned with the record.
- README_DEV: the tombstone's `download` URL is edited by hand; only the root manifest is stamped.

Limit: a never-judged player-made record with nothing but other player-made records after it stays
deleted when its author deletes it, even if the GM had no chance to look at it.

Codex on those fixes (NOT READY, both fixed): the narrowed token report missed the repair epoch in
`delta.flags.maelstrom`, and the kept mark outlived a GM's removal of the item, so another item a player
made under that ID was restored unjudged. The agent relaying it added two: a refused re-write of a
biography was reported as stored (fixed), and a never-judged stray duplicate was put back although the
history read without it (fixed: such a record is put back only when the history does not read without it).
A token write made through the synthetic actor does not reach `updateToken`: both cores report it as
`updateActorDelta` and `updateActor` (read in core's source by Codex and its relay, not run live).

A second Codex pass (NOT READY, fixed): an operator inside a dotted key (`flags.-=maelstrom`) was not
seen. Found by the agent relaying it: Foundry 14 hands the hook operator objects in place of operator
keys, which were read as empty objects, so a deleted epoch or replaced items went unreported there.
Anything that is not a plain object now ends a path. The kept mark's clearing on a GM's deletion has no
test of its own: a player's new item under the ID clears it too.

A third Codex pass (NOT READY, fixed): that route, which is older than this round, was not reported at
all for the stored wound numbers and the repair epoch. A player's write of `system.wounds.wounds`, `system.wounds.bloodloss` or
`flags.maelstrom.woundEpoch` on a character that holds wound records is now reported from the actor
update, for world actors and synthetic ones alike. It is a warning only: the write itself stands, as with
any record a player rewrites. Not verified: whether Foundry 14 can hand a hook an operator still in its
serialized form (`__$OPERATOR$__`), which would not be recognised.
The first form of that fix matched all of `system.wounds`, which also holds the injury notes a player
edits on the sheet (found by the agent relaying Codex's fourth pass; Codex missed it). It is narrowed to
the two numeric fields, in the token report too. The test calls the handler directly: that core routes a
token's sheet through the synthetic actor's `updateActor` was read in source, and is a live check.

### Sixth outside review (2 January 2027)

Two lists, thirteen findings, twelve distinct (the epoch one came twice). All real, all fixed.

- A kept player-made record was judged again when it was renamed, and removed if another record had
  been damaged since. The kept mark is now read before anything else.
- A player-made copy under an ID of a token's base actor was deleted, which leaves a tombstone: the base
  actor's newest record vanished for the token and the shorter history still read. Such a copy is now
  discarded the way repair does it, which shows the base record again. The same when a forgery occupies
  the ID of a deleted base record: nothing is created over the base record.
- The repair epoch was checked only when the update wrote no items. It is now compared with the epoch
  this client last saw for the actor, whatever else the update holds: a whole replacement of the flags
  (`recursive: false`, as Import Data sends) shows nothing of an epoch it drops, so the written paths
  alone could not tell. An actor not seen before falls back to the written paths.
- A defence was not recorded while its attack could not be resolved (its author changed the weapon's
  damage formula and put it back). The target is now taken from the attack card alone.
- Two writes of the card record could overlap: a later copy equal to what was stored was dropped, and
  the earlier write then landed over it. There is one write at a time, and what changed meanwhile is
  compared with storage after it. A write whose reply is lost with the connection no longer blocks it.
- An attack deleted and created again under its old ID, after the record of it had been forgotten, was
  learnt as new: the server gives it a new creation time. The server keeps a given ID only when asked
  (`keepId`), and that option reaches the hook: a player's attack posted with it is void.
- Cards of a record that became spent kept their buttons. They are drawn again, once.
- Biography: only the last of several texts saved by others during one write was offered; all are now,
  in one question. A text saved while the first question was open replaced the one asked about: Keep
  Both now keeps both, and Use Mine keeps the one the user never saw.
- Repair plan of a pre-journal token that overrides both wound numbers: marked `uncertain`, since it
  gets its stored numbers and nothing from the base actor's readable history.
- Checklist: private and blind attacks show Defend to the GM, not the player; the setting is Edition.

Limits:
- The `keepId` test relies on the server passing the option to other clients' hooks (read in both
  cores' server and client source, not run live). With no GM connected when the card is posted again,
  the audit still learns it as a new attack.
- A defence whose target token cannot be found at that moment is still not recorded.
- The epoch comparison is per client and starts at world load or at the actor's first update seen.

Codex on `99fc683` (NOT READY, two P2, both fixed; it ran the tests, 151 pass on both cores): a copy
over a base actor's record could be kept and so never discarded. The agent relaying it found the
stronger form: a copy of an older base record was kept on first sight, because the history without it
has a gap (the copy hides the base record). Such a copy is now discarded before it is judged. And an
earlier kept biography was dropped when a later text merely contained it as a substring. Codex's second pass (NOT READY, one P2, fixed) found that the first fix split
texts at every rule, regrouping a kept text that held a rule of its own. What was kept is now a list of
whole texts; an earlier one is dropped only when a newer text holds it whole, between rules. Codex's look at the epoch comparison was shallow (the relay's assessment): stale
values from an update that fires no hook on this client were not examined.

Codex's third pass (NOT READY on one P2, not changed; one P3 recorded; tests run, 151 pass): a text
kept earlier is dropped when the next save of the same editor begins from someone else's text and the
user answers Use Mine. That is the intended rule, and an existing test already held it (`mine 3`): the
stored text found when a save begins has succeeded everything stored before it, so the answer about it
covers what was kept before. Carrying the kept text forward there was tried and broke two cases, one
of them a text kept by a save that failed and refused at the retry. A test now states the rule.
The P3 is a limit, not fixed: if this client misses an update that
changes an epoch (none was named that does so while connected), the next ordinary write by a player on
that actor is reported as an epoch change. It is a wrong attribution in a warning.

### Seventh outside review (2 January 2027)

Two lists, eleven findings. All real, all fixed.

- Wound records: whether a player-made record stays is decided by what was built on it (it sits under
  the ID its revision belongs to, and a record no player made follows it), in `reliedOn`, for a changed
  record and a deleted one alike. Reading the whole history decided it before, which unrelated damage
  failed (the needed record was removed) and which one verdict for a whole batch got wrong (a stray
  duplicate was recreated beside the needed record). A record judged needed on deletion is kept from
  then on. A gap under an ID of a token's base actor is closed whatever was deleted there, a player's
  own copy included. A token's commit waits while its base actor's records are being put back.
- Card record: a withdrawal mark that never reached storage keeps the attack as recorded, so the attack
  is not void after a handover; GM replacements are followed by what they name, not by chat order;
  a message posted under a chosen ID is remembered and is void if an update makes it an attack.
- Repair plan: a named parent among the token's own records is read as the token inherits it, so its
  stored numbers and an earlier repair count there too.
- Biography: saves by others are collected while either question is open, not read once afterwards;
  texts of one answer that another of them already holds whole are not written twice.

Limits:
- The chosen IDs are remembered per client since it loaded: after the GM reloads, a message posted
  under a chosen ID before the reload can still be made an attack by an update.
- The token test shows the commit refused before anything is read; the retry after the restore is not
  run, because the fixture cannot store a token's record.
- A player-made record at the right ID whose content does not read, with GM records after it (possible
  only when it replaced a deleted record while no GM was active), is now kept and reported, where it
  was removed before. The history is broken either way, and repair deals with it.

Codex on `65841c5` (READY, no findings; it ran the tests, 157 pass on both cores; no reproductions
written). The agent relaying it found what Codex missed: `reliedOn` also counted a history copied from
the record's own (`parentScope`), so a player's record placed in a base actor's history on a token
that has its own history was kept, with a GM active. A copied history starts from its own first record
and needs nothing of its parent's, so that arm is gone.

Codex's second pass (on `84a009f`; NOT READY on one doc finding, fixed; code judged sound; tests run,
157 pass on both cores; no reproduction script): README_DEV.md still described the whole-history rule.
Limit, older than this round and inherent (noted by the agent relaying it): what a player made is
known per session, so a record a player created before the GM's window loaded counts as one no player
made. A player who plants a later revision then, and the one before it with the GM active, has the
second kept, with a warning. The earlier whole-history rule kept it too.

### Eighth outside review (2 January 2027)

Two lists, nine findings. All real, all fixed.

- A GM's ordinary write through a token's delta (a biography, an attribute) forgot which records
  players had made there and which were kept. Only a GM's replacement of the token's items does now.
- A copy over a base actor's record that was stripped of its content and then deleted left a gap: the
  deletion is now handled when the ID is a base actor's record, whatever the deleted item held.
- A flag of another module holding the text "maelstrom" was reported as a changed wound record. The
  written paths decide now, not the values.
- `sourcesOf` had a default nobody used.
- A malformed dependency (`requires` with no actor) threw inside the commit and was retried for ever,
  blocking the character. It is refused before the request is saved (`invalidRequest`), and the commit
  no longer reads an actor name from one.
- A defence withdrawn from one attack and pointed at another by its author was accepted there. A
  withdrawn card is no defence of any attack.
- Repair plan: a repaired token's copy still inherits from the token it was copied from; only a base
  actor's history is set aside for a repaired token.
- Biography: the crossing hook ignored every update by the same user, so two windows of one account
  overwrote each other silently. A window's own write is now told by a mark in the update's options
  (if core did not hand the mark back, the echo would equal the text just saved and be ignored anyway).
  A save that failed after an earlier write of its own asked about that write as if it were someone
  else's and dropped what had been kept; its own last write is remembered.

Limits: that core hands a custom update option back to every client's hook was not run live. The
stripped-copy and malformed-dependency cases share a test with an earlier assertion, so they were not
seen failing on their own.

Codex on this round (`gpt-6-luna`, read-only, three runs, all `CODEX_STATUS=ok`):

1. On `975e8b1`: READY, no findings. It ran the tests (160 on both cores) but read the combat and
   repair-plan changes only as diff hunks and tried no biography sequence. Not counted. The agent
   relaying it saw that a biography write refused while another owner's save arrived was still
   remembered as this editor's own: fixed in `19d9ef2` (only a write seen in storage counts).
2. On `19d9ef2`, limited to the reassigned defence, the repair plan and the biography: READY, no
   findings. It read the named functions whole and the core client backends (an unknown update option
   reaches `updateActor` hooks on the sender and on others, both cores), and ran the tests. It wrote
   no reproduction.
3. Asked only to run reproductions: NOT READY, with no finding. It ran one script for the repair
   plan (four kinds of named parent, five sets of stored numbers, first or later record broken) and
   stopped; its verdict says the pass was partial. The results agree with the intended rule.

Not run by anyone: a sequence for the reassigned defence or the biography beyond the tests here.

Limit, stated here for the first time though always true: the record stops a card being rolled
again, not a first roll being chosen. Foundry rolls dice on the author's client, so a player at the
console can post a card with any roll. A spare defence card posted against an attack that already
has its defence and then pointed at an undefended attack is recorded there: the same thing by
another route (raised by the relaying agent, not run).
