# Phase 7 — Manual verification checklist (needs Foundry v13.347+ and/or v14)

Setup: symlink or clone this repo as `<UserData>/Data/systems/maelstrom` (dir name must
be exactly `maelstrom`), then restart Foundry. Do each section on v13 AND v14 if you
have both; v14 alone covers most risk.

## Boot & fresh world
- [ ] System appears in setup with the version in `system.json`, compatible
- [ ] Create world, launch — no console errors on load
- [ ] Create a character — sheet opens; all three tabs render; no errors
- [ ] Sheet respects light AND dark theme (toggle in settings)

## Legacy world migration (the big one)
- [ ] Copy a real v9 world folder into the new install; launch it
- [ ] Console shows "Maelstrom | Running world migration 0 → 1", completes
- [ ] Existing character opens: attributes (orig/temp/used), wounds incl. bloodloss,
      armour, careers ×6, languages, characteristics, notes/equipment, biography all
      survived — compare against the old install side by side
- [ ] Weapons kept their manual order (order → sort migration)
- [ ] An UNLINKED token of a legacy actor (drop on a scene in the v0.3.x world,
      reorder its weapons there first) keeps its weapon order after migration,
      and its items still track the base actor afterwards (edit a base weapon,
      confirm the token sees the change — delta must not have adopted it)
- [ ] A standalone weapon in the world Items directory keeps its order
- [ ] Blank temp values stayed blank (no attribute suddenly reads 0)
- [ ] Legacy order survives v14 initialization; a successful migration clears
      `system.order` to null. A retry does not overwrite a later manual sort
- [ ] On a backed-up fixture world already stamped v2, exercise the explicit
      recovery command in README_DEV.md; unavailable old values require backup recovery

## Derived data & token
- [ ] hp.max = endurance + 20; wounds total sums all 11 slots; hp.value = max − wounds
- [ ] Token resource bar can select `hp` and displays value/max
- [ ] Wounds > endurance shows unconscious icon; wounds > max shows dead icon

## Rolls (chat card shows title, breakdown, big outcome line)
- [ ] Attribute dice icon → modifier dialog → roll; Cancel and window-close both abort
- [ ] Armour penalty auto-included for attack/missile/defence/speed/agility only
- [ ] Modified target floors at 0; outcome bands sane (try temp=95: roll 96 = Fail not
      Critical Fail; try temp=50: roll ≤5 = Critical Success)
- [ ] Weapon AS/DS dice: rolls right attribute + weapon modifier, named after weapon
- [ ] Weapon damage d20 icon: valid formula posts roll; blank formula icon disabled;
      invalid formula (e.g. `2dd6`) posts red error card
- [ ] Sheet initiative icon rolls 2d10+speed+modifier; combat tracker initiative
      uses same formula with 2 decimals

## Wound buttons

- [ ] Mixed HTTP/HTTPS clients can edit; the same next revision ID is computed
- [ ] Two GM windows/two player windows contend: one revision per request; accepted
      bleeding operations accumulate, including two rapid accepted actions
- [ ] Expected cross-window revision collisions do not show a red duplicate-ID
      toast; unrelated duplicate-ID/permission/database errors remain visible
- [ ] Same-slot stale edits report durable conflict; different-slot edits survive
- [ ] Name/notes submissions never overwrite wounds; injury notes remain editable
- [ ] Restored draft blur without typing submits exactly once; native change plus
      blur does not duplicate. Retry does not erase unrelated/newer drafts
- [ ] Unprepared GM F5 and reconnect require no release/recovery; another GM window
      continues. Repeat with a different GM user after activeGM changes
- [ ] Drop commit reply: request retries automatically with no duplicate damage.
      Reload requesting player tab while pending; pending request resumes
- [ ] Delay an old GM creation until after newer revisions: duplicate revision is
      rejected, then request is found or safely retried, never a snapshot overwrite
- [ ] Database/GM outage pauses pending work; restored connection resumes it
- [ ] First journal edit preserves existing wounds; derived HP/token bars update
      on embedded-item creation and remain correct after full world restart
- [ ] Delay a completed legacy update's broadcast before first adoption: the initial
      revision uses stored values, including fresh base/token numeric overrides
- [ ] Unlinked token inherits base history, then branches independently. Base actor
      updates after branching do not change token wounds. Export/import into a new
      actor preserves wounds and supports a new independent branch
- [ ] Journal revision items stay hidden from sheet lists and reject individual
      update/delete; missing/corrupt history is visibly unavailable, not editable
- [ ] Numeric actor.update works before first journal revision (indexed updates
      preserve other slots); afterward it explicitly rejects, directing to the API
- [ ] Ownership revoked while processing prevents creation; body sender spoof fails
- [ ] Permission/missing-actor errors show a blocked reason, not an automatic-retry
      promise; restore the actor/permission and Check / retry the same request
- [ ] A conflicted numeric retry shows one warning even with multiple sheets open;
      native change during pending preserves the draft without a second submission
