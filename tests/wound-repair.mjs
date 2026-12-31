import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { i18n } from "./helpers/i18n.mjs";
import { nextWoundRevision, readWoundJournal, legacyTokenWoundOverrides, projectWoundJournal, revisionId } from "../module/wound-journal.mjs";

const gm = { id: "gm", isGM: true, active: true }, player = { id: "player", active: true };
const users = new Map([["gm", gm], ["player", player]]);
users.activeGM = gm;
const saved = new Map(), warnings = [];
globalThis.sessionStorage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
globalThis.ui = { notifications: { warn: (text) => warnings.push(text) } };
globalThis.Hooks = { on() {}, callAll() {} };
class CoreItem {
	constructor(data) { Object.assign(this, data); this.id = data._id; }
	toObject() { const { parent, id, ...data } = this; return structuredClone(data); }
	getFlag(scope, key) { return this.flags?.[scope]?.[key]; }
	async _preCreate() {}
	async _preUpdate() {}
	async _preDelete() {}
}
globalThis.Item = CoreItem;
globalThis.Actor = class {
	async modifyTokenAttribute() { return "core"; }
	async _preUpdate() {}
};
globalThis.foundry = { data: { fields: {} }, abstract: { TypeDataModel: class {} },
	applications: { api: {} }, helpers: { SocketInterface: class { static dispatch() {} } },
	utils: { escapeHTML: String, mergeObject: (a, b) => ({ ...a, ...b }), hasProperty: (object, path) => path.split(".").reduce((o, k) => o?.[k], object) !== undefined } };
const socket = new EventEmitter();
const emit = socket.emit.bind(socket);
socket.connected = true;
socket.emit = (channel, message) => queueMicrotask(() => emit(channel, structuredClone(message), "gm"));
const actors = new Map();
globalThis.fromUuid = async (uuid) => actors.get(uuid);
globalThis.game = { i18n, socket, users, user: gm, world: { id: "repair" } };
globalThis.CONFIG = {
	Item: { documentClass: { database: { get: async (_c, { parent }) => Array.from(parent.items) } } },
	Actor: { documentClass: { database: { get: async (_c, { query }) => {
		const actor = actors.get(`Actor.${query._id}`);
		return [{ _id: actor.id, type: "character", system: structuredClone(actor.system._source) }];
	} } }, dataModels: { character: class { constructor(data) { this._source = data; } } } }
};
const { MaelstromItem } = await import("../module/documents/item.mjs");
const { MaelstromActor } = await import("../module/documents/actor.mjs");
const service = await import("../module/wound-service.mjs");
const baseline = { wounds: Array(11).fill(0), bloodloss: 0 };

