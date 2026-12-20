/** Pure d100 rules shared by the preview, standalone checks and combat. */
export function rollBands(target, { alwaysCriticalFail = false } = {}) {
	const t = Number.isFinite(target) ? Math.max(target, 0) : 0;
	const failFrom = 96;
	const success = Math.min(Math.floor(t), failFrom - 1);
	return {
		critical: Math.min(Math.floor(t / 10), success),
		success, failFrom, criticalFail: alwaysCriticalFail || t <= 90
	};
}

export function rollOutcome(roll, target, options) {
	const bands = rollBands(target, options);
	if (roll >= bands.failFrom) return bands.criticalFail ? "criticalfail" : "fail";
	if (roll > bands.success) return "fail";
	return roll <= bands.critical ? "criticalsuccess" : "success";
}

export const MAX_PRESETS = 12;
const MAX_PRESET_LABEL = 40;
const MAX_PRESET_VALUE = 200;

/**
 * Placeholder difficulty steps. They are not taken from the rulebooks; the
 * "rollPresets" world setting replaces them.
 */
export const DEFAULT_PRESET_TEXT = "Very easy: +30; Easy: +20; Hard: -20; Very hard: -30";

const ROMAN_RANKS = { I: 1, II: 2, III: 3, IV: 4, V: 5 };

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
 * Stack a base target with named modifier terms. The total floors at 0; the unfloored sum is kept so the floor can be shown.
 * @param {{label: string, value: number}} base
 * @param {{label: string, value: number}[]} modifiers - zero-valued terms are omitted
 */
export function stackNamedTerms(base, modifiers = []) {
	const terms = [{ label: base.label, value: Number.isFinite(base.value) ? base.value : 0 },
		...modifiers.filter((term) => Number.isFinite(term.value) && term.value !== 0)];
	const raw = terms.reduce((sum, term) => sum + term.value, 0);
	return { terms, raw, total: Math.max(raw, 0) };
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
