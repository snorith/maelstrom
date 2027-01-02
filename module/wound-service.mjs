import { SYSTEM_ID } from "./constants.mjs";
import { validateWoundOperation, sameValue, WoundOperationError } from "./wound-operations.mjs";
import { woundRequestId } from "./wound-ids.mjs";
import { commitWoundRequest, readWoundJournal, planRepair, legacyTokenWoundOverrides, repairEpoch, journalEntry, counterStands, revisionId } from "./wound-journal.mjs";
import { createWoundRevision, readWoundBaseline } from "./wound-database.mjs";
import { escapeHTML } from "./display.mjs";

const CHANNEL = `system.${SYSTEM_ID}`;
const PROTOCOL = "wound-journal-v1";
const calls = new Map();
const unresolved = new Map();
const inFlight = new Set();
const retryTimers = new Map();
const actorQueues = new Map();
let connection = new AbortController();
const blockedCodes = new Set(["invalidActor", "invalidJournal", "invalidState", "requestIdReused", "permissionDenied", "legacyPending", "dependencyUnreadable", "recordBlocked"]);
// Never applied and never retried: the request is finished with an explanation.
const rejectedCodes = new Set(["invalidOperation", "invalidRequest", "historyReset", "dependencyUndone"]);
const isCompendium = (uuid) => !!uuid?.startsWith("Compendium.");
/** Changes when a GM repairs the history, which removes the receipts of earlier requests. */
// A token's receipts are in its own delta, so a repair of its base actor does not affect them.
const epochOf = (actor) => (actor.parent?.delta ? actor.parent.delta._source?.flags?.[SYSTEM_ID]?.woundEpoch
	: actor.getFlag?.(SYSTEM_ID, "woundEpoch")) ?? null;
export const isActiveGM = () => game.user.isGM && game.users.activeGM?.id === game.user.id;
const codeError = (code) => new WoundOperationError(code);
const storageKey = () => `${SYSTEM_ID}.wounds.${game.world.id}.${game.user.id}`;
const canEdit = (actor, userId, operation) => {
	const user = game.users.get(userId);
	return !!user?.active && (operation?.type !== "encounter" || user.isGM) && actor.testUserPermission(user, "OWNER");
};
const changed = (actor) => Hooks.callAll("maelstromWoundStatus", actor);
const save = () => sessionStorage.setItem(storageKey(), JSON.stringify([...unresolved]));

export function woundStatus(actor) {
	if (isCompendium(actor.uuid)) return "unsupportedActor";
	if (actor.system?.woundJournalError) return "invalidJournal";
	if (unresolved.get(actor.uuid)?.blockedError) return "blocked";
	return unresolved.has(actor.uuid) ? "pending" : !game.socket?.connected || !game.users?.activeGM ? "unavailable" : "ready";
}
export const pendingWoundOperation = (actor) => unresolved.get(actor.uuid)?.operation;

/** Localized text for a coordinator failure. Errors without a code count as unconfirmed writes. */
export function woundErrorText(error) {
	const key = `MAELSTROM.wounds.coordinator.${error?.code ?? "retryableWrite"}`;
	return game.i18n.localize(game.i18n.has(key) ? key : "MAELSTROM.wounds.journal.offline");
}

/** Notification text for actions that can fail validation as well as a wound write. */
export function actionErrorText(error, fallback = "") {
	return error instanceof WoundOperationError ? woundErrorText(error) : escapeHTML(error?.message || fallback);
}

async function resolveActor(uuid) {
	if (typeof uuid !== "string" || uuid.length > 256 || isCompendium(uuid)) return null;
	let actor;
	try { actor = await fromUuid(uuid); } catch { return null; }
	return actor?.documentName === "Actor" && actor.type === "character" && actor.uuid === uuid ? actor : null;
}

/** Fetch through core's database queue, not a possibly stale client collection. */
async function readJournal(actor) {
	const cls = CONFIG.Item.documentClass;
	// index:true returns raw records on the CLIENT. It does not reduce the
	// server payload for embedded items (which includes the full history).
	const items = await cls.database.get(cls, { parent: actor, index: true });
	// An existing local stream carries its own baseline. Before first adoption,
	// fetch fresh legacy numeric data (and token overrides) from the database too.
	if (items.some((item) => item.flags?.maelstrom?.woundJournal?.scope === actor.uuid)) return { items };
	return { items, ...await readWoundBaseline(actor) };
}

/**
 * A counterattack stands only while the attack that granted it does. The two
 * characters have separate histories, so the request names the other one's
 * record: `{ actor, event, counter }`. It travels beside the operation, which
 * is stored and replayed and so keeps its shape.
 */