function makeActor(uuid, { base, documentName = "Actor" } = {}) {
	const own = new Map(), log = [], dropped = new Set();
	const actor = { uuid, id: uuid.split(".").at(-1), type: "character", documentName, name: "Hero", log, flags: {},
		testUserPermission: () => true, getFlag: (_s, key) => actor.flags[key],
		system: { _source: { wounds: structuredClone(baseline) },
			get woundJournalError() {
				try { readWoundJournal(actor.items, uuid, this._source.wounds, legacyTokenWoundOverrides(actor)); return null; }
				catch { return "invalidJournal"; }
			} },
		get items() {
			const all = new Map([...(base ? Array.from(base.items, (i) => [i.id, i]).filter(([id]) => !dropped.has(id)) : []), ...own]);
			return { [Symbol.iterator]: () => all.values(), has: (id) => all.has(id), get: (id) => all.get(id), some: (fn) => [...all.values()].some(fn) };
		},
		add: (record) => { const item = new MaelstromItem(record); item.parent = actor; own.set(item.id, item); return item; },
		async createEmbeddedDocuments(_type, [record], options) {
			const item = new MaelstromItem(record);
			if (await item._preCreate(record, { ...options }, gm) === false) return [];
			assert.ok(!own.has(item.id));
			const made = actor.add(record);
			service.recordCreated(made, options, game.user.id);
			return [made];
		},
		async deleteEmbeddedDocuments(_type, ids, options) {
			for (const id of ids) {
				const item = own.get(id);
				await item._preDelete({ ...options }, game.user);
				assert.ok(own.delete(id), "a repair must not delete inherited items");
				// Deleting a token's copy of a base record leaves a tombstone.
				if (base?.items.has(id)) dropped.add(id);
				service.recordDeleted(item, options, game.user.id);
			}
			log.push("delete");
		},
		async update(data, options) {
			assert.equal(options.maelstromRepair, true);
			const next = { wounds: data["system.wounds.wounds"], bloodloss: data["system.wounds.bloodloss"] };
			// Core drops values equal to the merged source unless diff is false.
			const kept = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
				options.diff === false || JSON.stringify(value) !== JSON.stringify(actor.system._source.wounds[key])));
			Object.assign(actor.system._source.wounds, next);
			actor.flags.woundEpoch = data["flags.maelstrom.woundEpoch"];
			if (actor.parent) actor.parent.delta._source = { system: { wounds: kept }, flags: { maelstrom: { ...actor.flags } } };
			log.push("update");
		} };
	// Core keeps a tombstone in the token's delta for a base actor's item deleted through the token.
	if (base) actor.parent = { baseActor: base, delta: { _source: {}, collections: { items: {
		manages: (id) => dropped.has(id) || own.has(id),
		isTombstone: (id) => dropped.has(id) && !own.has(id),
		// Core restores a changed copy through an update, which the item refuses as immutable.
		restoreDocuments: async (ids) => { for (const id of ids) { assert.ok(!own.has(id), "immutable"); dropped.delete(id); } }
	} } } };
	actor.drop = (id) => dropped.add(id);
	actor.own = own;
	actors.set(uuid, actor);
	return actor;
}
const set = (value, expectedValue) => ({ type: "setWound", slot: 0, expectedValue, value });
function record(actor, value) {
	const head = readWoundJournal(actor.items, actor.uuid, actor.system._source.wounds, legacyTokenWoundOverrides(actor));
	return nextWoundRevision(head, { id: `fixture-request-${head.revision}-${value}`, senderId: "gm", operation: set(value, head.state.wounds[0]) });
}
const state = (actor) => readWoundJournal(actor.items, actor.uuid, actor.system._source.wounds, legacyTokenWoundOverrides(actor)).state;

// A request left over from before the repair, and one for a compendium actor.
const old = { protocol: "wound-journal-v1", id: "lost-acknowledgement", operation: { type: "applyBleeding" }, epoch: null };
const stale = makeActor("Actor.stale");
saved.set("maelstrom.wounds.repair.gm", JSON.stringify([
	["Actor.stale", { ...old, actorUuid: "Actor.stale", blockedError: "invalidJournal" }],
	["Compendium.w.p.Actor.x", { ...old, actorUuid: "Compendium.w.p.Actor.x" }]
]));
service.registerWoundService();

test("repair keeps the last readable wounds, can be rerun after an interruption, and retires old requests", async () => {
	const records = [2, 5, 7].map((value) => { const r = record(stale, value); stale.add(r); return r; });
	records[2].flags.maelstrom.woundJournal.state.wounds[0] = 99;
	assert.equal(service.woundStatus(stale), "invalidJournal");
	assert.equal(service.woundRepairPlan(stale).state.wounds[0], 5);
	const remove = stale.deleteEmbeddedDocuments;
	stale.deleteEmbeddedDocuments = async () => { throw new Error("connection lost"); };
	await assert.rejects(service.repairWoundJournal(stale), /connection lost/);
	assert.equal(service.woundStatus(stale), "invalidJournal", "an interrupted repair is visible, not silently wrong");
	stale.deleteEmbeddedDocuments = remove;
	assert.equal(await service.repairWoundJournal(stale), true);
	assert.deepEqual(stale.log, ["update", "update", "delete"]);
	assert.equal(state(stale).wounds[0], 5);
	stale.system._source.wounds.bloodloss = 3;
	await assert.rejects(service.retryWoundOperation(stale), { code: "historyReset" });
	assert.equal(state(stale).wounds[10], 0, "the pre-repair bleed must not be charged again");
	assert.equal(service.pendingWoundOperation(stale), undefined);
	await service.submitWoundOperation(stale, set(6, 5));
	assert.equal(state(stale).wounds[0], 6, "new requests work under the new epoch");
	assert.equal(await service.repairWoundJournal(stale), false, "a readable history is never repaired");
});

