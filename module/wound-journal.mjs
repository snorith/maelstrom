import { canonical, validSnapshot, permitted, remember } from "./encounter.mjs";
import { applyWoundOperation, validateWoundOperation, WoundOperationError } from "./wound-operations.mjs";
import { woundLeaseId } from "./wound-ids.mjs";

export const JOURNAL_FLAG = "woundJournal";
export const journalEntry = (item) => item.flags?.maelstrom?.[JOURNAL_FLAG];
const fail = () => { throw new WoundOperationError("invalidJournal"); };
export const revisionId = (scope, revision) => woundLeaseId(`journal-v1:${scope}:${revision}`);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const projections = new WeakMap();
export const woundTotal = state => state.wounds.reduce((sum, value) => sum + value, 0);

/** Local derived-data cache only; authoritative commit reads always replay. */
export function projectWoundJournal(actor, baseline) {
	if (!actor) return null;
	const items = [];
	for (const item of actor.items ?? []) {
		const entry = item.getFlag?.("maelstrom", JOURNAL_FLAG) ?? item.flags?.maelstrom?.[JOURNAL_FLAG];
		if (entry) items.push({ _id: item.id ?? item._id, flags: { maelstrom: { [JOURNAL_FLAG]: entry } } });
	}
	if (!items.length) { projections.delete(actor); return null; }
	const overrides = legacyTokenWoundOverrides(actor);
	// Compare complete contents, NOT just head ID: privileged edits, removals,
	// inherited changes and same-ID corruption must invalidate cached validation.
	const signature = JSON.stringify([actor.uuid, baseline.wounds, baseline.bloodloss, overrides, items]);
	const cached = projections.get(actor);
	if (cached?.signature === signature) return cached.state;
	const head = readWoundJournal(items, actor.uuid, baseline, overrides);
	const projection = canonical(head.state);
	if (head.previousTotal !== undefined) projection.previousTotal = head.previousTotal;
	const state = freezeState(projection);
	projections.set(actor, { signature, state });
	return state;
}

/**
 * Whether the attack recorded as `event` in this history granted the counterattack
 * card `counter` and has not been undone. Both the GM's commit and the combat
 * dialogs ask this.
 */
export function counterStands(head, { event, counter }) {
	const receipt = Array.from(head.requests.values()).find((entry) => !entry.error && entry.request.operation.event === event);
	return receipt?.request.operation.counter === counter && !head.history.events.has(`undo:${receipt.revision}`);
}

export function validateJournalRequest(request) {
	if (!request || !/^[a-zA-Z0-9_-]{16,64}$/.test(request.id ?? "")
		|| typeof request.senderId !== "string" || !request.senderId) {
		throw new WoundOperationError("invalidRequest");
	}
	validateWoundOperation(request.operation);
}

function freezeState(value) {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) freezeState(child);
		Object.freeze(value);
	}
	return value;
}

function validState(state) {
	if (state?.encounter !== undefined && !validSnapshot(state)) fail();
	// The pure operation validates state without altering the input.
	applyWoundOperation(state, { type: "healAll" });
	return canonical(state);
}

function outcome(state, operation, history) {
	if (operation.type === "encounter") return permitted(state, operation, history)
		? { state: canonical(operation.after), error: null } : { state, error: "conflict" };
	try { return { state: applyWoundOperation(state, operation), error: null }; }
	catch (error) {
		if (error.code !== "conflict" && error.code !== "invalidState") throw error;
		return { state, error: error.code };
	}
}

const scopeActorId = scope => /(?:^|\.)Actor\.([^.]+)$/.exec(scope)?.[1];