- [ ] Import Data over an existing journal actor explicitly rejects with guidance
      and no success toast; importing into a new actor still works
- [ ] Browser storage cleanup failure after confirmation still updates the sheet;
      reload safely rechecks the original ID without another wound change
- [ ] Upgrade test: old lease items stay inert. Old clients are closed during
      deployment; legacy pending requests are flagged rather than blindly replayed
## Items
- [ ] Create ability/weapon from table headers: right default name and icon
- [ ] Ability rows sorted by name; weapon rows drag-to-reorder and order persists
- [ ] Info icon tooltip: hover card with img/name/fields/notes; disabled when no notes
- [ ] Unrevealed Secret blocks in weapon/ability notes are hidden in tooltips for
      observers, visible to owners; revealed blocks remain visible
- [ ] Edit opens item sheet (both tabs, ProseMirror notes editor works)
- [ ] Delete asks for confirmation
- [ ] Weapon attack/defence attribute selects list all 10 attributes, persist

## Flavour & settings
- [ ] System settings show Edition (Domesday/Gothic/Rome) + trademark notice
- [ ] Gothic flavour relabels Favour → Renown on the sheet header

## Regression sweep
- [ ] Reload (F5) mid-edit loses nothing (submitOnChange)
- [ ] Non-owner user sees a fully inert sheet: no edits, AND clicking any dice icon
      does nothing (observers must not post rolls as the character — legacy behavior)
- [ ] A world containing a legacy `equipment` item (create one via console:
      `Item.create({name:"t", type:"equipment"})` on a v0.3.x install first) still
      loads and the actor sheet renders (item is valid but not listed)


## Combat and recovery smoke tests (Foundry 13 and 14)

- Use a disposable backed-up world, two players and a GM. Check the compact desk in both themes, open it twice, close and reopen. Check linked and unlinked tokens, permission loss and target deletion.
- Exercise public, self, blind and GM rolls. Confirm the defender sees the appropriate buttons, a non-owner cannot act, and private replies never gain recipients. Test shield selection, a counterattack, special damage, cancellation and simultaneous GM clicks.
- Check 9 and 10 after armour for sharp, blunt and Gothic firearm hits. Confirm a full track never overwrites a wound. Check injury, exclusion, timed penalty, manual healing, downtime, undo and correction. Repeat after reconnect.
- Test round automation off and on, duplicate linked tokens, manual bleed confirmation, jump, rewind, GM handover and missed-round recovery. Check one and two-round bandaging.
- Try Roman rank, custom formula, free-text characteristic, hotbar drag, deleted item and Shift-click. Compare target preview with the chat breakdown.
- Enter a decimal or clear a number in Downtime and Injury, by click and by Enter. The dialog must stay open with its values. Rename a character with the desk open. Close the desk and reopen it at once. Drop a roll on a locked hotbar.

## v1.1.0 review fixes (Foundry 13 and 14)

- Install from the release zip, not a checkout, and confirm a world loads.
- Copy a wounded unlinked token after also wounding its base actor. Both must stay editable. Change a wounded token's Represented Actor: it must show the new actor's wounds and keep its other overrides.
- With auto rounds on, delete the last combatant on its own turn, then advance. Each round must tick once. Advance several rounds quickly. Reload just after such a deletion and expect a review warning.
- Type in Notes, Injuries and an open Biography editor while another user changes wounds and while the GM reconnects. No text may be lost.
- Open a sheet and desk as owner, then have the GM lower permission to Observer, Limited and None. Repeat for an unlinked token through its base actor.
- Type a two-digit wound slowly while another user changes the character. Only the full number may be sent.
- Edit a biography while another user saves it, then save. Try both answers. Reopen the editor at once after saving.
- Disconnect the network during a repair, reconnect, repair again and edit a wound.
- Edit HP in the token HUD. Type `1e` in a wound field. Open a compendium character. Each must explain itself and write nothing.
- Corrupt a journal in a disposable world, then use Repair history on a linked actor and an unlinked token. Confirm a pending request from another browser is rejected afterwards.
- Undo an attack while its counterattack is being resolved.

## December 2026 review fixes (Foundry 13 and 14)

None of this has been run in a live world. Do the first two before anything else: the automated tests have no chat log.

The steps that create, change or delete a wound record "from a player's console" need a modified client.
The system's own item class refuses those writes on the client that makes them (`_preCreate`,
`_preUpdate`, `_preDelete` in `module/documents/item.mjs`), so an ordinary call never reaches the server
or the GM. Those checks run in the caller's browser only (`client/data/client-backend.mjs` in both cores);
the server allows an owner the write. In the player's console, first remove them, so that core's own
methods are used:

```js
const guard = CONFIG.Item.documentClass.prototype;
for (const method of ["_preCreate", "_preUpdate", "_preDelete"]) delete guard[method];
```

