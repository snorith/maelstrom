# MAELSTROM by [Arion Games](http://arion-games.com/)
## System support for [FoundryVTT](https://foundryvtt.com/)

> ⚔️ This is an _unofficial_, fan created system and is not supported by Arion Games

**This game system provides a character sheet and basic dice rolling to play MAELSTROM Domesday / Gothic / Rome**

Requires **Foundry VTT v13 (13.347+) or v14**. Worlds created with older versions of this
system (Foundry v9) are migrated automatically on first load.

> ⚠️ **Back up your world folder before updating from v0.3.x.** Version 1.x is a
> complete rewrite with a new data layer; the migration is automatic and tested, but a
> pre-update backup is your only way back.

**Migration notes:**

* Worlds from very old Foundry generations should step through core versions
  (v11 → v12 → v13), opening the world at each step, rather than jumping straight to
  the latest — Foundry core runs its own irreversible migrations per generation.
* Weapon ordering migrates automatically for world actors, world items, and unlinked
  scene tokens. Items inside **user-created compendium packs** keep their legacy order
  and will need re-sorting by hand after import.
* **Active Effects are not supported** by this system: there is no effects UI, and
  derived values (attribute totals, HP) are recomputed from base data each render, so
  effects targeting them will not apply.

## Features

* Sheets for characters
* Calculation of wounds, bloodloss wounds, bleeding damage per round and character status (healthy, unconscious or dead)
* Auto healing of all open wounds by 1 point
* Attribute rolling including armour penalties, weapon modifiers and difficulty modifiers totaled and outcome determination
* Damage rolling for weapons
* Support for an hp bar on tokens
* Combat scene initiative support with a modifier and separate initiative rolling with a modifier
* The weapon/shield support can also be used for canned rolls needed for characteristics and abilities
* Light and dark theme support (Foundry v13 theming)

