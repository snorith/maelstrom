/** Foundry roll settings, chat presentation and hotbar integration. */
import { SYSTEM_ID } from "./constants.mjs";
import { parsePresets, DEFAULT_PRESET_TEXT } from "./rolls.mjs";
import { escapeHTML, formatSigned } from "./display.mjs";

/** Visibility modes: Foundry 13 legacy ids and the Foundry 14 replacements. */
const LEGACY_MODES = ["publicroll", "gmroll", "blindroll", "selfroll"];
const MODERN_MODES = ["public", "gm", "blind", "self"];
const LEGACY_LABELS = ["CHAT.RollPublic", "CHAT.RollPrivate", "CHAT.RollBlind", "CHAT.RollSelf"];

/** Escaped HTML list of named terms for chat cards and the preview. */
export function renderTermsHTML({ terms }) {
	return '<ul class="maelstrom-roll-terms">' + terms.map((term, index) =>
		'<li><span class="term-label">' + escapeHTML(term.label) + '</span> <span class="term-value">'
		+ escapeHTML(index === 0 ? term.value : formatSigned(term.value)) + "</span></li>").join("") + "</ul>";
}

/** Explains a target held at zero; empty when the floor did not apply. */
export function renderFloorHTML({ raw }, cls = "") {
	return raw < 0 ? `<p${cls && ` class="${cls}"`}>` + escapeHTML(game.i18n.format("MAELSTROM.check.preview.floor", { raw })) + "</p>" : "";
}

/** Presets from the world setting; defaults when the setting is unavailable. */
export function getRollPresets() {
	try {
		return parsePresets(game.settings.get(SYSTEM_ID, "rollPresets"));
	} catch {
		return parsePresets(DEFAULT_PRESET_TEXT);
	}
}

/* -------------------------------------------- */
/* Visibility                                    */
/* -------------------------------------------- */

/** @returns {boolean} true on Foundry 14+, which renamed roll modes. */
function usesMessageModes() {
	return Number(globalThis.game?.release?.generation) >= 14;
}

/**
 * Every visibility mode valid for the running core, with localisable labels.
 * @returns {{id: string, label: string}[]}
 */
export function rollModeOptions() {
	if (usesMessageModes()) {
		const modes = globalThis.CONFIG?.ChatMessage?.modes ?? {};
		return MODERN_MODES.map((id, i) => ({ id, label: modes[id]?.label ?? LEGACY_LABELS[i] }));
	}
	return LEGACY_MODES.map((id, i) => ({ id, label: LEGACY_LABELS[i] }));
}

/** The user's current chat visibility, or public. */
export function defaultRollMode() {
	try {
		const value = game.settings.get("core", usesMessageModes() ? "messageMode" : "rollMode");
		return normalizeRollMode(value);
	} catch {
		return rollModeOptions()[0].id;
	}
}

/** Coerce any known (legacy or modern) mode id into a valid one for this core. */
export function normalizeRollMode(value, fallback) {
	const options = usesMessageModes() ? MODERN_MODES : LEGACY_MODES;
	const legacy = LEGACY_MODES.indexOf(value);
	const modern = MODERN_MODES.indexOf(value);
	const index = Math.max(legacy, modern);
	if (index >= 0) return options[index];
	return fallback ?? options[0];
}

/** Roll#toMessage option object for a visibility mode on this core. */
export function messageModeOption(mode) {
	const id = normalizeRollMode(mode);
	return usesMessageModes() ? { messageMode: id } : { rollMode: id };
}

/** Post a message without dice. Foundry 13 only applies rollMode itself to messages with rolls. */
export function createModeMessage(data, mode) {
	const option = messageModeOption(mode);
	if (option.rollMode) ChatMessage.applyRollMode(data, option.rollMode);
	return ChatMessage.create(data, option);
}

/** Disable interactive dice before Foundry sees an already evaluated blind roll. */
export function evaluateRoll(roll, mode) {
	return roll.evaluate({ allowInteractive: normalizeRollMode(mode) !== normalizeRollMode("blind") });
}

/* -------------------------------------------- */
/* Quick-roll memory                             */
/* -------------------------------------------- */

const lastCharacteristicAttribute = new Map();

export function rememberCharacteristicAttribute(actorUuid, slot, attribute) {
	lastCharacteristicAttribute.set(actorUuid + "#" + slot, attribute);
}

export function recallCharacteristicAttribute(actorUuid, slot) {
	return lastCharacteristicAttribute.get(actorUuid + "#" + slot);
}

