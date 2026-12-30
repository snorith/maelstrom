import { advanceRound, canRest, HEALING_INTERVALS } from "./combat-rules.mjs";

const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const integer = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const label = s => typeof s === "string" && s.length > 0 && s.length <= 240;
const shape = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj)
	&& Object.keys(obj).every(k => keys.includes(k));
const fields = ["excluded", "conditions", "stun", "bandage", "down", "dead"];

export function canonical(state) {
	const result = { wounds: [...state.wounds], bloodloss: state.bloodloss };
	const encounter = {};
	for (const key of fields) {
		const value = state.encounter?.[key];
		if (Array.isArray(value) ? value.length : value) encounter[key] = structuredClone(value);
	}
	if (Object.keys(encounter).length) result.encounter = encounter;
	return result;
}

export function validSnapshot(state) {
	if (!shape(state, ["wounds","bloodloss","encounter"]) || !Array.isArray(state.wounds)
		|| state.wounds.length !== 11 || ![...state.wounds,state.bloodloss].every(n => n === null || Number.isFinite(n))
		|| !Number.isFinite(state.wounds.reduce((a,b) => a+b,0))) return false;
	const e = state.encounter;
	if (e === undefined) return true;
	if (!shape(e,fields) || !integer(e.stun ?? 0, 10000) || !integer(e.bandage ?? 0, 2)
		|| ![e.down,e.dead].every(v => v === undefined || typeof v === "boolean")) return false;
	const { excluded = [], conditions = [] } = e;
	return Array.isArray(excluded) && excluded.length <= 10 && excluded.every((n,i) =>
		integer(n,9) && (!i || n > excluded[i-1]) && state.wounds[n] > 0)
		&& Array.isArray(conditions) && conditions.length <= 32 && conditions.every(c =>
			shape(c,["label","attribute","modifier","rounds"]) && label(c.label)
			&& label(c.attribute) && integer(Math.abs(c.modifier),1000) && typeof c.modifier === "number"
			&& integer(c.rounds,10000)) && equal(canonical(state),state);
}

const eventPattern = /^(?:(?:attack|edit|rest):[\w-]{1,64}|(?:correction|round):[\w-]{1,64}:[1-9]\d{0,15}|undo:[1-9]\d{0,15})$/;
export function validEncounter(op) {
	const rest = typeof op.event === "string" && op.event.startsWith("rest:");
	if (Object.hasOwn(op,"counter") && (typeof op.counter !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(op.counter)
		|| typeof op.event !== "string" || !op.event.startsWith("attack:"))) return false;
	return shape(op,["type","event","revision","before","after","label","counter",...(rest ? ["days","interval"] : [])])
		&& label(op.event) && eventPattern.test(op.event) && label(op.label)
		&& integer(op.revision,Number.MAX_SAFE_INTEGER) && validSnapshot(op.before) && validSnapshot(op.after)
		&& (!rest || (integer(op.days,3660) && HEALING_INTERVALS.has(op.interval) && op.days >= op.interval));
}

/** Whether healing would reduce any wound. */
export function canHeal({ wounds, encounter }) {
	return wounds.some((v,i) => v > 0 && !encounter?.excluded?.includes(i));
}

// Blank slots become 0. Recorded revisions replay through this, so it must not change.
export function healStep(state) {
	const excluded = state.encounter?.excluded ?? [];
	return canonical({ ...state, wounds: state.wounds.map((v,i) => excluded.includes(i) ? v : v > 0 ? v-1 : 0) });
}

export function healDays(state, days, interval) {
	let next = state;
	for (let n = Math.floor(days / interval); n > 0; n--) {
		const step = healStep(next);
		if (step.wounds.every((v,i) => v === next.wounds[i])) break;
		next = step;
	}
	return next;
}

// The same history-dependent predicates run during immutable replay and proposal.
export function permitted(state, op, history) {
	const last = history.last;
	if (op.revision !== (last?.revision ?? 0) || !equal(state,op.before) || history.events.has(op.event)) return false;
	const [kind,key,undo] = op.event.split(":");
	if (kind === "undo") return last && +key === last.revision && last.kind !== "undo" && equal(op.after,last.before);
	if (kind === "correction") return last?.kind === "undo" && last.root === key && last.revision === +undo;
	if (kind === "round") return equal(op.after,canonical(advanceRound(state)));
	if (kind === "rest") return canRest(state) && equal(op.after,healDays(state,op.days,op.interval));
	return true;
}

export function remember(history, revision, before, operation) {
	const [kind,key] = operation.event?.split(":") ?? [operation.type];
	const root = kind === "undo" ? history.last?.root : ["attack","correction"].includes(kind) ? key : undefined;
	if (operation.event) history.events.add(operation.event);
	history.last = { revision, before, kind, root };
}
