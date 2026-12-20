import { rollOutcome } from "./rolls.mjs";

const bands = ["criticalsuccess", "success", "fail", "criticalfail"];
const matrix = [
	["miss", "hit", "serious", "critical"],
	["free", "miss", "hit", "serious"],
	["free", "bonus", "miss", "half"],
	["free-fumble", "free-fumble", "fumble", "fumble"]
];

export function combatOutcome(roll, target, edition) {
	return edition !== 2 && roll >= 96 ? "criticalfail" : rollOutcome(roll, target);
}

export function opposed(attack, defence) {
	const result = matrix[bands.indexOf(attack)]?.[bands.indexOf(defence)];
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

export function specialTable(result, kind, missile, edition, roll) {
	const blunt = kind === "blunt";
	const fumble = result.includes("fumble");
	const category = fumble ? (kind === "firearm" ? "firearm" : missile ? "missile" : "hand / thrown")
		: blunt ? "blunt" : "edged / pointed";
	const page = fumble ? [0, 90, kind === "firearm" ? 107 : 106, missile ? 173 : 172][edition]
		: [0, 88, 104, blunt ? 169 : 168][edition] + (result === "critical" ? edition === 3 ? 2 : 1 : 0);
	const gap = edition !== 2 && result === "critical" && roll >= 90 && roll <= 92;
	return [fumble ? "Fumble" : result, category, "PDF p. " + page, "d100 = " + roll,
		gap ? "Unlisted range, referee decides" : ""].filter(Boolean).join(" · ");
}

export function healingInterval(edition, resting, care) {
	return [null, [1,2,7,14], [1,2,2,7], [1,2,7,7]][edition][(resting ? 0 : 2) + (care ? 0 : 1)];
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