/** Choose the stream a clone, export or unlinked token starts from. */
function inheritedHead(heads, scope, overrides) {
	const leavesOf = (list) => {
		const parents = new Set(list.map((head) => head.parentScope));
		return list.filter((head) => !parents.has(head.scope));
	};
	let candidates = heads;
	if (overrides) {
		const base = new Set(overrides.baseScopes);
		const id = scopeActorId(scope);
		// A token keeps its delta items when its Represented Actor changes.
		// Wounds recorded for the former actor do not belong to the new one.
		candidates = heads.filter((head) => isRelated(head.scope, scope, overrides) && !(overrides.repaired && base.has(head.scope)));
		// A copied token follows the original token, not the base actor.
		const own = leavesOf(candidates.filter((head) => !base.has(head.scope)));
		if (own.length === 1) return own[0];
		const baseHead = candidates.find((head) => head.scope === `Actor.${id}`);
		if (!own.length && baseHead) return baseHead;
	}
	let leaves = leavesOf(candidates);
	if (leaves.length > 1) {
		// An actor exported from a token carries both streams; the token's is current.
		const fromToken = (head) => !head.scope.startsWith("Actor.");
		const tokens = new Set(leaves.filter(fromToken).map((head) => scopeActorId(head.scope)));
		leaves = leaves.filter((head) => fromToken(head) || !tokens.has(scopeActorId(head.scope)));
	}
	if (leaves.length > 1 || (candidates.length && !leaves.length)) fail();
	return leaves[0];
}

/** Read and validate complete immutable streams, including inherited token history. */
export function readWoundJournal(items, scope, baseline, overrides) {
	const streams = new Map();
	for (const item of items) {
		const entry = journalEntry(item);
		if (!entry) continue;
		if (entry.version !== 1 || typeof entry.scope !== "string" || !entry.scope
			|| !Number.isSafeInteger(entry.revision) || entry.revision < 1
			|| item._id !== revisionId(entry.scope, entry.revision)) fail();
		if (!streams.has(entry.scope)) streams.set(entry.scope, []);
		streams.get(entry.scope).push(entry);
	}
	const heads = new Map();
	for (const [key, entries] of streams) {
		entries.sort((a, b) => a.revision - b.revision);
		let state, previousTotal, beforeLastTotal;
		const requests = new Map();
		const history = { events: new Set() };
		for (const [index, entry] of entries.entries()) {
			if (entry.revision !== index + 1) fail();
			validateJournalRequest(entry.request);
			if (requests.has(entry.request.id)) fail();
			if (index === 0) {
				if (entry.parentScope !== null && typeof entry.parentScope !== "string") fail();
				state = validState(entry.baseline);
				previousTotal = entry.baselinePreviousTotal;
				if (previousTotal !== undefined && !Number.isFinite(previousTotal)) fail();
			}
			const next = outcome(state, entry.request.operation, history);
			if (!next.error) {
				// At exactly END Domesday needs the direction of travel. Undo
				// restores the direction before the accepted change, even when
				// rejected requests intervened.
				const prior = previousTotal;
				if (entry.request.operation.event?.startsWith("undo:")) previousTotal = beforeLastTotal;
				else if (woundTotal(state) !== woundTotal(next.state)) previousTotal = woundTotal(state);
				beforeLastTotal = prior;
				remember(history, entry.revision, state, entry.request.operation);
			}
			if (!equal(next.state, entry.state) || next.error !== entry.error) fail();
			state = next.state;
			requests.set(entry.request.id, entry);
		}
		heads.set(key, { scope: key, revision: entries.length, state, previousTotal,
			parentScope: entries[0].parentScope, history, requests });
	}
	if (heads.has(scope)) return heads.get(scope);
	// A clone/export or unlinked token starts from the inherited leaf stream.
	// Its first local revision snapshots that state; later base edits cannot change it.
	const inherited = inheritedHead([...heads.values()], scope, overrides);
	let state = inherited?.state ?? validState(baseline);
	let previousTotal = inherited?.previousTotal;
	// A pre-journal token may already override one or both numeric fields.
	// Apply those only over history actually inherited from its current base actor,
	// never over a token journal imported/copied with the token itself.
	if (inherited && (overrides?.wounds || overrides?.bloodloss) && overrides.baseScopes.includes(inherited.scope)) {
		const encounter = structuredClone(state.encounter);
		if (overrides.wounds) {
			previousTotal = undefined;
			if (encounter) delete encounter.excluded;
		}
		state = validState(canonical({ encounter, wounds: overrides.wounds ? baseline.wounds : state.wounds,
			bloodloss: overrides.bloodloss ? baseline.bloodloss : state.bloodloss }));
	}
	// A repaired token takes nothing from its base actor, but its records still replace the
	// base actor's for an actor exported from it.
	const replaced = overrides?.repaired && !inherited
		? inheritedHead([...heads.values()], scope, { ...overrides, repaired: false }) : inherited;
	return { scope, revision: 0, state, previousTotal, history: { events: new Set() },
		parentScope: replaced?.scope ?? null, requests: new Map() };
}