![Character sheet](https://user-images.githubusercontent.com/1318926/104818700-25f0aa80-57f7-11eb-91a1-80f706857850.png)

## Running combat

Back up the world, close every client and restart Foundry before upgrading. Keep players and GMs on the same build. Older releases cannot replay new combat revisions. Restore the backup if you need to downgrade.

1. Choose the edition in system settings (**Edition**). Set the weapon damage type or choose it when attacking. The **Combat Desk** button beside the character name opens a compact view for PCs and NPCs.
2. Target one token, then open the **Combat Desk** and click the crosshairs beside a weapon. Enter tactical adjustments including split defence, shield use and edition-specific options. Public rolls let the target owner defend from chat. A GM can defend for a private exchange. Self rolls are practice.
3. The defender chooses a weapon or shield. The GM uses **Resolve attack** on the reply, checks both rolls, rolls any special result and reviews the damage formula and armour. If an earlier hit changed the defence, choose **Replace stale defence**, roll for the defender and resolve the new reply. A changed attack still requires a new attack roll. Refer to the indicated PDF page for the exact injury or fumble. Record additional effects in the confirmation or under **Injury**. Check the net wound, bleeding rate and stun duration before committing.
   Link the tokens of player characters (**Prototype Token > Link Actor Data**). Foundry leaves new tokens unlinked, and an unlinked token keeps its own wounds, separate from the character sheet.
4. Enable **Automatic combat rounds** to process bleeding, bandaging, stun and other timed conditions. This is off by default. The active GM applies one tick at the end of each round. On jumps or failed writes, check **History** before using **Round** to process a missed round. **Round** works only for a character in the encounter. If wounds change before a round is recorded, the round is reported and not applied. The ordinary bleeding button always adds an extra tick.
5. **Bandage** stops one bleed after one trained round or two untrained rounds. Apply the Rome untrained save manually. Blood loss accrues before the bandage finishes. **Downtime** previews whole healing periods. Carry leftover days forward manually. **Injury** can exclude a wound from both manual healing and downtime, add a roll modifier or remove a treated condition. Zero duration lasts until treated.
6. **Undo** compensates the latest successful local change. To replace damage, use **Correction** immediately after undo, while the original chat message and weapon still exist. A counterattack cannot be corrected or recorded once the attack that allowed it has been undone.

A player can delete or hide their own chat cards. If a defence is removed or changed after it was rolled, the GM is warned and only a GM can roll that defence again. An attack card changed after rolling can no longer be resolved. A player's **Defend** button appears once a GM's client has seen the attack, so with no GM connected it waits for one. An attack the GM's client has no record of, for example a very old one, needs a fresh attack. An ordinary second click cannot apply the same hit. When all ten slots are occupied, record the extra injury and reconcile the total manually.

The GM adjudicates special table text, equipment, movement, tactical options, bonus attacks outside the offered counterattack, next-attack bonuses, surgery, herbs and long-term consequences. Combat messages are prompts for GM review. Confirm the circumstances before accepting them.

## Checks and shortcuts

Blind rolls use digital dice even when manual dice entry is enabled.

Configure abilities for an attribute check (fixed bonus and optional per-rank adjustment) or a custom dice formula. Existing abilities remain unconfigured. Choose an attribute when rolling a free-text characteristic. Drag the dice icon beside an attribute, characteristic or ability to an unlocked hotbar to create a shortcut. Attribute and ability names can be dragged too. Shift-click a roll control or its shortcut for a quick check with the current visibility. A characteristic needs an initial attribute selection. The world difficulty presets replace the situational modifier and can be customized. Standalone damage and initiative use the current chat visibility.

## Installation

To install and use MAELSTROM for FoundryVTT, paste the following URL into the Install System
dialog in the setup menu of the application:

https://github.com/snorith/maelstrom/releases/latest/download/system.json

**Upgrading from v0.3.x?** Foundry v13 and later do not recognise the old install, so it will not offer an update. Install the system again with the URL above. Your worlds are kept and are migrated when first opened. Back them up first.

**Still on Foundry v9?** The last compatible release is v0.3.3; install it with this manifest URL:

https://raw.githubusercontent.com/snorith/maelstrom/v0.3.3/src/system.json

## Development

See [README_DEV.md](README_DEV.md). There is no build step — the repository root is the
system directory.

## Thanks

* originally based on the [Foundry Project Creator](https://gitlab.com/foundry-projects/foundry-pc/create-foundry-project) by Nick v. Oosten
* partially based on the [Boilerplate System](https://github.com/asacolips-projects/boilerplate) by Asacolips
* suggestions from [Numenera-FoundryVTT](https://github.com/SolarBear/Numenera-FoundryVTT) by SolarBear

## Changelog

#### v1.1.0 - 2026
Replaces v1.0.0, which could not load.
##### Added
* Targeted attacks and defences from chat, the Combat Desk, optional round tracking, injuries,
  bandaging, downtime, undo and correction
* **Repair history** on the Combat Desk, for a character whose wound history cannot be read
##### Fixed
* v1.0.0 stopped with an error while loading
* A copied wounded token could lock its wounds, and a token given another actor kept the old wounds
* Automatic rounds missed a round when the last combatant was removed on its own turn
* Text being typed on a sheet was lost when wounds or the GM connection changed, and a half-typed
  wound could be submitted
* Two people editing a biography overwrote each other silently. The second to save is now asked
* Players with Limited permission see only the portrait and name on the sheet
* Editing hit points from the token HUD was silently ignored. It now explains where to change them

#### v1.0.0 - 2026
##### Modified
* Complete rewrite for Foundry VTT v13/v14: ApplicationV2 sheets, TypeDataModel data
  schemas, DialogV2 prompts, native tooltips, async dice
* Weapons are now reordered by dragging rows on the character sheet
* Wound heal / bleeding buttons now persist immediately
* Light and dark theme support
* Distribution moved to GitHub Releases
##### Fixed
* Weapon damage rolls with a valid formula failed to post to chat
##### Removed
* Foundry v9 support (use v0.3.3), gulp/TypeScript build chain, bundled tooltipster library

#### v0.3.0 - 2021-07-26
##### Modified
* Foundry VTT v0.8.x compatibility

#### v0.2.0 - 2021-01-16
##### Modified
* working reordering of weapons

#### v0.1.1 - 2021-01-13
##### Added
* Initial release

---

The Maelstrom RPG is © Alexander Scott all rights reserved.

The Maelstrom RPG is a trademark of Alexander Scott and is used under license by Arion Games.

For further information about other Arion Games products check out their website and forums at http://www.arion-games.com

Content in this system or associated files derived from Arion Games publications is used as fan material and should not be construed as a challenge to those trademarks or copyrights.

The contents of this site are for personal, non-commercial use only. Arion Games is not responsible for this site or system or any of the content.

---

**Virtual Table Top Platform Licenses:**

- Foundry VTT support is covered by the following license: [Limited License Agreement for module development 09/02/2020](https://foundryvtt.com/article/license/).
