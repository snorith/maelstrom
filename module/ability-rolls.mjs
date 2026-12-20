/**
 * Standalone roll helpers: difficulty presets, named modifier terms, ability
 * rank bonuses, roll visibility, hotbar macros. Everything above
 * registerAbilityRolls() is pure (no Foundry globals) so it is node-testable;
 * Foundry globals are only touched inside functions, never at import time.
 */

import { SYSTEM_ID } from "./constants.mjs";

export const MAX_PRESETS = 12;
const MAX_PRESET_LABEL = 40;
const MAX_PRESET_VALUE = 200;

/**
 * Placeholder difficulty steps. They are not taken from the rulebooks; the
 * "rollPresets" world setting replaces them.
 */
export const DEFAULT_PRESET_TEXT = "Very easy: +30; Easy: +20; Hard: -20; Very hard: -30";

const ROMAN_RANKS = { I: 1, II: 2, III: 3, IV: 4, V: 5 };

/** Visibility modes: Foundry 13 legacy ids and the Foundry 14 replacements. */
const LEGACY_MODES = ["publicroll", "gmroll", "blindroll", "selfroll"];
const MODERN_MODES = ["public", "gm", "blind", "self"];
const LEGACY_LABELS = ["CHAT.RollPublic", "CHAT.RollPrivate", "CHAT.RollBlind", "CHAT.RollSelf"];

function escapeHtml(value) {
	return String(value ?? "").replace(/[&<>"']/g, (c) =>
		({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/* -------------------------------------------- */
/* Ranks                                         */
/* -------------------------------------------- */

/**
 * Numeric rank from the free-text rank field. Roman I–V or a whole number of
 * at most two digits; anything else (including blank) is 0. Text is never
 * evaluated as a formula.
 * @param {unknown} text
 * @returns {number}
 */
export function parseRank(text) {
	const value = String(text ?? "").trim().toUpperCase();
	if (Object.hasOwn(ROMAN_RANKS, value)) return ROMAN_RANKS[value];
	return /^\d{1,2}$/.test(value) ? Number(value) : 0;
}

/**
 * Rank bonus: parsed rank multiplied by the configured per-rank bonus.
 * Non-finite or blank bonuses count as 0.
 * @returns {{rank: number, perRank: number, bonus: number}}
 */
export function rankBonus(rankText, perRank) {
	const rank = parseRank(rankText);
	const each = Number.isFinite(perRank) ? perRank : 0;
	return { rank, perRank: each, bonus: rank * each };
}

/* -------------------------------------------- */
/* Terms                                         */
/* -------------------------------------------- */

/**
 * Normalise caller modifiers: bare numbers become unnamed terms. Non-finite
 * entries are dropped.
 * @param {Array<number|{label?: string, value: number}>} entries
 * @param {string} [fallbackLabel]
 * @returns {{label: string, value: number}[]}
 */
export function normalizeTerms(entries = [], fallbackLabel = "") {
	return entries
		.map((entry) => (typeof entry === "number" ? { label: fallbackLabel, value: entry } : entry))
		.filter((entry) => entry && Number.isFinite(entry.value))
		.map((entry) => ({ label: String(entry.label ?? fallbackLabel), value: entry.value }));
}

/**
 * Stack a base target with named modifier terms. The total floors at 0 like
 * stackModifiers; the unfloored sum is kept so the floor can be shown.
 * @param {{label: string, value: number}} base
 * @param {{label: string, value: number}[]} modifiers - zero-valued terms are omitted
 */
export function stackNamedTerms(base, modifiers = []) {
	const terms = [{ label: base.label, value: Number.isFinite(base.value) ? base.value : 0 },
		...modifiers.filter((term) => Number.isFinite(term.value) && term.value !== 0)];
	const raw = terms.reduce((sum, term) => sum + term.value, 0);
	return { terms, raw, total: Math.max(raw, 0) };
}

export function formatSigned(value) {
	return value > 0 ? "+" + value : String(value);
}

/** Plain-text breakdown: "Attack 55, Armour penalty -10 = 45". */
export function formatNamedBreakdown({ terms, raw, total }) {
	const parts = terms.map((term, index) => {
		const value = index === 0 ? String(term.value) : formatSigned(term.value);
		return term.label ? term.label + " " + value : value;
	});
	return parts.join(", ") + (terms.length > 1 || raw !== total ? " = " + total : "");
}

/** Escaped HTML list of named terms for chat cards and the preview. */
export function renderTermsHTML({ terms }) {
	return '<ul class="maelstrom-roll-terms">' + terms.map((term, index) =>
		'<li><span class="term-label">' + escapeHtml(term.label) + '</span> <span class="term-value">'
		+ escapeHtml(index === 0 ? term.value : formatSigned(term.value)) + "</span></li>").join("") + "</ul>";
}

/**
 * Outcome bands for a target, mirroring rollOutcome.
 * @returns {{target: number, critical: number, success: number, failFrom: number, criticalFail: boolean}}
 */
export function previewBands(target) {
	const t = Number.isFinite(target) ? Math.max(target, 0) : 0;
	return { target: t, critical: Math.floor(t / 10), success: Math.min(t, 95), failFrom: 96, criticalFail: t <= 90 };
}

/* -------------------------------------------- */
/* Presets                                       */
/* -------------------------------------------- */

/**
 * Parse "Label: +20; Label: -10" (semicolons or newlines). Invalid entries are
 * ignored; labels and values are bounded. A blank setting means no presets;
 * a non-blank setting with nothing valid falls back to the defaults.
 * @returns {{label: string, value: number}[]}
 */
export function parsePresets(text) {
	if (!String(text ?? "").trim()) return [];
	const presets = [];
	for (const chunk of String(text ?? "").split(/[;\n]/)) {
		const match = /^(.+?)\s*[:=|]\s*([+\-\u2212]?\d{1,3})\s*$/.exec(chunk.trim());
		if (!match) continue;
		const label = match[1].trim().slice(0, MAX_PRESET_LABEL);
		const value = Number(match[2].replace("\u2212", "-"));
		if (!label || Math.abs(value) > MAX_PRESET_VALUE) continue;
		presets.push({ label, value });
		if (presets.length >= MAX_PRESETS) break;
	}
	return presets.length ? presets : parsePresets(DEFAULT_PRESET_TEXT);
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
	const options = rollModeOptions().map((o) => o.id);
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
	return [
		"const rollTarget = await fromUuid(" + JSON.stringify(uuid) + ");",
		'if (rollTarget?.documentName !== "Actor") return ui.notifications.warn(' + JSON.stringify("Actor not found.") + ");",
		"return rollTarget." + call + "(" + JSON.stringify(key) + ", { quick: !!scope?.event?.shiftKey });"
	].join("\n");
}

/** Stable key used to reuse an existing macro for the same roll. */
export function hotbarKey({ kind, uuid, key }) {
	return [kind, uuid, key].join("|");
}

function hotbarSpec(data) {
	if (data?.type === CHECK_DRAG_TYPE) return { kind: data.kind, uuid: data.uuid, key: String(data.key ?? "") };
	if (data?.type === "Item" && typeof data.uuid === "string") {
		const item = globalThis.fromUuidSync?.(data.uuid);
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
	const macro = game.macros.find((m) => m.isOwner && m.getFlag(SYSTEM_ID, "hotbar") === flag)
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
		const spec = hotbarSpec(data);
		if (!spec) return undefined;
		createHotbarMacro(spec, slot).catch((error) => console.error("Maelstrom | Hotbar drop failed", error));
		return false;
	});
}
