/**
 * Maelstrom Domesday / Gothic / Rome RPG system for Foundry VTT v13+
 *
 * Author: Stephen Smith
 * Content License:
 *		The Maelstrom RPG is © Alexander Scott all rights reserved.
 *		The Maelstrom RPG is a trademark of Alexander Scott and is used under license.
 *		This edition is printed and distributed, under license, by Arion Games
 *		For further information about other Arion Games products check out their website and forums at http://www.arion-games.com
 *		Content on this site or associated files derived from Arion Games publications is used as fan material and should not be construed as a challenge to those trademarks or copyrights.
 *		The contents of this site are for personal, non-commercial use only. Arion Games is not responsible for this site or any of the content.
 * Software License: The MIT License (MIT)
 */

import { correct, renderExchange, recordExchange, watchExchange, auditExchanges, ledgerChanged } from "./documents/combat.mjs";
import { manage } from "./apps/recovery.mjs";
import { registerRoundTracking, seedRounds, notifyStatus } from "./recovery-service.mjs";
import { openCombat } from "./apps/combat-desk.mjs";
import { registerAbilityRolls } from "./ability-rolls.mjs";
import { CharacterData } from "./data/character-data.mjs";
import { AbilityData } from "./data/ability-data.mjs";
import { WeaponData } from "./data/weapon-data.mjs";
import { EquipmentData } from "./data/equipment-data.mjs";
import { registerWoundService, learnRecords, learnTokens, forgetRecords, recordCreated, recordUpdated, recordDeleted, actorItemsUpdated, tokenUpdated } from "./wound-service.mjs";
import { registerMigrationSetting, migrateWorld } from "./migrations.mjs";
import { MaelstromActor } from "./documents/actor.mjs";
import { MaelstromItem } from "./documents/item.mjs";
import { MaelstromCharacterSheet } from "./apps/actor-sheet.mjs";
import { MaelstromAbilitySheet, MaelstromWeaponSheet } from "./apps/item-sheets.mjs";

export { SYSTEM_ID, INITIATIVE_FORMULA } from "./constants.mjs";
import { SYSTEM_ID, INITIATIVE_FORMULA } from "./constants.mjs";

/* ------------------------------------ */
/* Initialize system                    */
/* ------------------------------------ */
Hooks.once("init", () => {
	console.log("Maelstrom | Initializing Maelstrom system");

	CONFIG.Combat.initiative = {
		formula: INITIATIVE_FORMULA,
		decimals: 2
	};

	CONFIG.Actor.dataModels.character = CharacterData;
	CONFIG.Item.dataModels.ability = AbilityData;
	CONFIG.Item.dataModels.weapon = WeaponData;
	CONFIG.Item.dataModels.equipment = EquipmentData;

	CONFIG.Actor.documentClass = MaelstromActor;
	CONFIG.Item.documentClass = MaelstromItem;

	registerMigrationSetting();
	registerSystemSettings();
	game.maelstrom ??= {};
	Object.assign(game.maelstrom, { openCombat, attack: (actor, item, counter) => actor.rollAttack(item, counter), correct, manage });
	registerAbilityRolls();
	Hooks.on("renderChatMessageHTML", renderExchange);
	// The active GM can change without a reload.
	Hooks.on("userConnected", () => auditExchanges());
	Hooks.on("createChatMessage", (message, _options, userId) => recordExchange(message, userId));
	Hooks.on("updateChatMessage", (message, changes, _options, userId) => watchExchange(message, changes, userId));
	Hooks.on("deleteChatMessage", (message, _options, userId) => watchExchange(message, null, userId));
	registerRoundTracking();
	Hooks.on("createItem", notifyStatus);
	Hooks.on("createItem", recordCreated);
	Hooks.on("updateItem", recordUpdated);
	Hooks.on("deleteItem", recordDeleted);
	Hooks.on("updateActor", actorItemsUpdated);
	Hooks.on("createActor", (actor) => learnRecords(actor));
	Hooks.on("createToken", (token) => learnTokens([token]));
	Hooks.on("createScene", (scene) => learnTokens(scene.tokens));
	Hooks.on("updateToken", tokenUpdated);
	for (const type of ["Actor", "Token", "Scene"]) Hooks.on(`delete${type}`, (document) => forgetRecords(document.uuid));

	const { Actors, Items } = foundry.documents.collections;
	Actors.registerSheet(SYSTEM_ID, MaelstromCharacterSheet, {
		types: ["character"],
		makeDefault: true,
		label: "MAELSTROM.sheet.character.label"
	});
	Items.registerSheet(SYSTEM_ID, MaelstromAbilitySheet, {
		types: ["ability"],
		makeDefault: true,
		label: "MAELSTROM.item.ability.sheet.label"
	});
	Items.registerSheet(SYSTEM_ID, MaelstromWeaponSheet, {
		types: ["weapon"],
		makeDefault: true,
		label: "MAELSTROM.item.weapon.sheet.label"
	});
});

function registerSystemSettings() {
	// The active GM's record of combat cards as they were posted: see documents/combat.mjs.
	game.settings.register(SYSTEM_ID, "exchangeLedger", {
		scope: "world", config: false, type: Object, default: {}, onChange: ledgerChanged
	});
	game.settings.register(SYSTEM_ID, "autoRounds", {
		name: "MAELSTROM.settings.autoRounds.name",
		hint: "MAELSTROM.settings.autoRounds.hint",
		scope: "world", config: true, type: Boolean, default: false
	});
	game.settings.register(SYSTEM_ID, "characterSheet", {
		name: "MAELSTROM.settings.edition.name",
		hint: "MAELSTROM.settings.edition.hint",
		scope: "world",
		config: true,
		type: Number,
		default: 1,
		choices: {
			1: "MAELSTROM.settings.characterSheet.domesday",
			2: "MAELSTROM.settings.characterSheet.gothic",
			3: "MAELSTROM.settings.characterSheet.rome"
		}
	});

	game.settings.register(SYSTEM_ID, "trademarkNotice", {
		name: "Trademark Notice",
		hint:
			"The Maelstrom RPG is © Alexander Scott all rights reserved. \n" +
			"The Maelstrom RPG is a trademark of Alexander Scott and is used under license. \n\n" +
			"This edition is printed and distributed, under license, by Arion Games\n" +
			"For further information about other Arion Games products check out their website and forums at http://www.arion-games.com\n" +
			"Content on this site or associated files derived from Arion Games publications is used as fan material and should not be construed as a challenge to those trademarks or copyrights.\n" +
			"The contents of this site are for personal, non-commercial use only. Arion Games is not responsible for this site or any of the content.",
		scope: "world",
		config: true,
		type: String,
		default: ""
	});
}

/* ------------------------------------ */
/* Ready                                */
/* ------------------------------------ */
Hooks.once("ready", () => {
	registerWoundService();
	seedRounds();
	for (const actor of game.actors) learnRecords(actor);
	for (const scene of game.scenes) learnTokens(scene.tokens);
	auditExchanges();
	return migrateWorld();
});