test("token repair leaves the base stream alone and refuses while the base is broken", async () => {
	const base = makeActor("Actor.b");
	base.add(record(base, 3));
	const token = makeActor("Scene.s.Token.t.Actor.b", { base });
	for (const value of [4, 8]) token.add(record(token, value));
	const broken = [...token.items].at(-1);
	broken.flags.maelstrom.woundJournal.state.wounds[0] = 50;
	assert.equal(await service.repairWoundJournal(token), true);
	assert.equal(state(token).wounds[0], 4);
	base.add(record(base, 9));
	assert.equal(state(token).wounds[0], 4, "later base revisions do not break or change the token");
	token.add(record(token, 5)); token.add(record(token, 6)).flags.maelstrom.woundJournal.error = "conflict";
	[...base.items].at(-1).flags.maelstrom.woundJournal.state.wounds[0] = 50;
	await assert.rejects(service.repairWoundJournal(token), { code: "repairBase" });
});

test("a repaired token does not take the base actor's wounds or conditions", async () => {
	const base = makeActor("Actor.dying");
	const before = state(base);
	base.add(nextWoundRevision(readWoundJournal([], base.uuid, baseline), { id: "base-is-nearly-dead", senderId: "gm",
		operation: { type: "encounter", event: "edit:x", label: "x", revision: 0, before,
			after: { wounds: [7, ...Array(10).fill(0)], bloodloss: 2, encounter: { stun: 3, dead: true } } } }));
	const token = makeActor("Scene.s.Token.d.Actor.dying", { base });
	token.add(record(token, 0)); token.add(record(token, 4)).flags.maelstrom.woundJournal.state.wounds[0] = 50;
	// Its last readable numbers are cleared, matching the base's old numeric fields.
	const own = [...token.items].at(-2);
	assert.equal(own.flags.maelstrom.woundJournal.state.wounds[0], 0);
	assert.equal(await service.repairWoundJournal(token), true);
	assert.deepEqual(state(token).wounds, baseline.wounds);
	const stripped = makeActor("Scene.s.Token.e.Actor.dying", { base });
	stripped.add(record(stripped, 0)); stripped.add(record(stripped, 4)).flags.maelstrom.woundJournal.state.wounds[0] = 50;
	const update = stripped.update;
	stripped.update = (data, options) => update(data, { ...options, diff: true });
	const count = [...stripped.items].length;
	await assert.rejects(service.repairWoundJournal(stripped), { code: "repairNotStored" });
	assert.equal([...stripped.items].length, count, "nothing is deleted until the token holds its own numbers");
	const vetoed = makeActor("Actor.vetoed");
	vetoed.add(record(vetoed, 7)); vetoed.add(record(vetoed, 8)).flags.maelstrom.woundJournal.state.wounds[0] = 50;
	vetoed.update = async () => {};
	await assert.rejects(service.repairWoundJournal(vetoed), { code: "repairNotStored" });
	assert.equal([...vetoed.items].length, 2);
	vetoed.update = async (data) => { vetoed.flags.woundEpoch = data["flags.maelstrom.woundEpoch"]; };
	await assert.rejects(service.repairWoundJournal(vetoed), { code: "repairNotStored" }, "the flag alone is not enough");
	assert.equal([...vetoed.items].length, 2);
});

test("a reply lost with the connection does not block the character", async () => {
	for (const lost of ["update", "deleteEmbeddedDocuments"]) {
		const actor = makeActor(`Actor.lost${lost}`);
		actor.add(record(actor, 3)); actor.add(record(actor, 4)).flags.maelstrom.woundJournal.state.wounds[0] = 50;
		const original = actor[lost];
		let dispatched;
		const sent = new Promise((resolve) => { dispatched = resolve; });
		actor[lost] = async (...args) => { await original(...args); dispatched(); return new Promise(() => {}); };
		const first = service.repairWoundJournal(actor);
		await sent;
		emit("disconnect");
		await assert.rejects(first, { code: "connectionLost" });
		actor[lost] = original;
		await service.repairWoundJournal(actor);
		assert.equal(state(actor).wounds[0], 3);
		await service.submitWoundOperation(actor, set(5, 3));
		assert.equal(state(actor).wounds[0], 5);
	}
});