/* -------------------------------------------- */
/* Hotbar                                        */
/* -------------------------------------------- */

const UUID_PATTERN = /^[A-Za-z0-9_.\-]+$/;
const ID_PATTERN = /^[A-Za-z0-9]+$/;
export const CHECK_DRAG_TYPE = "MaelstromCheck";

/**
 * Script for a hotbar macro. Values are validated and embedded as JSON string
 * literals, never interpolated as code. Returns null for unsafe input.
 * @param {{kind: "ability"|"attribute"|"characteristic", uuid: string, key: string}} spec
 *   uuid is the actor UUID; key is an item id, attribute name or characteristic slot.
 */
export function buildHotbarCommand({ kind, uuid, key }) {
	if (!UUID_PATTERN.test(String(uuid ?? "")) || !ID_PATTERN.test(String(key ?? ""))) return null;
	const call = { ability: "rollAbility", attribute: "rollCheck", characteristic: "rollCharacteristic" }[kind];
	if (!call) return null;
	// The hotbar runs macros without passing its click event, so read the key state.
	return [
		"const rollTarget = await fromUuid(" + JSON.stringify(uuid) + ");",
		'if (rollTarget?.documentName !== "Actor") return ui.notifications.warn(game.i18n.localize("MAELSTROM.check.hotbar.missingActor"));',
		"return rollTarget." + call + "(" + JSON.stringify(key) + ", { quick: game.keyboard.isModifierActive(\"Shift\") });"
	].join("\n");
}

/** Stable key used to reuse an existing macro for the same roll. */
export function hotbarKey({ kind, uuid, key }) {
	return [kind, uuid, key].join("|");
}

function hotbarSpec(data) {
	if (data?.type === CHECK_DRAG_TYPE) return { kind: data.kind, uuid: data.uuid, key: String(data.key ?? "") };
	if (data?.type === "Item" && typeof data.uuid === "string") {
		// Items inside a compendium actor cannot be read synchronously: leave those to core.
		const item = globalThis.fromUuidSync?.(data.uuid, { strict: false });
		if (item?.type !== "ability" || item.parent?.documentName !== "Actor") return null;
		return { kind: "ability", uuid: item.parent.uuid, key: item.id };
	}
	return null;
}

async function createHotbarMacro(spec, slot) {
	const command = buildHotbarCommand(spec);
	if (!command) return ui.notifications.warn(game.i18n.localize("MAELSTROM.check.hotbar.invalid"));
	const actor = await fromUuid(spec.uuid);
	if (actor?.documentName !== "Actor") return ui.notifications.warn(game.i18n.localize("MAELSTROM.check.hotbar.invalid"));
	let name;
	if (spec.kind === "ability") name = actor.items.get(spec.key)?.name;
	else if (spec.kind === "characteristic") name = actor.system.characteristics?.[spec.key];
	else name = game.i18n.localize("MAELSTROM.attribute.detail." + spec.key);
	if (!name) return ui.notifications.warn(game.i18n.localize("MAELSTROM.check.hotbar.invalid"));
	const flag = hotbarKey(spec);
	// A GM owns every macro, a player's included, and anyone can set this flag:
	// reuse only this user's own macro, and only while it is still the generated script.
	const macro = game.macros.find((m) => m.author?.id === game.user.id && m.type === "script"
		&& m.command === command && m.getFlag(SYSTEM_ID, "hotbar") === flag)
		?? await Macro.create({
			name: actor.name + ": " + name, type: "script", img: "icons/svg/d20-grey.svg", command,
			flags: { [SYSTEM_ID]: { hotbar: flag } }
		});
	if (macro) await game.user.assignHotbarMacro(macro, slot);
}

/* -------------------------------------------- */
/* Registration                                  */
/* -------------------------------------------- */

/** Call once from the init hook: registers the presets setting and hotbar drops. */
export function registerAbilityRolls() {
	game.settings.register(SYSTEM_ID, "rollPresets", {
		name: "MAELSTROM.check.settings.presets.name",
		hint: "MAELSTROM.check.settings.presets.hint",
		scope: "world",
		config: true,
		type: String,
		default: DEFAULT_PRESET_TEXT
	});

	Hooks.on("hotbarDrop", (bar, data, slot) => {
		// Core checks the lock only after this hook.
		const spec = bar.locked ? null : hotbarSpec(data);
		if (!spec) return undefined;
		createHotbarMacro(spec, slot).catch((error) => console.error("Maelstrom | Hotbar drop failed", error));
		return false;
	});
}