const validRequires = (requires) => [requires?.actor, requires?.event, requires?.counter].every((value) => typeof value === "string" && value.length <= 256);
export async function dependencyStands(requires) {
	if (requires === undefined || requires === null) return true;
	if (!validRequires(requires)) return false;
	const actor = await resolveActor(requires.actor);
	if (!actor) return false;
	// Read from storage, like the commit itself: this client's copy can lag behind an undo.
	// A failed read is retried by the caller.
	const { items, baseline, overrides } = await readJournal(actor);
	let head;
	// A history that cannot be read does not show an undo. The request waits for a GM, and is not refused.
	try { head = readWoundJournal(items, actor.uuid, baseline, overrides); }
	catch { throw codeError("dependencyUnreadable"); }
	return counterStands(head, requires);
}

// The database acknowledgement can disappear on a brief disconnect. Bound
// the GM queue itself, independently of the caller's 15-second RPC timeout.
async function commitAttempt(actor, request, epoch, signal, requires) {
	let cancelled = false;
	function checkConnection() {
		if (cancelled || signal.aborted || !game.socket.connected || !isActiveGM()) throw codeError("retryableWrite");
	}
	// An unlinked token reads its base actor's records too, so it waits for those as well:
	// its first change would snapshot a history that is being put back.
	function untouched(uuid = actor.uuid) {
		const base = uuid.startsWith("Scene.") ? `Actor.${uuid.split(".").at(-1)}` : null;
		if (suspect.has(uuid) || suspect.has(base)) throw codeError("retryableWrite");
	}
	checkConnection();
	const deadline = Promise.withResolvers();
	const cancel = () => {
		cancelled = true;
		deadline.reject(codeError("retryableWrite"));
	};
	const timer = setTimeout(cancel, 10000);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const work = commitWoundRequest({
			read: async () => {
				checkConnection();
				// A record a player just touched is put back before anything is built on what is there now.
				untouched();
				const head = await readJournal(actor);
				untouched();
				return head;
			},
			create: record => {
				checkConnection();
				untouched();
				return createWoundRevision(actor, record);
			},
			canWrite: () => {
				checkConnection();
				return canEdit(actor, request.senderId, request.operation);
			},
			isCurrent: () => epochOf(actor) === epoch,
			stands: async () => {
				checkConnection();
				// The other character's history is not read while a record of it is being put back:
				// shortened by a deletion it can read as valid, with the undo of the parent attack gone
				// or the attack itself gone. Either answer would be wrong, so the request is tried again.
				// A malformed dependency names no actor to wait for: it does not stand, and the request ends.
				const named = requires && validRequires(requires);
				if (named) untouched(requires.actor);
				const standing = await dependencyStands(requires);
				if (named) untouched(requires.actor);
				return standing;
			},
			clear: async (id) => {
				checkConnection();
				// Never an accident: it is a record stripped of its content, or an item placed to block changes.
				console.warn(`Maelstrom | Removing item ${id} of "${actor.name}": it occupies the ID of the next wound record.`);
				await removeItem(actor, id);
				ui.notifications.warn(game.i18n.format("MAELSTROM.wounds.journal.strayCleared", { name: escapeHTML(actor.name) }), { permanent: true });
			}
		}, actor.uuid, request);
		// An already dispatched create can still land. Retrying the original
		// request reads its receipt or competes for the same revision ID.
		return await Promise.race([work, deadline.promise]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", cancel);
	}
}

/** Core returns normally when a hook refuses a deletion: the item is then still there, and the request waits for a GM. */
async function removeItem(actor, id, options) {
	await actor.deleteEmbeddedDocuments("Item", [id], options);
	if (actor.items.has(id)) throw codeError("recordBlocked");
}

// Serialize the entire read/propose/create loop locally. Deterministic
// revision IDs still arbitrate other GM windows and late writes.
function enqueue(actor, task) {
	const work = (actorQueues.get(actor.uuid) ?? Promise.resolve()).then(task);
	const tail = work.catch(() => {});
	actorQueues.set(actor.uuid, tail);
	void tail.then(() => { if (actorQueues.get(actor.uuid) === tail) actorQueues.delete(actor.uuid); });
	return work;
}

/**
 * Core never settles a write whose reply was lost with the connection, which
 * would block the actor's queue. There is no time limit: while connected, a
 * deletion that is only slow could otherwise land on later records that reuse its IDs.
 */
export async function untilDisconnect(task) {
	const { signal } = connection;
	const lost = Promise.withResolvers();
	const cancel = () => lost.reject(codeError("connectionLost"));
	signal.addEventListener("abort", cancel, { once: true });
	try { return await Promise.race([task(signal), lost.promise]); }
	finally { signal.removeEventListener("abort", cancel); }
}

/** The base actor's records that a token's delta has changed or deleted. Never legitimate: see discardCopies. */
function alteredCopies(actor) {
	const delta = actor.parent?.delta?.collections.items;
	return Array.from(actor.parent?.baseActor?.items ?? []).filter((item) => journalEntry(item) && delta?.manages(item.id));
}

/**
 * Journal records split by owner: deleting an inherited one would leave a tombstone and a gap.
 * A token's changed or deleted copies count as the base actor's records, which repair puts back first.
 */
