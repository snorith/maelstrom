import { rollOutcome } from "./rolls.mjs";

export const OUTCOMES = ["criticalsuccess", "success", "fail", "criticalfail"];
const matrix = [
	["miss", "hit", "serious", "critical"],
	["free", "miss", "hit", "serious"],
	["free", "bonus", "miss", "half"],
	["free-fumble", "free-fumble", "fumble", "fumble"]
];

export function combatOutcome(roll, target, edition) {
	return rollOutcome(roll, target, { alwaysCriticalFail: edition !== 2 });
}

export function opposed(attack, defence) {
	const result = matrix[OUTCOMES.indexOf(attack)]?.[OUTCOMES.indexOf(defence)];
	if (!result) throw new Error("Invalid combat result");
	return result;
}

export function conditionModifier(encounter, attribute, edition) {
	const stunned = encounter?.stun && edition === 2 && attribute === "defence" ? -10 : 0;
	return (encounter?.conditions ?? []).reduce((sum, c) =>
		sum + (c.attribute === "all" || c.attribute === attribute ? c.modifier : 0), stunned);
}

export function damageResult(result, roll, armour, kind, edition) {
	const half = edition === 3 ? Math.floor : Math.ceil;
	const gross = result === "half" ? half(roll / 2) : ["critical", "serious"].includes(result)
		? roll * 2 : result === "hit" ? roll : 0;
	const damage = Math.max(0, gross - Math.max(0, armour));
	return { damage, bleed: damage >= 10 && (kind === "sharp" || (kind === "firearm" && edition === 2)) ? 1 : 0,
		stun: damage >= 10 && kind === "blunt" ? 2 : 0 };
}

/** Rulebook reference for a special result. The caller supplies the wording. */
export function specialTable(result, kind, missile, edition, roll) {
	const blunt = kind === "blunt";
	const fumble = result.includes("fumble");
	const category = fumble ? (kind === "firearm" ? "firearm" : missile ? "missile" : "hand")
		: blunt ? "blunt" : "edged";
	const page = fumble ? [0, 90, kind === "firearm" ? 107 : 106, missile ? 173 : 172][edition]
		: [0, 88, 104, blunt ? 169 : 168][edition] + (result === "critical" ? edition === 3 ? 2 : 1 : 0);
	const gap = edition !== 2 && result === "critical" && roll >= 90 && roll <= 92;
	return { result: fumble ? "fumble" : result, category, page, roll, gap };
}

// Days per healed point by edition: rest with care, rest, active with care, active.
const healingDays = { 1: [1,2,7,14], 2: [1,2,2,7], 3: [1,2,7,7] };

/**
 * Every interval a recorded rest may use. Stored revisions are revalidated on
 * each replay, so an interval dropped from the table must still be listed here.
 */
export const HEALING_INTERVALS = new Set(Object.values(healingDays).flat());

export function healingInterval(edition, resting, care) {
	return healingDays[edition][(resting ? 0 : 2) + (care ? 0 : 1)];
}

/** Points of damage above Endurance that a character survives. */
export const DEATH_MARGIN = 20;

/**
 * Shared by the sheet, combat and status notices. In Domesday a character
 * recovering to exactly END stays down, hence the previous total.
 */
export function healthStatus({ total, previousTotal, encounter, endurance }, edition) {
	return {
		dead: !!encounter?.dead || total > endurance + DEATH_MARGIN,
		unconscious: !!encounter?.down || total > endurance
			|| (edition === 1 && total === endurance && previousTotal > endurance)
	};
}

export function advanceRound(state) {
	const next = structuredClone(state);
	const e = next.encounter ?? {};
	if (next.bloodloss > 0) next.wounds[10] = (next.wounds[10] ?? 0) + next.bloodloss;
	if (e.bandage && !--e.bandage) next.bloodloss = Math.max(0, next.bloodloss - 1);
	if (e.stun) e.stun--;
	if (e.conditions) e.conditions = e.conditions.filter(c => !c.rounds || --c.rounds > 0);
	return next;
}

export function canRest(state) {
	const e = state.encounter;
	return !(state.bloodloss > 0 || e?.dead || e?.stun || e?.bandage || e?.conditions?.some(c => c.rounds));
}