test("repairing a base actor does not retire its tokens' requests", async () => {
	const base = makeActor("Actor.shared");
	base.add(record(base, 3));
	const token = makeActor("Scene.s.Token.w.Actor.shared", { base });
	token.add(record(token, 4));
	token.getFlag = (scope, key) => base.getFlag(scope, key);
	const bad = base.add(record(base, 6));
	bad.flags.maelstrom.woundJournal.state.wounds[0] = 50;
	await assert.rejects(service.submitWoundOperation(token, set(5, 4)));
	assert.equal(await service.repairWoundJournal(base), true);
	await service.retryWoundOperation(token);
	assert.equal(state(token).wounds[0], 5);
});

test("journal records are created only by the coordinator and removed when a player adds one", async () => {
	const actor = makeActor("Actor.guard");
	await service.submitWoundOperation(actor, set(2, 0));
	const forged = record(actor, 40), item = new MaelstromItem(forged);
	assert.equal(await item._preCreate(forged, {}, player), false);
	await assert.rejects(new MaelstromItem({ _id: "x" })._preUpdate({ flags: { maelstrom: { woundJournal: {} } } }, {}, player), /immutable/);
	await assert.rejects(item._preUpdate({ name: "x" }, { restoreDelta: true }, gm), /immutable/, "core strips that option, so it must not be relied on");
	await assert.rejects(item._preDelete({}, gm), /cannot be deleted/);
	await assert.rejects(item._preDelete({ maelstromRepair: true }, player), /cannot be deleted/);
	warnings.length = 0;
	await service.recordCreated(actor.add(forged), {}, "player");
	assert.equal(state(actor).wounds[0], 2);
	assert.match(warnings.pop(), /has been removed/);
	// Two forged revisions in one request: both hooks run before either removal, and one pass handles both.
	const planted = [actor.add(record(actor, 41)), actor.add(record(actor, 42))];
	await Promise.all(planted.map((made) => service.recordCreated(made, {}, "player")));
	assert.equal(state(actor).wounds[0], 2);
	assert.equal(Array.from(actor.items).length, 1);
	assert.equal(warnings.length, 1);
	warnings.length = 0;
	// The real revision with the same ID is then protected like any other.
	await service.submitWoundOperation(actor, set(9, 2));
	const real = Array.from(actor.items).at(-1);
	assert.equal(real.id, planted[0].id);
	actor.own.delete(real.id);
	await service.recordDeleted(real, {}, "player");
	assert.equal(state(actor).wounds[0], 9, "an ID a player once planted is not left unprotected");
	assert.match(warnings.pop(), /put back as it was/);
});