function journalRecords(actor) {
	const base = actor.parent?.baseActor, altered = alteredCopies(actor), restored = new Set(altered.map((item) => item.id));
	const own = Array.from(actor.items).filter((item) => !restored.has(item.id));
	const records = [...own, ...altered].map((item) => item._source ?? item).filter(journalEntry);
	return { owned: records.filter((item) => !base?.items.has(item._id)), inherited: records.filter((item) => base?.items.has(item._id)), restores: altered.length > 0 };
}

/** What a repair would delete and store. `restores` is set when it first puts back a token's copies of base records. */
export function woundRepairPlan(actor) {
	const { owned, inherited, restores } = journalRecords(actor);
	const plan = planRepair(owned, inherited, actor.uuid, actor.system._source.wounds, legacyTokenWoundOverrides(actor));
	return restores ? { ...plan, restores } : plan;
}

/** Core also returns normally when a hook refuses or alters an update. A token must hold its own numbers. */
function isRepairStored(actor, epoch, state) {
	const own = legacyTokenWoundOverrides(actor), stored = actor.system._source.wounds;
	return epochOf(actor) === epoch && (!own || (own.wounds && own.bloodloss))
		&& sameValue(stored.bloodloss, state.bloodloss)
		&& state.wounds.every((value, slot) => sameValue(value, stored.wounds[slot]));
}

/**
 * Give a repaired token a first record of its own, which changes nothing. Data
 * copied from the token then carries its wounds, not only its base actor's.
 */
async function startTokenHistory(actor, { bloodloss }) {
	const operation = { type: "setBleedingCount", expectedValue: bloodloss, value: bloodloss };
	try { await commitAttempt(actor, { id: woundRequestId(), senderId: game.user.id, operation }, epochOf(actor), connection.signal); }
	catch (error) { console.warn("Maelstrom | The repaired token has no record of its own yet", error); }
}

/**
 * Replace an unreadable history with its last readable numbers. The numbers and
 * the new epoch are stored first: if deletion is then interrupted the history is
 * still invalid, and running the repair again gives the same result.
 *
 * One step comes before the epoch: a token's own copies and deletions of its base
 * actor's records are discarded. They are never valid, discarding them only shows
 * the base actor's records again, and when that alone mends the history no request
 * needs retiring, so no epoch is written.
 */
export function repairWoundJournal(actor) {
	return enqueue(actor, () => untilDisconnect(async (signal) => {
		if (!isActiveGM() || !game.socket.connected) throw codeError("unavailable");
		if (woundStatus(actor) !== "invalidJournal") return false;
		if (actor.parent?.baseActor?.system.woundJournalError) throw codeError("repairBase");
		// A base actor's record that the token deleted or changed leaves a gap no deletion can close.
		const altered = alteredCopies(actor).map((item) => item.id);
		if (altered.length) {
			await discardCopies(actor, altered);
			changed(actor);
			if (!actor.system.woundJournalError) return true;
		}
		const { records, state } = woundRepairPlan(actor);
		if (state) {
			// Without diff:false core omits numbers that match the base actor's, and
			// the token would inherit the base actor's wounds instead.
			const epoch = repairEpoch(actor, woundRequestId());
			await actor.update({
				"system.wounds.wounds": state.wounds, "system.wounds.bloodloss": state.bloodloss,
				[`flags.${SYSTEM_ID}.woundEpoch`]: epoch
			}, { maelstromRepair: true, diff: false });
			if (!isRepairStored(actor, epoch, state)) throw codeError("repairNotStored");
		}
		if (signal.aborted || !game.socket.connected || !isActiveGM()) throw codeError("connectionLost");
		await actor.deleteEmbeddedDocuments("Item", records.map((item) => item._id), { maelstromRepair: true });
		resetRecords(actor);
		changed(actor);
		if (actor.system.woundJournalError) throw codeError("invalidJournal");
		if (state && actor.parent) await startTokenHistory(actor, state);
		return true;
	}));
}

/* -------------------------------------------- */
/* Records touched outside the wound controls     */
/* -------------------------------------------- */

/*
 * The server lets an owner write a character's items, so a modified client can
 * create, change or delete a record whatever the item checks say. The active GM
 * always says so, naming the user, and undoes only what it can undo from what it
 * has just been handed, never from a copy kept earlier: a kept copy goes stale
 * (a second GM, a lost reply, an import), and putting a stale record back
 * destroys valid history.
 *  - A record a player creates is removed. Only the coordinator creates records.
 *  - A record a player deletes is created again from the deleted document.
 *  - A record a player rewrites cannot be put back. The GM is told to check History.
 */