/** Whether a stream belongs to this character, not to a token's former Represented Actor. */
const isRelated = (stream, scope, overrides) => !overrides || overrides.baseScopes.includes(stream)
	|| scopeActorId(stream) === scopeActorId(scope);

/**
 * The last state that replays cleanly: the character's own records, else the
 * history they were copied from. Revision numbers are separate in every stream,
 * so an ancestor is chosen by parentage and never by its length. `uncertain`
 * means nothing identified one, and the stored numbers are kept.
 */
function recoverWoundState(related, inherited, scope, baseline, overrides) {
	const streams = Map.groupBy(related, (item) => journalEntry(item).scope);
	const readable = (key) => {
		const stream = (streams.get(key) ?? []).sort((a, b) => journalEntry(a).revision - journalEntry(b).revision);
		for (let count = stream.length; count > 0; count--) {
			try { return { items: stream.slice(0, count), head: readWoundJournal(stream.slice(0, count), key, baseline) }; }
			catch { /* Try without the newest record. */ }
		}
	};
	const own = readable(scope);
	if (own) return { state: own.head.state };
	const others = [...streams.keys()].filter((key) => key !== scope).map(readable).filter(Boolean);
	const stored = { state: canonical(baseline), uncertain: true };
	// A pre-journal token that overrides both numbers takes neither from its base actor's history:
	// what it gets is its stored numbers, whatever that history says.
	const overridden = (from) => !!(overrides?.wounds && overrides.bloodloss && overrides.baseScopes.includes(from));
	// The unreadable history may still name the stream it was copied from: one of the
	// character's own, or for a token its base actor's.
	const parent = (streams.get(scope) ?? []).map(journalEntry).find((entry) => entry.revision === 1)?.parentScope;
	const named = others.find(({ head }) => head.scope === parent);
	// It began from the stored numbers, and from no other history.
	if (parent === null) return stored;
	if (typeof parent === "string") {
		// The named stream is among the character's records or its base actor's. Either way it is
		// read as this character inherits it, so a token's stored numbers and an earlier repair count.
		// A named stream that cannot be read: any other history is someone else's, or an earlier
		// ancestor's, and adopting it would store wounds that were never this character's.
		const base = named?.items ?? inherited.filter((item) => journalEntry(item).scope === parent);
		// A token repaired before takes nothing from its base actor: what it gets is its stored numbers.
		// From another token's history a repaired copy still inherits, as `inheritedHead` has it.
		if (!base.length || (overrides?.repaired && overrides.baseScopes.includes(parent))) return stored;
		try { return { state: readWoundJournal(base, scope, baseline, overrides).state, ...(overridden(parent) && { uncertain: true }) }; }
		catch { return stored; }
	}
	// No first record says where the history began. Of the character's own records none can be
	// read, so what the other histories give is a guess; with no record of its own it simply inherits.
	try {
		const { state, parentScope } = readWoundJournal([...others.flatMap(({ items }) => items), ...inherited], scope, baseline, overrides);
		// Nothing readable was inherited either: the history that is deleted leaves only the stored numbers.
		return streams.has(scope) || (related.length && parentScope === null) || overridden(parentScope) ? { state, uncertain: true } : { state };
	}
	catch { return stored; }
}

/**
 * How to repair an invalid history: the records to delete and the wounds to
 * store. `owned` records can be deleted; `inherited` ones belong to a token's
 * base actor. The state is null when only a former actor's records are at fault,
 * and a former actor's readable stream is always kept. `uncertain` is set when
 * the wounds could not be recovered from any history.
 */
export function planRepair(owned, inherited, scope, baseline, overrides) {
	const { related = [], former = [] } = Object.groupBy(owned, (item) =>
		isRelated(journalEntry(item).scope, scope, overrides) ? "related" : "former");
	const broken = [...Map.groupBy(former, (item) => journalEntry(item).scope)].flatMap(([key, stream]) => {
		try { readWoundJournal(stream, key, baseline); return []; }
		catch { return stream; }
	});
	try {
		readWoundJournal([...related, ...inherited], scope, baseline, overrides);
		return { records: broken, state: null };
	} catch { /* The character's own history needs the repair. */ }
	return { records: [...related, ...broken], ...recoverWoundState(related, inherited, scope, baseline, overrides) };
}