test("records a player changes, deletes or forges, by any route, are put back from the GM's own copy", async () => {
	const actor = makeActor("Actor.tamper");
	await service.submitWoundOperation(actor, set(2, 0));
	await service.submitWoundOperation(actor, set(9, 2));
	const newest = () => Array.from(actor.items).at(-1);
	const original = structuredClone(newest().flags.maelstrom.woundJournal);
	const forge = (item, value) => { const entry = item.flags.maelstrom.woundJournal; entry.request.operation.value = value; entry.state.wounds[0] = value; };
	const intact = (text) => {
		assert.equal(state(actor).wounds[0], 9, text);
		assert.deepEqual(newest().flags.maelstrom.woundJournal, original, text);
		assert.equal(Array.from(actor.items).length, 2, text);
	};
	warnings.length = 0;

	// A change that leaves the record's content alone must not cost the newest record.
	newest().name = "x";
	await service.recordUpdated(newest(), { name: "x" }, {}, "player");
	intact("a renamed record");
	assert.equal(warnings.length, 0);

	// The newest record deleted: the GM's last change must not vanish.
	const gone = newest();
	actor.own.delete(gone.id);
	assert.equal(state(actor).wounds[0], 2);
	await service.recordDeleted(gone, {}, "player");
	intact("a deleted record");
	assert.match(warnings.pop(), /put back as it was/);

	// A record rewritten consistently, so that the history still reads as valid.
	forge(newest(), 0);
	assert.equal(state(actor).wounds[0], 0);
	await service.recordUpdated(newest(), {}, {}, "player");
	intact("a rewritten record");
	assert.match(warnings.pop(), /put back as it was/);

	// Rewritten twice before the first undo runs: the second forgery is not taken for the original.
	forge(newest(), 0);
	const one = service.recordUpdated(newest(), {}, {}, "player");
	forge(newest(), 1);
	await Promise.all([one, service.recordUpdated(newest(), {}, {}, "player")]);
	intact("two rewrites");

	// Rewritten and then deleted before the undo runs: the forged version is not what comes back.
	forge(newest(), 0);
	const changed = service.recordUpdated(newest(), {}, {}, "player");
	const forgedItem = newest();
	actor.own.delete(forgedItem.id);
	await Promise.all([changed, service.recordDeleted(forgedItem, {}, "player")]);
	intact("a rewrite then a deletion");

	// Deleted and a forgery planted under the same ID at once.
	const victim = newest();
	actor.own.delete(victim.id);
	const deleted = service.recordDeleted(victim, {}, "player");
	const fake = actor.add(victim.toObject());
	forge(fake, 0);
	await Promise.all([deleted, service.recordCreated(fake, {}, "player")]);
	intact("a forgery under a deleted record's ID");

	// Written through an update of the actor, which fires no item hook.
	forge(newest(), 0);
	await service.actorItemsUpdated(actor, { items: [{ _id: newest().id }] }, {}, "player");
	intact("an update of the actor");
	warnings.length = 0;

	// An ordinary item given the next revision's ID, then turned into a record by an update.
	const forged = record(actor, 50);
	const plain = actor.add({ _id: forged._id, type: "equipment", name: "Rope" });
	await service.recordCreated(plain, {}, "player");
	assert.equal(warnings.length, 0, "an ordinary item is the player's own business");
	plain.flags = forged.flags;
	assert.equal(state(actor).wounds[0], 50);
	await service.recordUpdated(plain, { flags: forged.flags }, {}, "player");
	intact("an item turned into a record");
	assert.match(warnings.pop(), /has been removed/);
	// Its author deleting it afterwards must not bring it back.
	await service.recordDeleted(plain, {}, "player");
	intact("a forged record deleted by its author");
	assert.equal(warnings.length, 0);

	// Anything a GM does is left alone, and an actor's other updates are not inspected.
	await service.actorItemsUpdated(actor, { name: "x" }, {}, "player");
	await service.recordUpdated(newest(), {}, {}, "gm");
	assert.equal(warnings.length, 0);
	// A change submitted just before a deletion must not take the deleted record's place.
	const raced = makeActor("Actor.raced");
	await service.submitWoundOperation(raced, set(2, 0));
	await service.submitWoundOperation(raced, set(9, 2));
	const taken = Array.from(raced.items).at(-1), kept = structuredClone(taken.flags.maelstrom.woundJournal);
	raced.own.delete(taken.id);
	const undone = service.recordDeleted(taken, {}, "player");
	await Promise.all([undone, service.submitWoundOperation(raced, set(1, 2)).catch(() => {})]);
	assert.deepEqual(Array.from(raced.items)[1].flags.maelstrom.woundJournal, kept);
	assert.equal(state(raced).wounds[0], 9, "the late change meets the restored record and is refused as out of date");
	warnings.length = 0;
	// Records that were there when the GM's client loaded are protected the same way.
	const old = makeActor("Actor.loaded");
	old.add(record(old, 3)); old.add(record(old, 4));
	service.learnRecords(old);
	const last = Array.from(old.items).at(-1);
	old.own.delete(last.id);
	await service.recordDeleted(last, {}, "player");
	assert.equal(state(old).wounds[0], 4);
});