// Core writes each operation's own details into the options it is given, so every call gets its own object.
const repairing = () => ({ maelstromRepair: true, renderSheet: false });
// Items players created in this session. One of these that is or becomes a record is a forgery.
const witnessed = new Set();
// Those of them that were judged and kept, because valid records were built on them.
const keptForged = new Set();
// IDs seen holding a record. Used only to notice a record emptied by a write that leaves no trace
// of what it held: if this is incomplete a warning is missed, and nothing else depends on it.
const seenRecords = new Set();
/** Note the records an actor holds. Called when the world loads and as records appear. */
export function noteRecords(actor) {
	for (const item of actor?.items ?? []) if (journalEntry(item)) seenRecords.add(witnessKey(actor, item.id));
	if (actor) epochs.set(actor.uuid, epochOf(actor));
}
// The repair epoch of each actor as this client last saw it: an update says what was written, not
// always what it replaced (a whole replacement of the flags shows nothing of the epoch it drops).
const epochs = new Map();
const hadRecords = (actor) => Array.from(seenRecords).some((key) => key.startsWith(`${actor.uuid}.`));
function forgetKeys(set, uuid) {
	for (const key of Array.from(set)) if (key.startsWith(`${uuid}.`)) set.delete(key);
}
/** The actor's records were replaced or removed by a GM: the IDs they used mean nothing now. */
function resetRecords(actor) {
	forgetKeys(seenRecords, actor.uuid);
	noteRecords(actor);
}
const wasRecord = (actor, id) => seenRecords.has(witnessKey(actor, id))
	|| (!!actor.parent?.baseActor && seenRecords.has(witnessKey(actor.parent.baseActor, id)));
const witnessKey = (actor, id) => `${actor.uuid}.${id}`;
/** A GM replaced the documents under this UUID: what players made there before is no longer known. */
export function forgetWitnessed(uuid) {
	forgetKeys(witnessed, uuid);
	forgetKeys(keptForged, uuid);
}

/**
 * A token's own copy or deletion of its base actor's record is never legitimate.
 * Discarding it shows the base actor's record again. Core refuses to restore a
 * changed copy through an update, so the copy is deleted first.
 */
async function discardCopies(actor, ids) {
	const delta = actor.parent.delta.collections.items;
	const copies = ids.filter((id) => !delta.isTombstone(id));
	if (copies.length) await actor.deleteEmbeddedDocuments("Item", copies, repairing());
	await delta.restoreDocuments(ids);
	// Core returns normally when a hook refuses the restore, which leaves the gap in place.
	if (ids.some((id) => delta.manages(id) || !actor.items.has(id))) throw codeError("repairNotStored");
}

const names = (actor, userId) => ({ name: escapeHTML(actor.name), user: escapeHTML(game.users.get(userId)?.name ?? "") });
const warnTamper = (result, actor, userId) => ui.notifications.warn(
	game.i18n.format(`MAELSTROM.wounds.journal.${result}`, names(actor, userId)), { permanent: true });

// A commit waits while an actor is listed here, so nothing is built on a record about to be removed or restored.
const suspect = new Map();
function hold(actor, by) {
	const held = (suspect.get(actor.uuid) ?? 0) + by;
	held ? suspect.set(actor.uuid, held) : suspect.delete(actor.uuid);
}
function undoTamper(actor, userId, undo) {
	hold(actor, 1);
	return enqueue(actor, () => untilDisconnect(undo)).then((result) => { if (result) warnTamper(result, actor, userId); }, (error) => {
		console.error("Maelstrom | Could not undo a wound record changed outside the wound controls", error);
		warnTamper("tamperKept", actor, userId);
	}).finally(() => hold(actor, -1));
}

const byGM = (userId) => !!game.users.get(userId)?.isGM;
const onActor = (item) => item.parent?.documentName === "Actor";
// Core reports a replaced or deleted field under an operator key.
export const writesKey = (changes, name) => Object.keys(changes ?? {}).some((key) => key.replace(/^(?:==|-=)/, "") === name);
const sourcesOf = (actor, without) => Array.from(actor.items).filter((item) => !without(item)).map((item) => item._source ?? item);
const ofBase = (actor, id) => !!actor.parent?.baseActor?.items.has(id);
/**
 * Remove a player-made item. Under an ID of a token's base actor it is a copy that hides the base
 * actor's record: deleting it alone would leave the record deleted for the token.
 */
async function clearForged(actor, id) {
	if (!ofBase(actor, id)) return removeItem(actor, id, repairing());
	await discardCopies(actor, [id]);
	// What the ID holds now is the base actor's record, which no player made.
	witnessed.delete(witnessKey(actor, id));
}

/**
 * Whether records that no player made depend on this player-made one: it sits under the ID its
 * revision belongs to (a duplicate under another ID does not), and one of `others` follows it in
 * its own history. A history copied from it does not count: that starts from its own first record
 * and reads without this one. Nor does it matter whether the whole history reads, which damage to
 * an unrelated record would fail whatever is done with this one.
 */
function reliedOn(item, others) {
	const record = journalEntry(item);
	if (!record || item.id !== revisionId(record.scope, record.revision)) return false;
	return others.map(journalEntry).some((entry) => entry?.scope === record.scope && entry.revision > record.revision);
}

/**
 * Remove the item the player was seen to create, and only that one: by the time
 * this runs a GM's valid record may hold the same ID.
 */