/** Marks a repair. It names the actor, because token data survives a change of Represented Actor. */
export const repairEpoch = (actor, id) => `${actor.uuid}.${id}`;
const epochActorId = (epoch) => epoch?.split(".").at(-2);

/**
 * What a token's own delta says about its wounds. A repaired token starts from
 * its stored numbers and no longer inherits; numbers stored by a repair for a
 * former actor are not overrides for the current one.
 */
export function tokenWoundOverrides(delta, actorId, baseScopes) {
	const epoch = delta?.flags?.maelstrom?.woundEpoch;
	const repaired = !!epoch && epochActorId(epoch) === actorId;
	const has = (key) => (!epoch || repaired) && Object.hasOwn(delta?.system?.wounds ?? {}, key);
	return { wounds: has("wounds"), bloodloss: has("bloodloss"), baseScopes: [...new Set(baseScopes)], ...(repaired ? { repaired } : {}) };
}

export function legacyTokenWoundOverrides(actor) {
	const token = actor?.parent;
	if (!token?.delta) return undefined;
	const baseScopes = Array.from(token.baseActor?.items ?? [], (item) =>
		item.getFlag?.("maelstrom", JOURNAL_FLAG)?.scope ?? item.flags?.maelstrom?.[JOURNAL_FLAG]?.scope).filter(Boolean);
	// The server may have the base's first revision before its broadcast reaches us.
	if (token.baseActor?.uuid) baseScopes.push(token.baseActor.uuid);
	return tokenWoundOverrides(token.delta._source, actor.id, baseScopes);
}

export function journalResult(entry, request) {
	if (!equal(entry.request, request)) throw new WoundOperationError("requestIdReused");
	return { id: request.id, status: entry.error ? "rejected" : "committed", error: entry.error };
}

export function nextWoundRevision(head, request) {
	validateJournalRequest(request);
	const next = outcome(head.state, request.operation, head.history);
	const revision = head.revision + 1;
	if (!Number.isSafeInteger(revision)) fail();
	return {
		_id: revisionId(head.scope, revision), type: "equipment", name: `Wound revision ${revision} (internal)`,
		flags: { maelstrom: { [JOURNAL_FLAG]: {
			version: 1, scope: head.scope, revision, request: structuredClone(request),
			...(revision === 1 ? { baseline: head.state, parentScope: head.parentScope } : {}),
			...(revision === 1 && head.previousTotal !== undefined ? { baselinePreviousTotal: head.previousTotal } : {}),
			state: next.state, error: next.error
		} } }
	};
}

/** Competing/late writers can only create the same next immutable revision. */
export async function commitWoundRequest({ read, create, canWrite, isCurrent = () => true, stands, clear }, scope, request) {
	validateJournalRequest(request);
	for (let attempt = 0; attempt < 16; attempt++) {
		if (!await canWrite()) throw new WoundOperationError("permissionDenied");
		const { items, baseline, overrides } = await read();
		const head = readWoundJournal(items, scope, baseline, overrides);
		const existing = head.requests.get(request.id);
		if (existing) return journalResult(existing, request);
		// Only a request without a receipt can have been made before a repair.
		if (!isCurrent()) throw new WoundOperationError("historyReset");
		// Nor can a recorded request lose what it depended on: only a new one is refused.
		if (stands && !await stands()) throw new WoundOperationError("dependencyUndone");
		const proposed = nextWoundRevision(head, request);
		if (!await canWrite()) throw new WoundOperationError("permissionDenied");
		try {
			const created = await create(proposed);
			if (created) return journalResult(proposed.flags.maelstrom[JOURNAL_FLAG], request);
		} catch { /* Read through the database to distinguish collision/lost reply. */ }
		const fresh = await read();
		const latest = readWoundJournal(fresh.items, scope, fresh.baseline, fresh.overrides);
		if (latest.requests.has(request.id)) return journalResult(latest.requests.get(request.id), request);
		// An item that is not a record, placed at the next revision's ID, would refuse every change.
		if (clear && fresh.items.some((item) => item._id === proposed._id && !journalEntry(item))) {
			await clear(proposed._id);
			continue;
		}
		// Missing result is not proof of failure: the proposed creation may arrive
		// later. A retry will reuse the same request ID and the same next revision.
		if (latest.revision === head.revision) throw new WoundOperationError("retryableWrite");
	}
	throw new WoundOperationError("retryableWrite");
}