test("the GM's client never deletes a record it has no copy of, and its copies follow a GM's own writes", async () => {
	// Records that reached the world by a route this client did not see.
	const actor = makeActor("Actor.unseen");
	actor.add(record(actor, 3)); actor.add(record(actor, 9));
	const [, newest] = Array.from(actor.items);
	warnings.length = 0;
	newest.name = "x";
	await service.recordUpdated(newest, { name: "x" }, {}, "player");
	await service.actorItemsUpdated(actor, { "==items": [] }, {}, "player");
	assert.equal(Array.from(actor.items).length, 2);
	assert.equal(state(actor).wounds[0], 9);
	assert.match(warnings.pop(), /no earlier copy to compare/);

	// A player plants an item on the base actor under the ID of a token's own newest record.
	const base = makeActor("Actor.planted");
	base.add(record(base, 2));
	service.learnRecords(base);
	const token = makeActor("Scene.s.Token.p.Actor.planted", { base });
	token.add(record(token, 5)); token.add(record(token, 9));
	service.learnRecords(token);
	const own = Array.from(token.items).at(-1);
	const fake = base.add({ ...own.toObject() });
	const removed = service.recordCreated(fake, {}, "player");
	own.name = "x";
	await Promise.all([removed, service.recordUpdated(own, { name: "x" }, {}, "player")]);
	assert.equal(state(token).wounds[0], 9, "the token's own record is not taken for a copy of the forged one");
	assert.equal(base.own.has(fake.id), false, "the forged item was seen being created, so it is removed");

	// A GM imports new data over the actor: the old copies must not come back.
	const imported = makeActor("Actor.imported");
	await service.submitWoundOperation(imported, set(9, 0));
	const old = Array.from(imported.items)[0];
	imported.own.clear();
	imported.add(record(imported, 2));
	service.actorItemsUpdated(imported, { items: [] }, {}, "gm");
	const kept = Array.from(imported.items)[0];
	kept.name = "x";
	await service.recordUpdated(kept, { name: "x" }, {}, "player");
	assert.equal(state(imported).wounds[0], 2);
	assert.equal(imported.own.has(old.id) && imported.own.size, 1);
	// A deleted actor's copies are dropped, so one imported again under the same ID starts clean.
	service.forgetRecords(imported.uuid);
	imported.own.clear();
	const again = imported.add(record(imported, 4));
	service.learnRecords(imported);
	await service.recordUpdated(again, { name: "y" }, {}, "player");
	assert.equal(state(imported).wounds[0], 4);
	// A token that is linked or pointed at another actor is no longer described by its copies.
	const linkToken = { uuid: "Scene.s.Token.p", actorLink: true, actor: token, _source: {} };
	service.tokenUpdated(linkToken, { actorLink: true }, {}, "player");
	own.name = "z";
	await service.recordUpdated(own, { name: "z" }, {}, "player");
	assert.equal(state(token).wounds[0], 9);
});

test("a record touched while a change is being read is put back before the change is written", async () => {
	const actor = makeActor("Actor.inflight");
	await service.submitWoundOperation(actor, set(2, 0));
	await service.submitWoundOperation(actor, set(9, 2));
	const taken = Array.from(actor.items).at(-1), kept = structuredClone(taken.flags.maelstrom.woundJournal);
	// The deletion arrives while the commit's read of the items is on its way back.
	const { get } = CONFIG.Item.documentClass.database;
	let undone;
	CONFIG.Item.documentClass.database.get = async (...args) => {
		CONFIG.Item.documentClass.database.get = get;
		actor.own.delete(taken.id);
		undone = service.recordDeleted(taken, {}, "player");
		return get(...args);
	};
	await service.submitWoundOperation(actor, set(1, 2)).catch(() => {});
	await undone;
	assert.deepEqual(Array.from(actor.items)[1].flags.maelstrom.woundJournal, kept);
	assert.equal(state(actor).wounds[0], 9);
});