const removeForged = (item) => async () => {
	const actor = item.parent;
	if (actor.items.get(item.id) !== item || !witnessed.has(witnessKey(actor, item.id))) return null;
	// Its content may have been stripped while this waited: then it is no longer a record.
	const record = journalEntry(item);
	if (!record) return null;
	// A copy over a base actor's record is never kept, whatever reads with it: the history without
	// it is the one with the base actor's record, which the copy hides from the test below.
	if (ofBase(actor, item.id)) {
		await clearForged(actor, item.id);
		return "tamperRemoved";
	}
	// Already judged: valid records were built on it. Damage elsewhere since must not undo that.
	if (keptForged.has(witnessKey(actor, item.id))) return "tamperKept";
	// It stays when valid records were built on it: removing it would break them all.
	if (reliedOn(item, sourcesOf(actor, (other) => witnessed.has(witnessKey(actor, other.id))))) {
		keptForged.add(witnessKey(actor, item.id));
		return "tamperKept";
	}
	await clearForged(actor, item.id);
	return "tamperRemoved";
};

/** A record created by a player did not come from the coordinator. Core supplies the user ID. */
export function recordCreated(item, _options, userId) {
	if (!onActor(item)) return;
	const key = witnessKey(item.parent, item.id);
	if (journalEntry(item)) seenRecords.add(key);
	if (byGM(userId)) return void (witnessed.delete(key), keptForged.delete(key));
	witnessed.add(key);
	// Whatever held this ID before, this item has not been judged.
	keptForged.delete(key);
	if (journalEntry(item) && isActiveGM()) return undoTamper(item.parent, userId, removeForged(item));
}

/** A player changed a record, or turned an item into one. Only an item this client saw the player create is removed. */
export function recordUpdated(item, changes, _options, userId) {
	if (!onActor(item) || byGM(userId) || !isActiveGM()) return;
	// A whole-flags replacement says nothing of what was there, so an item known as a record counts too.
	// The system's own flags, by the paths written and not by what the values say: another module's
	// flag may hold any text. A replacement of all the flags counts when it leaves some of the system's.
	const written = writtenPaths(changes), own = `flags.${SYSTEM_ID}`;
	const touched = written.some((path) => path === own || path.startsWith(`${own}.`))
		|| (touches(written, own) && item.flags?.[SYSTEM_ID] !== undefined);
	const record = journalEntry(item);
	// An empty replacement of the flags writes no path, and still empties a record.
	const flags = writesKey(changes, "flags") || touches(written, "flags");
	if (!record && !touched && !(flags && wasRecord(item.parent, item.id))) return;
	if (record && witnessed.has(witnessKey(item.parent, item.id))) return undoTamper(item.parent, userId, removeForged(item));
	warnTamper("tamperUnknown", item.parent, userId);
}

/*
 * Core removes every item of one deletion before it reports any of them, and a second deletion can
 * arrive while the first is being undone. So the deleted records of an actor wait together, and are
 * judged together when the actor's queue reaches them: each alone can look unneeded when the rest
 * of the history is gone too.
 */
const deleted = new Map();
/** A player deleted a record. Core hands over the deleted item, so it is put back as it was a moment ago. */
export function recordDeleted(item, _options, userId) {
	if (!onActor(item)) return;
	const actor = item.parent;
	// Whether a player made it is settled now: by the time it is judged its ID may hold another item.
	// That it was kept goes with the item whoever removed it, a GM's own removal of a forgery included.
	const kept = keptForged.delete(witnessKey(actor, item.id));
	if (byGM(userId)) return;
	const forged = witnessed.delete(witnessKey(actor, item.id));
	// A copy over a base actor's record may have been stripped of its content before it was deleted:
	// the gap it leaves is in the base actor's history all the same.
	const inherited = ofBase(actor, item.id) && journalEntry(actor.parent.baseActor.items.get(item.id));
	if (!(journalEntry(item) || inherited) || !isActiveGM()) return;
	let waiting = deleted.get(actor.uuid);
	if (!waiting) {
		deleted.set(actor.uuid, waiting = { records: [] });
		waiting.done = restoreDeleted(actor, waiting);
	}
	waiting.records.push({ item, forged, kept, userId });
	return waiting.done;
}

