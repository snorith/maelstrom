# Wound operations review

Reviewed design, revision 2. These two contracts supersede conflicting wound notes in combat-plan.md. Implementation tracked in combat-plan.md. Existing four operations and v1 histories remain replayable.

## A. Event lifecycle

Player chat cards are proposals only. The confirming GM submits all new encounter operations on the target as GM. Only the active GM initiates automatic rounds. Legacy owner submissions remain available. The authoritative GM queue checks active sender ownership and requires GM for new operations before queuing and again before append. Replay uses stored data, never live permissions. Keep transport request ID random and stable through retries. Within actor UUID scope, replay identical requests by returning their recorded outcome after authorization but before any transition checks. Same ID with different sender or payload is misuse. Different IDs for the same event compete at the immutable next revision, with losers re-reading the winner.

Maintain a local accepted event index and last successful entry while replaying each stream in revision order. Both proposal and replay use the same transition function. Validate closed, bounded operation shapes before journal admission. For encounter writes compare the expected last successful local revision (zero initially, with rejected receipts counted only for physical numbering) and complete canonical before state with actual history. A mismatch, consumed key or illegal transition records conflict with unchanged state, consumes no event and leaves the last success unchanged. Reconfirm stale intent against fresh state with a new request ID. Never silently rebase a GM decision.

| Transition | Required state | Result |
|---|---|---|
| Attack A | Original message ID A, immutable target actor UUID and exact token binding checked by GM, attack:A absent | Record one approved damage snapshot including all secondary effects on that target. A full track blocks positive damage before submission and requires explicit manual accounting. |
| Undo R | R is the latest successful local revision, including legacy operations, excluding undo itself | Record undo:R and restore the exact state immediately before R including metadata or its absence. Preserve all consumed keys. Validate restoration from history. |
| Correct A after undo U | Latest success is U undoing an attack or correction rooted at A | Explicit new GM confirmation only. Record correction:A:U against the restored state. Repeated corrections require undoing the latest correction first. Original card remains spent. |
| Round C,N | Completed positive round N of combat C, key round:C:N absent | At most one automatic effect per actor per completed round. Rewinding does not restore keys. Undo requires manual compensation if needed. |
| Other encounter edits | Fresh intent ID retained across retries | One atomic revision. Any successful intervening edit ends the correction window. |
| Fork | New scope with its own frozen baseline on first local receipt | Follow the sole inherited leaf among items visible under that specific actor parent. Never pool sibling histories. Reject ambiguous multiple leaves. Copy state including conditions, never inherit undo eligibility. Reject old chat targets by UUID. Start local event index empty. Linked tokens sharing an actor share one stream. |

Acceptance trace: attack A at 1, duplicate rejected at 2, undo:1 at 3, late attack A rejected at 4, correction:A:3 at 5, undo:5 at 6, intervening owner edit at 7, correction:A:6 rejected at 8. Retry every ID and confirm no extra revisions. Exercise simultaneous GMs, lost replies, token retargeting, a fork and a full track.

## B. Healing and exclusions

Optional encounter.excluded is a canonical sorted unique list of ordinary indices 0 through 9, only for occupied positive wounds. Missing means empty. Canonicalize on proposal and replay in fixed field order. Omit empty excluded lists and omit encounter entirely when no nondefault fields remain. Apply this to baselines, overrides, edits, treatment and undo as well. Keep the original two-key state when encounter metadata is absent. Preserve metadata through projection, snapshots and ordinary operations. Inherited legacy token numeric array overrides replace wound identity, so discard inherited slot exclusions on array override only. A bleeding-count-only override retains exclusions. Validate new baselines. Never add metadata during old replay.

| Entry point | Authority and timing | Effect |
|---|---|---|
| healAll via sheet, compact view, macro or socket | Owner or GM, one explicit manual step even during combat | Same pure reducer as downtime. Skip excluded wounds, reduce eligible positives by one, preserve original legacy zero/blank/negative normalization. Do not change bleed count or timers. |
| Downtime | GM checks no bleeding, pending bandage, stun, timed effect or death. Confirm whole elapsed days for current profile | Iterate the manual reducer floor(days/interval) times for both proposal and replay, recording one snapshot (1–3660 integer days per request), no write for zero steps. Show remainder for manual carry. Validate resulting snapshot against reducer on replay using recorded interval and days. |
| setWound | Existing owner CAS on slot value | Positive edits preserve exclusion. Clearing to zero, null or legacy nonpositive removes exclusion. Reusing cleared slot starts eligible. Explicit manual edits remain overrides. |
| Treatment | GM confirms current revision and slot | Remove that exclusion without healing others. New injury may mark a positive ordinary slot. |
| Bleed and bandage | Legacy manual bleed or GM tracker | Loss accumulates in slot 10, always eligible as a single wound. Bandage affects future bleeding only. |
| Undo and correction | Contract A | Restore exclusions with wound identity. Reject inconsistent snapshots. |

Intervals in days for rest with care, rest alone, active with care and active alone are D 1/2/7/14, G 1/2/2/7 and R 1/2/7/7. For integer wounds reduce by whole steps to zero. Legacy fractions must reproduce repeated manual steps exactly. Never consult current world settings on replay.

Acceptance trace: [4,2] plus loss 3, slot 0 excluded, one manual step gives [4,1] plus 2. From that post-manual state, two eligible downtime steps give [4,0] plus 0. Treat and heal to [3,0]. Also test all ten ordinary positions, unmarked histories, positive edits, removal and reuse, stale treatment, token overrides, denied owner downtime and undo.

## Review ledger

### Round 1
- Droid Sonnet 5.5 flagged unrelated rejected requests invalidating a pending undo and ambiguous empty exclusions. Adopted last-success CAS plus full state, explicit omission of empty metadata, and clarified sequential healing.
- Droid GLM 5.3 found both traces clean. Its agreement on the original trace does not address intervening rejected edits or canonical serialization. Both are now explicit.
- Devin SWE-2 High raised player authorization, sibling fork selection and fractional healing. Clarified GM origin and iterative reduction. Rejected the sibling failure as a normal path because the database reads embedded items for one actor parent. A clone of a token intentionally follows its inherited leaf. Mixed sibling streams still fail closed. Verified against tests/wound-journal.mjs and module/wound-service.mjs.
- Host checks: 37 existing wound tests passed under Node 24 and Foundry 14.365. A separate local check exercised legacy success/conflict/success, new-scope revision zero, ten exclusion positions in a reference calculation and legacy 0.5 → −0.5 → 0. These are design checks, not new production coverage.

### Round 2 — design review complete
Droid Sonnet 5.5, Droid GLM 5.3 and Devin SWE-2 High each returned clean for A and separately for B. All three wrappers reported ok. The host also exercised the eight-step sequence, eight retries and stale versus current undo in a temporary reference model. This resolves the two design questions only. Production implementation and implementation review remain outstanding.