test("an item that is not a record cannot occupy the next revision and refuse every change", async () => {
	const actor = makeActor("Actor.squat");
	await service.submitWoundOperation(actor, set(2, 0));
	const removed = [];
	const remove = actor.deleteEmbeddedDocuments;
	actor.deleteEmbeddedDocuments = async (type, ids, options) => { removed.push(...ids); actor.own.delete(ids[0]); };
	const create = actor.createEmbeddedDocuments;
	actor.createEmbeddedDocuments = async (type, [data], options) => {
		if (actor.own.has(data._id)) throw new Error("The _id already exists within the parent collection");
		return create(type, [data], options);
	};
	const squatter = actor.add({ _id: revisionId(actor.uuid, 2), type: "equipment", name: "Rope" });
	await service.submitWoundOperation(actor, set(4, 2));
	assert.deepEqual(removed, [squatter.id]);
	assert.equal(state(actor).wounds[0], 4);
	actor.deleteEmbeddedDocuments = remove;
});

test("a token's deleted or changed copy of a base record is restored, by the hook or by repair", async () => {
	const base = makeActor("Actor.tb");
	for (const value of [2, 3, 4]) base.add(record(base, value));
	service.learnRecords(base);
	const token = makeActor("Scene.s.Token.tomb.Actor.tb", { base });
	const [, middle] = Array.from(base.items);
	assert.equal(state(token).wounds[0], 4);
	// With no GM connected nothing undid the deletion: the token sees a gap in the base history.
	token.drop(middle.id);
	assert.equal(service.woundStatus(token), "invalidJournal");
	assert.equal(await service.repairWoundJournal(token), true);
	assert.equal(service.woundStatus(token), "ready");
	assert.equal(state(token).wounds[0], 4);
	assert.deepEqual(token.log, [], "nothing is stored or deleted when restoring is enough");
	// With a GM connected the deletion is undone as it happens.
	token.drop(middle.id);
	warnings.length = 0;
	await service.recordDeleted(Object.assign(new MaelstromItem(middle.toObject()), { parent: token }), {}, "player");
	assert.equal(state(token).wounds[0], 4);
	assert.match(warnings.pop(), /put back as it was/);
	// A changed copy cannot be restored by core's update: it is deleted first, by the hook and by repair.
	for (const undo of [(copy) => service.recordUpdated(copy, {}, {}, "player"), () => service.repairWoundJournal(token)]) {
		const copy = token.add(middle.toObject());
		copy.flags.maelstrom.woundJournal.state.wounds[0] = 50;
		assert.equal(service.woundStatus(token), "invalidJournal");
		await undo(copy);
		assert.equal(service.woundStatus(token), "ready");
		assert.equal(state(token).wounds[0], 4);
		assert.equal(token.own.size, 0);
	}
});

test("compendium actors are refused before a request is saved, and saved ones are dropped", async () => {
	const actor = makeActor("Compendium.w.p.Actor.x");
	assert.equal(service.woundStatus(actor), "unsupportedActor");
	assert.equal(service.pendingWoundOperation(actor), undefined);
	const before = saved.get("maelstrom.wounds.repair.gm");
	await assert.rejects(service.submitWoundOperation(actor, { type: "healAll" }), { code: "unsupportedActor" });
	assert.equal(saved.get("maelstrom.wounds.repair.gm"), before);
	assert.match(service.woundErrorText({ code: "unsupportedActor" }), /Import the character/);
});

test("retrying a blocked request also clears the block in browser storage", async () => {
	const actor = makeActor("Actor.blocked");
	const bad = actor.add(record(actor, 3));
	bad.flags.maelstrom.woundJournal.state.wounds[0] = 9;
	const stored = () => JSON.parse(saved.get("maelstrom.wounds.repair.gm")).find(([uuid]) => uuid === actor.uuid)?.[1];
	await assert.rejects(service.submitWoundOperation(actor, { type: "healAll" }), { code: "invalidJournal" });
	assert.equal(stored().blockedError, "invalidJournal");
	const retry = service.retryWoundOperation(actor);
	assert.equal(stored().blockedError, undefined);
	await assert.rejects(retry, { code: "invalidJournal" });
});

test("token HUD edits of derived hit points are refused with an explanation", async () => {
	const actor = new MaelstromActor();
	warnings.length = 0;
	assert.equal(await actor.modifyTokenAttribute("hp", -5, true, true), actor);
	assert.match(warnings.pop(), /wound controls/);
	assert.equal(await actor.modifyTokenAttribute("age", 5, false, false), "core");
});