Then use the normal document calls (`item.delete()`, `actor.deleteEmbeddedDocuments`, `item.update`,
`actor.createEmbeddedDocuments`). A step that throws "Wound journal revisions…" in the player's console
has not tested anything. Reload that client afterwards.

- With a GM and two players connected, attack a player's token. The defender must see **Defend** within a moment, without reloading. Repeat with a private GM roll and a blind roll: the defending player is not a recipient and must see no **Defend**, and the GM must see it and can defend (README.md, private exchange).
- Post a private GM attack against a player's token, then as GM use Reveal to Everyone on the card. The defender must see **Defend** within a moment, without reloading.
- Reload the GM in the middle of an exchange. No "combat cards were deleted or changed" warning may appear, and the exchange must still resolve. Repeat with Dice So Nice or another dice module enabled.
- As the defender, roll a bad defence and delete the card; then repeat hiding it with Conceal. The GM is warned, the player gets no second Defend, and a GM can roll the defence. Reveal the card again: the GM's roll still counts.
- As the attacker, conceal and reveal the attack card after rolling. The GM is warned and the attack cannot be resolved.
- Resolve a critical defence into a counterattack, delete the original attack card as its author, and resolve the counterattack. Then undo the counterattack and its parent and try Correction: it must refuse.
- Scroll far up a long chat log after a reload, then post an attack. Old cards must not jump to the bottom.
- From the attacker's console delete an attack card and create it again with the same ID and another roll (`ChatMessage.create(data, { keepId: true })`). The GM is warned and the card gets no **Defend**. This rests on the server passing `keepId` on to the other clients, which was read from core source only.
- From a player's console post an ordinary chat message under a chosen ID (`ChatMessage.create(data, { keepId: true })`), then update it with the flags and roll of an attack card. The GM is warned and the card gets no **Defend**. Repeat after reloading the GM between the two steps: the card is then learnt (a stated limit).
- With an unlinked token that has no wound record of its own, delete the base actor's newest wound record from a player's console and at once change a wound on the token's sheet. The token's change must wait and then apply on top of the base actor's full history: its wounds must not start from the shortened one.
- On an unlinked token, from a player's console create a copy of the base actor's newest wound record under the same ID. The GM is warned, the copy is removed and the token shows the base actor's record again (its wounds do not drop).
- From a player's console delete the newest wound record of their character (`actor.items` holds them as `equipment`). The GM is warned and the wounds do not change. Create one: it is removed. Rewrite one: the GM is warned and nothing is deleted.
- On an unlinked token, delete a wound record inherited from its actor from a player's console. It returns.
- Open a world last saved by v0.3.3 that has wounds. They must show their old values.
- Drag an attribute to the hotbar as a player. As GM, drag the same attribute: a new macro of the GM's own must be made.
- Rename a weapon on its item sheet while it is drag-sorted on the character sheet. The typed text must stay. Open the notes editor, have another user change the item, close the editor: the notes are current.
- Two owners save different biography text at the same moment. The second is asked; both answers work.
- With a module that blocks world-setting writes (or from a hook returning false on `preUpdateSetting`), post an attack and a defence as players, then delete the defence. The GM is warned, the GM's client offers no player reroll, and an error says the record could not be stored. Remove the block and post another card: the record catches up.
- As GM, whisper a recorded defence to yourself without changing the attack. The player must lose **Defend**, and the GM's own Defend roll must get **Resolve**. Repeat after taking the character away from the defender's player.
- Resolve an attack, undo it, have the author change the roll, then try Correction: it must refuse.
- Undo a parent attack, then delete that undo record from the player's console while resolving the counterattack. The counterattack must not be recorded.
- On an unlinked token, delete a wound record inherited from its actor with no GM connected, then as GM use Repair history. The prompt must say the actor's records are put back, and not offer to restore stored numbers.
- In a world with more than 300 attack cards in chat, load as GM, then edit an old attack card's flags as a player. It must not gain **Defend**. Post a new attack: it must.
- With two GMs connected, have the active one disconnect in the middle of an exchange. The other must be able to resolve it, and the first, on return, must not undo that.
- From a player's console delete two wound records of their character in one call (`actor.deleteEmbeddedDocuments("Item", [id1, id2])`). Both must return and the history must stay readable.
- Have a player and the GM both roll a defence for the same attack, then delete the player's as the player. The GM's earlier roll must not get **Resolve**; the attack must offer the GM **Defend**.
- With an exchange on screen, take the defending character away from its player. The attack card must offer the GM **Defend** without a reload.
- From a player's console delete the newest wound record, and the one before it in a second call straight after (no `await` between them). Both must return. Repeat with two players deleting one record each at the same moment: each is named in their own warning.
- As a player, edit the Injuries and Long Term notes of a character that has wound records, on the actor's sheet and on an unlinked token's sheet. The GM must get no warning. Then, with the guard removed as above and `actor._preUpdate` bypassed the same way (`delete CONFIG.Actor.documentClass.prototype._preUpdate`), write `system.wounds.bloodloss` on the token's actor from the player's console: the GM is warned.