function restoreDeleted(actor, waiting) {
	const warn = (results) => { for (const [userId, result] of results) warnTamper(result, actor, userId); };
	// No commit reads the history from the deletion until it has been dealt with.
	hold(actor, 1);
	return enqueue(actor, () => untilDisconnect(async () => {
		// Deletions that arrive from here on wait for the next turn.
		deleted.delete(actor.uuid);
		const key = (item) => witnessKey(actor, item.id), source = (item) => item._source ?? item.toObject();
		const results = new Map(), delta = actor.parent?.delta?.collections.items;
		try {
			// A record under an ID of a token's base actor is the base actor's, whatever was deleted there
			// (the token's view of it, or a player's copy over it): the gap left behind is closed, and
			// that alone. Nothing is created over the base actor's record.
			const inherited = waiting.records.filter(({ item }) => ofBase(actor, item.id));
			for (const { item, userId } of inherited) {
				const occupied = actor.items.has(item.id) && !delta?.isTombstone(item.id) && delta?.manages(item.id);
				if (occupied && !witnessed.has(key(item))) { results.set(userId, "tamperKept"); continue; }
				if (occupied || delta?.isTombstone(item.id)) await clearForged(actor, item.id);
				if (!results.has(userId)) results.set(userId, "tamperRestored");
			}
			const own = waiting.records.filter((record) => !inherited.includes(record));
			const genuine = own.filter(({ forged }) => !forged), forgeries = own.filter(({ forged }) => forged);
			// A forgery removed by its own author stays removed, unless records no player made were
			// built on it: those are put back like any other record. Each is judged by what follows
			// it, not by whether the whole history reads, which another damaged record would fail
			// whatever is put back. A stray duplicate under another ID is never needed.
			const after = [...sourcesOf(actor, (other) => witnessed.has(key(other))), ...genuine.map(({ item }) => source(item))];
			const needed = forgeries.filter(({ item, kept }) => kept || reliedOn(item, after));
			for (const { item, forged, userId } of [...genuine, ...needed]) {
				if (!results.has(userId)) results.set(userId, "tamperRestored");
				// A forgery planted under the deleted record's ID is removed first. Anything else there is left.
				if (actor.items.has(item.id)) {
					if (!witnessed.has(key(item))) { results.set(userId, "tamperKept"); continue; }
					await clearForged(actor, item.id);
				}
				const made = await actor.createEmbeddedDocuments("Item", [item.toObject()], { ...repairing(), keepId: true });
				if (!made?.length) throw new Error("The record could not be put back.");
				// It is still a record a player made, and one that was judged: records depend on it.
				if (forged) { witnessed.add(key(item)); keptForged.add(key(item)); }
			}
		} catch (error) {
			console.error("Maelstrom | Could not undo a wound record changed outside the wound controls", error);
			for (const { userId } of waiting.records) results.set(userId, "tamperKept");
		}
		return results;
	})).then(warn, (error) => {
		// The connection was lost: nothing more is known than that the records are gone.
		console.error("Maelstrom | Could not undo a wound record changed outside the wound controls", error);
		warn(new Map(waiting.records.map(({ userId }) => [userId, "tamperKept"])));
	}).finally(() => hold(actor, -1));
}

// The injury notes beside them are ordinary text a player edits on the sheet.
const WOUND_NUMBERS = ["system.wounds.wounds", "system.wounds.bloodloss"];
/**
 * An update of an actor that bears on its wound history. Items written this way fire no item hook, so
 * what changed is not known. The stored wound numbers and the repair epoch are reported as well.
 */
export function actorItemsUpdated(actor, changes, _options, userId) {
	// The epoch is written only by a GM's repair, whatever else the update holds. It is compared with
	// the one last seen here; for an actor not seen before, the written paths are all there is to go by.
	const written = writtenPaths(changes), before = epochs.get(actor.uuid), now = epochOf(actor);
	const epoch = epochs.has(actor.uuid) ? before !== now : touches(written, `flags.${SYSTEM_ID}.woundEpoch`);
	epochs.set(actor.uuid, now);
	if (!writesKey(changes, "items")) {
		if (byGM(userId) || !isActiveGM()) return;
		// The stored numbers of a character with a history are a GM's repair's to write too: the sheet and
		// the actor class refuse them on the client that calls, no more than that.
		// An unlinked token's are written through its synthetic actor, which is reported here too.
		const numbers = WOUND_NUMBERS.some((part) => touches(written, part)) && (hadRecords(actor) || Array.from(actor.items).some(journalEntry));
		if (numbers || epoch) warnTamper("tamperUnknown", actor, userId);
		return;
	}
	const held = hadRecords(actor);
	if (byGM(userId)) {
		forgetWitnessed(actor.uuid);
		return resetRecords(actor);
	}
	// A player's ordinary Import Data arrives this way too. It is reported only when records
	// are involved (the actor was seen holding some, or holds some now) or the epoch changed.
	noteRecords(actor);
	if (isActiveGM() && (epoch || held || hadRecords(actor))) warnTamper("tamperUnknown", actor, userId);
}

/** An unlinked token's records can be written through the token. */
export function tokenUpdated(token, changes, _options, userId) {
	const written = writtenPaths(changes).filter((path) => path === "delta" || path.startsWith("delta."));
	if (!written.length) return;
	// The epoch of its actor is read again: the delta holds it.
	if (!token.actorLink && token.actor) epochs.set(token.actor.uuid, epochOf(token.actor));
	// A GM's replacement of the token's items leaves nothing known of what players made there.
	// Its other writes (a biography, an attribute) change none of that.
	if (byGM(userId)) return void (touches(written, "delta.items") && forgetWitnessed(token.uuid));
	// A token's other differences from its actor (a biography, an attribute) are written this way too.
	// Only the items, the stored wound numbers and the system's own flags (the repair epoch) bear on the history.
	const wounds = ["delta.items", ...WOUND_NUMBERS.map((part) => `delta.${part}`), `delta.flags.${SYSTEM_ID}`].some((part) => touches(written, part));
	if (wounds && isActiveGM() && !token.actorLink && token.actor) warnTamper("tamperUnknown", token.actor, userId);
}

