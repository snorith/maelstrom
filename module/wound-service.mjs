import { SYSTEM_ID } from "./constants.mjs";
import { validateWoundOperation, sameValue, WoundOperationError } from "./wound-operations.mjs";
import { woundRequestId } from "./wound-ids.mjs";
import { commitWoundRequest, readWoundJournal, planRepair, legacyTokenWoundOverrides, repairEpoch, journalEntry, counterStands } from "./wound-journal.mjs";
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
const blockedCodes = new Set(["invalidActor", "invalidJournal", "invalidState", "requestIdReused", "permissionDenied", "legacyPending"]);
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
export async function dependencyStands(requires) {
	if (requires === undefined || requires === null) return true;
	if (![requires.actor, requires.event, requires.counter].every((value) => typeof value === "string" && value.length <= 256)) return false;
	const actor = await resolveActor(requires.actor);
	if (!actor) return false;
	try {
		const head = readWoundJournal(Array.from(actor.items, (item) => item._source ?? item), actor.uuid,
			actor.system._source.wounds, legacyTokenWoundOverrides(actor));
		return counterStands(head, requires);
	} catch { return false; }
}

// The database acknowledgement can disappear on a brief disconnect. Bound
// the GM queue itself, independently of the caller's 15-second RPC timeout.
async function commitAttempt(actor, request, epoch, signal, requires) {
	let cancelled = false;
	function checkConnection() {
		if (cancelled || signal.aborted || !game.socket.connected || !isActiveGM()) throw codeError("retryableWrite");
	}
	function untouched() {
		if (suspect.has(actor.uuid)) throw codeError("retryableWrite");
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
			stands: () => dependencyStands(requires),
			clear: async (id) => {
				checkConnection();
				console.warn(`Maelstrom | Removing item ${id} of "${actor.name}": it occupies the ID of the next wound record.`);
				await actor.deleteEmbeddedDocuments("Item", [id]);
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

/** Journal records split by owner: deleting an inherited one would leave a tombstone and a gap. */
function journalRecords(actor) {
	const base = actor.parent?.baseActor;
	const records = Array.from(actor.items, (item) => item._source ?? item).filter(journalEntry);
	return { owned: records.filter((item) => !base?.items.has(item._id)), inherited: records.filter((item) => base?.items.has(item._id)) };
}

/** What a repair would delete and store. */
export function woundRepairPlan(actor) {
	const { owned, inherited } = journalRecords(actor);
	return planRepair(owned, inherited, actor.uuid, actor.system._source.wounds, legacyTokenWoundOverrides(actor));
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
 */
export function repairWoundJournal(actor) {
	return enqueue(actor, () => untilDisconnect(async (signal) => {
		if (!isActiveGM() || !game.socket.connected) throw codeError("unavailable");
		if (woundStatus(actor) !== "invalidJournal") return false;
		if (actor.parent?.baseActor?.system.woundJournalError) throw codeError("repairBase");
		// A base actor's record that the token deleted or changed leaves a gap no deletion can close.
		if (await discardCopies(actor, journalEntry)) {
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
 * create, change or delete a record whatever the item checks say. Records never
 * change once written, so each GM client keeps a copy of every record as it first
 * saw it or as a GM wrote it. Nothing a player does updates that copy. When a
 * player touches a character's records, the active GM compares them with the
 * copies and puts back what differs.
 *
 * The copies can be incomplete: a record may have reached the world by a route
 * that was not seen. So a missing copy never means a forgery. A record is
 * removed only when this client saw a player create it, or turn an item it knew
 * not to be a record into one. Anything else is reported and left alone. A
 * record forged while no GM client was running is learnt like any other.
 */
const trusted = new Map();
const copiesOf = (actor) => trusted.get(actor.uuid) ?? trusted.set(actor.uuid, new Map()).get(actor.uuid);
const entryText = (item) => JSON.stringify([item.type, journalEntry(item._source ?? item) ?? null]);
const repairing = { maelstromRepair: true, renderSheet: false };
// Items a player was seen to create, or to turn into a record. Only these are ever removed.
const witnessed = new Set();
const witnessKey = (actor, id) => `${actor.uuid}.${id}`;
/** A token shows its base actor's record unless it holds one of its own under that ID. */
const inherited = (actor, id) => !!actor.parent?.baseActor && !!trusted.get(actor.parent.baseActor.uuid)?.has(id)
	&& !trusted.get(actor.uuid)?.has(id);

/** Keep a copy of the records an actor holds itself. Called when the world loads and for each new actor or token. */
export function learnRecords(actor) {
	if (!actor?.items || !game.user?.isGM) return;
	const copies = copiesOf(actor), base = actor.parent?.baseActor;
	for (const item of actor.items) {
		if (!journalEntry(item) || copies.has(item.id) || witnessed.has(witnessKey(actor, item.id))) continue;
		// What a token inherits belongs to its base actor.
		if (base?.items.has(item.id) && !actor.parent.delta?.collections.items.manages(item.id)) continue;
		copies.set(item.id, item.toObject());
	}
}

// Only an unlinked token whose own data holds wound records needs its actor built for them.
// The delta document is read, as the migration does: the token's own source can lag behind it.
const ownsRecords = (token) => !token.actorLink && !!(token.delta?._source ?? token._source.delta)?.items?.some(journalEntry);
/** Learn the records of a new token, or of every token of a new scene. */
export function learnTokens(tokens) {
	for (const token of tokens) if (ownsRecords(token)) learnRecords(token.actor);
}

/** Drop the copies of an actor, or of everything under a deleted token or scene. */
export function forgetRecords(uuid) {
	for (const key of Array.from(trusted.keys())) if (key === uuid || key.startsWith(`${uuid}.`)) trusted.delete(key);
}

/** A GM wrote the actor's items by a route that fires no item hook, such as an import: what is there now is the truth. */
function relearn(actor) {
	forgetRecords(actor.uuid);
	learnRecords(actor);
}

/**
 * A token's own copy or deletion of its base actor's record is never legitimate.
 * Discarding it shows the base actor's record again. Core refuses to restore a
 * changed copy through an update, so the copy is deleted first. `isBaseRecord`
 * decides which of the base actor's items count.
 */
async function discardCopies(actor, isBaseRecord) {
	const delta = actor.parent?.delta?.collections.items;
	if (!delta) return 0;
	const ids = Array.from(actor.parent.baseActor?.items ?? []).filter((item) => isBaseRecord(item) && delta.manages(item.id)).map((item) => item.id);
	const copies = ids.filter((id) => !delta.isTombstone(id));
	if (copies.length) await actor.deleteEmbeddedDocuments("Item", copies, repairing);
	if (ids.length) await delta.restoreDocuments(ids);
	return ids.length;
}

/** Make the actor's records match the trusted copies. Returns what was done, for the warning. */
async function reconcile(actor) {
	// A base item counts only if a GM client saw it as a record: a player can plant one under a token's ID.
	let restored = await discardCopies(actor, (item) => inherited(actor, item.id));
	const copies = copiesOf(actor);
	const forged = [], rewrite = [];
	let unknown = false;
	for (const item of actor.items) {
		if (inherited(actor, item.id)) continue;
		const copy = copies.get(item.id);
		if (copy) { if (entryText(item) !== entryText(copy)) rewrite.push(copy); }
		else if (!journalEntry(item)) continue;
		else if (witnessed.has(witnessKey(actor, item.id))) forged.push(item.id);
		else unknown = true;
	}
	const missing = Array.from(copies.values()).filter((copy) => !actor.items.has(copy._id));
	if (forged.length) await actor.deleteEmbeddedDocuments("Item", forged, repairing);
	// Replacing a flag exactly differs between core versions; a new item does not.
	if (rewrite.length) await actor.deleteEmbeddedDocuments("Item", rewrite.map((copy) => copy._id), repairing);
	// The GM's own deletion dropped these copies. They are kept until the record is back.
	for (const copy of rewrite) copies.set(copy._id, copy);
	for (const copy of [...rewrite, ...missing]) {
		const made = await actor.createEmbeddedDocuments("Item", [structuredClone(copy)], { ...repairing, keepId: true });
		copies.set(copy._id, copy);
		if (!made?.length) throw new Error("The record could not be put back.");
		restored++;
	}
	return restored ? "tamperRestored" : forged.length ? "tamperRemoved" : unknown ? "tamperUnknown" : null;
}

// The hooks of one request all run before queued work, so a batch is handled once.
// A commit waits while an actor is listed here: see commitAttempt.
const suspect = new Set();
function inspect(actor, userId) {
	if (actor?.documentName !== "Actor" || !isActiveGM() || suspect.has(actor.uuid)) return;
	const names = () => ({ name: escapeHTML(actor.name), user: escapeHTML(game.users.get(userId)?.name ?? "") });
	suspect.add(actor.uuid);
	return enqueue(actor, () => {
		suspect.delete(actor.uuid);
		return untilDisconnect(() => reconcile(actor));
	}).then((result) => {
		if (result) ui.notifications.warn(game.i18n.format(`MAELSTROM.wounds.journal.${result}`, names()), { permanent: true });
	}, (error) => {
		console.error("Maelstrom | Could not undo a wound record changed outside the wound controls", error);
		ui.notifications.warn(game.i18n.format("MAELSTROM.wounds.journal.tamperKept", names()), { permanent: true });
	});
}

// Core reports a replaced or deleted field under an operator key.
const writesKey = (changes, name) => Object.keys(changes ?? {}).some((key) => key.replace(/^(?:==|-=)/, "") === name);
const byGM = (userId) => !!game.users.get(userId)?.isGM;
const onActor = (item) => item.parent?.documentName === "Actor";
const flagsTouched = (changes) => Object.keys(changes ?? {}).some((key) => /flags/.test(key)) && /maelstrom/.test(JSON.stringify(changes));

/** A GM's record becomes the trusted copy. A player's is checked: only the coordinator creates records. */
export function recordCreated(item, _options, userId) {
	if (!onActor(item)) return;
	const copies = copiesOf(item.parent);
	if (!byGM(userId)) {
		// Whatever this item becomes, it did not start as a record the coordinator wrote.
		if (!copies.has(item.id)) witnessed.add(witnessKey(item.parent, item.id));
		if (journalEntry(item) || copies.has(item.id)) return inspect(item.parent, userId);
	} else if (game.user.isGM && journalEntry(item)) {
		// A record written over a different one, in a race with a deletion, does not replace the copy.
		if (copies.has(item.id) && entryText(copies.get(item.id)) !== entryText(item)) return inspect(item.parent, userId);
		witnessed.delete(witnessKey(item.parent, item.id));
		copies.set(item.id, item.toObject());
	}
}

/** Records are immutable, so any change to one by a player is undone, and so is an item turned into one. */
export function recordUpdated(item, changes, _options, userId) {
	if (!onActor(item) || byGM(userId)) return;
	// Whatever it held before, the record's content is now the player's.
	const known = copiesOf(item.parent).has(item.id);
	if (!known && /woundJournal/.test(JSON.stringify(changes ?? {}))) witnessed.add(witnessKey(item.parent, item.id));
	if (known || inherited(item.parent, item.id) || journalEntry(item) || flagsTouched(changes)) return inspect(item.parent, userId);
}

/** A GM deletes records only in a repair. A player's deletion is undone when there is a copy to restore. */
export function recordDeleted(item, _options, userId) {
	if (!onActor(item)) return;
	const copies = copiesOf(item.parent);
	witnessed.delete(witnessKey(item.parent, item.id));
	if (byGM(userId)) return void copies.delete(item.id);
	if (copies.has(item.id) || inherited(item.parent, item.id)) return inspect(item.parent, userId);
}

/** Items written through an update of their actor fire no item hook. v13 reports a replaced collection as `==items`. */
export function actorItemsUpdated(actor, changes, _options, userId) {
	if (!writesKey(changes, "items")) return;
	if (byGM(userId)) relearn(actor);
	else return inspect(actor, userId);
}

/** An unlinked token's records can be written through the token, and its actor changes with its link. */
export function tokenUpdated(token, changes, _options, userId) {
	const relinked = ["actorLink", "actorId"].some((key) => key in (changes ?? {}));
	const written = writesKey(changes, "delta");
	if (!relinked && !written) return;
	// The copies held for the token no longer describe it. A GM's write is the new truth.
	if (relinked || byGM(userId)) forgetRecords(token.uuid);
	if (byGM(userId)) learnTokens([token]);
	else if (written && !token.actorLink) return inspect(token.actor, userId);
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