/** Whether one of the written paths is this part, lies in it, or replaces something that holds it. */
const touches = (written, part) => written.some((path) => `${part}.`.startsWith(`${path}.`) || path.startsWith(`${part}.`));
/**
 * The paths an update writes. A part replaced or removed whole is one path, since it shows nothing of
 * what it held: an operator key (Foundry 13), an operator object (Foundry 14 hands the hook those in
 * place of the keys), or anything else that is not a plain object. Dotted keys are followed, each
 * segment with its own operator, as another client can send them.
 */
function writtenPaths(changes, prefix = "") {
	return Object.entries(changes ?? {}).flatMap(([key, value]) => {
		const names = [];
		let whole = false;
		for (const segment of key.split(".")) {
			const name = segment.replace(/^(?:==|-=)/, "");
			names.push(name);
			if ((whole = name !== segment)) break;
		}
		const path = prefix + names.join(".");
		const plain = !!value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
		return whole || !plain ? [path] : writtenPaths(value, `${path}.`);
	});
}

async function receive(message, senderId) {
	if (!message || message.protocol !== PROTOCOL || typeof senderId !== "string") return;
	if (message.kind === "reply") {
		const call = calls.get(message.callId);
		if (!call || call.userId !== senderId || !game.users.get(senderId)?.isGM) return;
		calls.delete(message.callId);
		clearTimeout(call.timer);
		message.error ? call.reject(codeError(message.error)) : call.resolve(message.result);
		return;
	}
	if (message.kind !== "operation" || !isActiveGM()) return;
	if (typeof message.callId !== "string" || message.callId.length > 64) return;
	const { signal } = connection;
	try {
		const actor = await resolveActor(message.actorUuid);
		if (!actor) throw codeError("invalidActor");
		if (!canEdit(actor, senderId, message.request?.operation)) throw codeError("permissionDenied");
		const request = { id: message.request?.id, operation: message.request?.operation, senderId };
		const epoch = message.request?.epoch ?? null;
		const result = await enqueue(actor, () => commitAttempt(actor, request, epoch, signal, message.request?.requires));
		reply(senderId, message.callId, { result });
	} catch (error) {
		reply(senderId, message.callId, { error: error.code ?? "retryableWrite" });
	}
}

function reply(userId, callId, data) {
	game.socket.emit(CHANNEL, { protocol: PROTOCOL, kind: "reply", callId, ...data }, { recipients: [userId] });
}

function rpc(actor, request) {
	if (!game.socket.connected) return Promise.reject(codeError("unavailable"));
	if (!canEdit(actor, game.user.id)) return Promise.reject(codeError("permissionDenied"));
	const userId = game.users.activeGM?.id;
	if (!userId) return Promise.reject(codeError("unavailable"));
	const callId = woundRequestId();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => { calls.delete(callId); reject(codeError("retryableWrite")); }, 15000);
		calls.set(callId, { resolve, reject, timer, userId });
		game.socket.emit(CHANNEL, { protocol: PROTOCOL, kind: "operation", callId, actorUuid: actor.uuid, request }, { recipients: [userId] });
	});
}

function scheduleRetry(actor) {
	if (retryTimers.has(actor.uuid) || !unresolved.has(actor.uuid) || unresolved.get(actor.uuid).blockedError) return;
	retryTimers.set(actor.uuid, setTimeout(async () => {
		retryTimers.delete(actor.uuid);
		if (!game.socket.connected || !game.users.activeGM) return;
		try { await retryWoundOperation(actor); }
		catch (error) {
			if (!error.notified && (blockedCodes.has(error.code) || rejectedCodes.has(error.code))) {
				globalThis.ui?.notifications?.warn(game.i18n.localize(`MAELSTROM.wounds.coordinator.${error.code}`));
			}
		}
	}, 2000));
}

function finish(actor, request, result) {
	if (unresolved.get(actor.uuid) !== request) return;
	unresolved.delete(actor.uuid);
	clearTimeout(retryTimers.get(actor.uuid));
	retryTimers.delete(actor.uuid);
	try { save(); }
	catch {
		// A durable result is still a success if local cleanup fails. A stale
		// saved request is safe to replay under its original ID after reload.
		globalThis.ui?.notifications?.warn(game.i18n.localize("MAELSTROM.wounds.journal.storageCleanup"));
	}
	Hooks.callAll("maelstromWoundResult", actor, request.operation, result);
	changed(actor);
}

async function send(actor, request) {
	if (inFlight.has(actor.uuid)) throw codeError("pending");
	inFlight.add(actor.uuid);
	if (request.blockedError) {
		delete request.blockedError;
		// Otherwise a reload during this attempt would restore the old block.
		try { save(); } catch { /* The original request is already persisted. */ }
	}
	try {
		// Old unpublished lease requests cannot be blindly converted to new edits.
		if (request.protocol !== PROTOCOL) throw codeError("legacyPending");
		const result = await rpc(actor, request);
		if (!["committed", "rejected"].includes(result?.status) || result.id !== request.id) throw codeError("retryableWrite");
		finish(actor, request, result);
		if (result.error) {
			// One notification per result, independent of how many sheets are open
			// or whether this attempt was a manual or automatic retry.
			globalThis.ui?.notifications?.warn(game.i18n.localize(`MAELSTROM.wounds.coordinator.${result.error}`));
			throw Object.assign(codeError(result.error), { notified: true });
		}
		return result;
	} catch (error) {
		if (unresolved.has(actor.uuid)) {
			if (rejectedCodes.has(error.code)) finish(actor, request, { status: "rejected", error: error.code });
			else if (blockedCodes.has(error.code)) {
				request.blockedError = error.code;
				clearTimeout(retryTimers.get(actor.uuid));
				retryTimers.delete(actor.uuid);
				try { save(); } catch { /* The original request is already persisted. */ }
			} else scheduleRetry(actor);
		}
		throw error;
	} finally { inFlight.delete(actor.uuid); changed(actor); }
}

/** `requires` names another character's record that this change depends on: see dependencyStands. */
export async function submitWoundOperation(actor, operation, { requires } = {}) {
	validateWoundOperation(operation);
	if (isCompendium(actor.uuid)) throw codeError("unsupportedActor");
	if (operation.type === "encounter" && !game.user.isGM) throw codeError("permissionDenied");
	if (unresolved.has(actor.uuid)) throw codeError("pending");
	// Checked before it is saved: a saved request is sent again until it is answered.
	if (requires !== undefined && requires !== null && !validRequires(requires)) throw codeError("invalidRequest");
	const request = { protocol: PROTOCOL, id: woundRequestId(), actorUuid: actor.uuid, operation, epoch: epochOf(actor),
		...(requires ? { requires } : {}) };
	unresolved.set(actor.uuid, request);
	try { save(); } catch {
		// Never sent, so it must not read as a pending write that will retry.
		unresolved.delete(actor.uuid);
		throw codeError("storageFailed");
	}
	changed(actor);
	return send(actor, request);
}

export function retryWoundOperation(actor) {
	const request = unresolved.get(actor.uuid);
	if (!request) return Promise.resolve();
	return send(actor, request);
}

/** One-time handling for pending requests from the unreleased lease prototype. */
export async function discardWoundRequest(actor) {
	const request = unresolved.get(actor.uuid);
	if (!request || request.protocol === PROTOCOL || inFlight.has(actor.uuid) || !canEdit(actor, game.user.id)) throw codeError("pending");
	const confirmed = await foundry.applications.api.DialogV2.confirm({
		window: { title: game.i18n.localize("MAELSTROM.wounds.journal.legacyTitle") },
		content: `<p>${game.i18n.localize("MAELSTROM.wounds.journal.legacyConfirm")}</p>`
	});
	if (!confirmed) return false;
	finish(actor, request, { status: "rejected", error: "legacyPending" });
}

export function woundCoordinatorControls(actor) {
	const request = unresolved.get(actor.uuid);
	return {
		canResolveLegacyWounds: !!request && request.protocol !== PROTOCOL,
		woundBlockReason: blockedCodes.has(request?.blockedError) ? `MAELSTROM.wounds.coordinator.${request.blockedError}` : null
	};
}

async function resumePending() {
	for (const uuid of unresolved.keys()) {
		const actor = await resolveActor(uuid);
		if (actor) scheduleRetry(actor);
	}
	changed(null);
}

export function registerWoundService() {
	try {
		for (const [uuid, request] of JSON.parse(sessionStorage.getItem(storageKey()) ?? "[]")) {
			if (request?.actorUuid === uuid && !isCompendium(uuid)) {
				if (!blockedCodes.has(request.blockedError)) delete request.blockedError;
				unresolved.set(uuid, request);
			}
		}
	} catch { /* Invalid local data cannot confer write authority. */ }
	game.socket.on(CHANNEL, receive);
	game.socket.on("disconnect", () => {
		connection.abort();
		connection = new AbortController();
		for (const pending of calls.values()) { clearTimeout(pending.timer); pending.reject(codeError("retryableWrite")); }
		calls.clear();
		changed(null);
	});
	game.socket.on("connect", resumePending);
	Hooks.on("userConnected", resumePending);
	game.maelstrom ??= {};
	game.maelstrom.wounds = { submit: submitWoundOperation, retry: retryWoundOperation, discard: discardWoundRequest };
	void resumePending();
}
