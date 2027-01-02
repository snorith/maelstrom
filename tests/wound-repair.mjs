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
	// Two forged revisions in one request: both hooks run before either removal.
	const planted = [actor.add(record(actor, 41)), actor.add(record(actor, 42))];
	await Promise.all(planted.map((made) => service.recordCreated(made, {}, "player")));
	assert.equal(state(actor).wounds[0], 2);
	assert.equal(Array.from(actor.items).length, 1);
	warnings.length = 0;
	// The real revision with the same ID is then protected like any other.
	await service.submitWoundOperation(actor, set(9, 2));
	const real = Array.from(actor.items).at(-1);
	assert.equal(real.id, planted[0].id);
	actor.own.delete(real.id);
	await service.recordDeleted(real, {}, "player");
	assert.equal(state(actor).wounds[0], 9, "an ID a player once planted is not left unprotected");
	assert.match(warnings.pop(), /put back as it was/);
	// An ordinary item given the next revision's ID, then turned into a record by an update.
	const next = record(actor, 50);
	const plain = actor.add({ _id: next._id, type: "equipment", name: "Rope" });
	await service.recordCreated(plain, {}, "player");
	assert.equal(warnings.length, 0, "an ordinary item is the player's own business");
	plain.flags = next.flags;
	assert.equal(state(actor).wounds[0], 50);
	await service.recordUpdated(plain, { flags: next.flags }, {}, "player");
	assert.equal(state(actor).wounds[0], 9);
	assert.match(warnings.pop(), /has been removed/);
	// Its author deleting it afterwards must not bring it back.
	await service.recordDeleted(plain, {}, "player");
	assert.equal(state(actor).wounds[0], 9);
	assert.equal(warnings.length, 0);
	await service.recordCreated(actor.add(record(actor, 60)), {}, "gm");
	assert.equal(warnings.length, 0, "a GM's own record is left alone");
});

test("a deleted record is put back at once, and what cannot be undone safely is only reported", async () => {
	const actor = makeActor("Actor.tamper");
	await service.submitWoundOperation(actor, set(2, 0));
	await service.submitWoundOperation(actor, set(9, 2));
	const newest = () => Array.from(actor.items).at(-1);
	const original = structuredClone(newest().flags.maelstrom.woundJournal);
	warnings.length = 0;

	// The newest record deleted: the GM's last change must not vanish.
	const gone = newest();
	actor.own.delete(gone.id);
	assert.equal(state(actor).wounds[0], 2);
	await service.recordDeleted(gone, {}, "player");
	assert.deepEqual(newest().flags.maelstrom.woundJournal, original);
	assert.equal(state(actor).wounds[0], 9);
	assert.match(warnings.pop(), /put back as it was/);

	// A change submitted just as a record is deleted must not take the deleted record's place.
	const taken = newest();
	const { get } = CONFIG.Item.documentClass.database;
	let undone;
	CONFIG.Item.documentClass.database.get = async (...args) => {
		CONFIG.Item.documentClass.database.get = get;
		// The deletion arrives while the commit's read of the items is on its way back.
		actor.own.delete(taken.id);
		undone = service.recordDeleted(taken, {}, "player");
		return get(...args);
	};
	await service.submitWoundOperation(actor, set(1, 2)).catch(() => {});
	await undone;
	assert.deepEqual(Array.from(actor.items)[1].flags.maelstrom.woundJournal, original);
	assert.equal(state(actor).wounds[0], 9, "the late change meets the restored record and is refused as out of date");
	warnings.length = 0;

	// Deleted and a forgery planted under the same ID at once: the forgery goes and the record returns.
	const victim = newest();
	actor.own.delete(victim.id);
	const restored = service.recordDeleted(victim, {}, "player");
	const fake = actor.add(victim.toObject());
	fake.flags.maelstrom.woundJournal.state.wounds[0] = 0;
	await Promise.all([restored, service.recordCreated(fake, {}, "player")]);
	assert.deepEqual(newest().flags.maelstrom.woundJournal, original);
	assert.equal(state(actor).wounds[0], 9);
	// A forgery created and deleted while the GM's own record for that ID is on its way: the queued removal must not take the GM's.
	const next = record(actor, 7);
	const early = actor.add(structuredClone(next));
	const removal = service.recordCreated(early, {}, "player");
	actor.own.delete(early.id);
	service.recordDeleted(early, {}, "player");
	const valid = actor.add(next);
	service.recordCreated(valid, {}, "gm");
	await removal;
	assert.equal(actor.own.get(valid.id), valid, "a valid record under a once-forged ID is kept");
	actor.own.delete(valid.id);
	warnings.length = 0;

	// A rewritten record cannot be put back: nothing is deleted or guessed, and the GM is told.
	const count = Array.from(actor.items).length;
	const rewritten = Array.from(actor.items)[1];
	rewritten.flags.maelstrom.woundJournal.state.wounds[0] = 0;
	await service.recordUpdated(rewritten, { flags: { maelstrom: { woundJournal: {} } } }, {}, "player");
	await service.actorItemsUpdated(actor, { "==items": [] }, {}, "player");
	assert.equal(Array.from(actor.items).length, count);
	assert.equal(warnings.length, 2);
	assert.match(warnings.pop(), /cannot be put back automatically/);
	warnings.length = 0;

	// A record emptied by replacing all its flags leaves no trace of what it held. The GM is still told,
	// and again when the next change clears the emptied item out of the way.
	const hollow = makeActor("Actor.emptied");
	await service.submitWoundOperation(hollow, set(2, 0));
	await service.submitWoundOperation(hollow, set(9, 2));
	const emptied = Array.from(hollow.items).at(-1);
	delete emptied.flags;
	for (const changes of [{ flags: {} }, { "==flags": {} }]) {
		await service.recordUpdated(emptied, changes, {}, "player");
		assert.match(warnings.pop(), /cannot be put back automatically/);
	}
	const other = hollow.add({ _id: "rope", type: "equipment", name: "Rope" });
	await service.recordUpdated(other, { flags: { other: { x: 1 } } }, {}, "player");
	await service.recordUpdated(other, { flags: { other: { label: "maelstrom" } } }, {}, "player");
	assert.equal(warnings.length, 0, "another module's flag on an ordinary item is not reported, whatever text it holds");
	hollow.own.delete(other.id);
	assert.equal(state(hollow).wounds[0], 2);
	await service.submitWoundOperation(hollow, set(4, 2));
	assert.match(warnings.join(), /held the place of Hero's next wound record/);
	warnings.length = 0;

	// A GM's import replaces the items: an ID a player once used there is a real record now.
	const imported = makeActor("Actor.imported");
	const squat = record(imported, 4);
	await service.recordCreated(imported.add({ _id: squat._id, type: "equipment", name: "Rope" }), {}, "player");
	imported.own.clear();
	const real = imported.add(squat);
	service.actorItemsUpdated(imported, { items: [] }, {}, "gm");
	real.name = "x";
	await service.recordUpdated(real, { name: "x" }, {}, "player");
	assert.equal(state(imported).wounds[0], 4, "a valid record is never removed");
	// A player's ordinary Import Data writes the items of a character with no records: nothing is reported.
	const fresh = makeActor("Actor.fresh");
	fresh.add({ _id: "rope", type: "equipment", name: "Rope" });
	warnings.length = 0;
	await service.actorItemsUpdated(fresh, { items: [{ _id: "rope" }] }, {}, "player");
	assert.equal(warnings.length, 0, "an import that touches no record is not tampering");
	// One that brings records with it is.
	fresh.add(record(fresh, 3));
	await service.actorItemsUpdated(fresh, { items: [] }, {}, "player");
	assert.match(warnings.pop(), /cannot be put back automatically/);
	// So is one that wipes the records the actor was seen to hold.
	fresh.own.clear();
	await service.actorItemsUpdated(fresh, { "==items": [] }, {}, "player");
	assert.match(warnings.pop(), /cannot be put back automatically/);

	// A record a player made while this client was not the active GM, and that valid records now follow,
	// is not removed later: that would break every record after it.
	const built = makeActor("Actor.built");
	users.activeGM = null;
	const base1 = built.add(record(built, 5));
	await service.recordCreated(base1, {}, "player");
	users.activeGM = gm;
	await service.submitWoundOperation(built, set(6, 5));
	warnings.length = 0;
	base1.name = "y";
	await service.recordUpdated(base1, { name: "y" }, {}, "player");
	assert.equal(state(built).wounds[0], 6);
	assert.equal(Array.from(built.items).length, 2);
	assert.match(warnings.pop(), /could not be undone|cannot be|check/i);

	// A later forgery on that same history is still removed: only the record that is relied on stays.
	const third = built.add(record(built, 40));
	await service.recordCreated(third, {}, "player");
	assert.equal(state(built).wounds[0], 6);
	assert.equal(Array.from(built.items).length, 2);
	assert.match(warnings.pop(), /has been removed/);
	// A malformed record placed under a made-up ID breaks the history. Later valid records are no reason to keep it.
	const junk = structuredClone(Array.from(built.items)[0].toObject());
	junk._id = "madeupid00000000";
	const planted = built.add(junk);
	assert.equal(service.woundStatus(built), "invalidJournal");
	await service.recordCreated(planted, {}, "player");
	assert.equal(service.woundStatus(built), "ready");
	assert.equal(state(built).wounds[0], 6);
	assert.match(warnings.pop(), /has been removed/);

	// The player deletes the record that was kept because valid records follow it. Without it they
	// cannot be read, so it is put back like any other record.
	warnings.length = 0;
	built.own.delete(base1.id);
	assert.equal(service.woundStatus(built), "invalidJournal");
	await service.recordDeleted(base1, {}, "player");
	assert.equal(service.woundStatus(built), "ready");
	assert.equal(state(built).wounds[0], 6);
	assert.match(warnings.pop(), /put back as it was/);
	// And it is still known as a record a player made: the rule for later forgeries is unchanged.
	const fourth = built.add(record(built, 41));
	await service.recordCreated(fourth, {}, "player");
	assert.equal(Array.from(built.items).length, 2);
	assert.match(warnings.pop(), /has been removed/);

	// Another record is damaged, so the history reads neither with the kept record nor without it.
	// The kept record is put back all the same: what was built on it still needs it.
	const keptNow = built.own.get(base1.id), later = Array.from(built.items).find((item) => item !== keptNow);
	const intact = structuredClone(later.flags.maelstrom.woundJournal);
	later.flags.maelstrom.woundJournal.revision = 7;
	assert.equal(service.woundStatus(built), "invalidJournal");
	warnings.length = 0;
	built.own.delete(base1.id);
	await service.recordDeleted(keptNow, {}, "player");
	assert.ok(built.own.has(base1.id), "a kept record is restored whatever else is damaged");
	assert.match(warnings.pop(), /put back as it was/);
	// Nor does a rename of it remove it while that other record is damaged: it was judged already.
	const renamed = built.own.get(base1.id);
	renamed.name = "z";
	await service.recordUpdated(renamed, { name: "z" }, {}, "player");
	assert.equal(built.own.get(base1.id), renamed, "a kept record is not judged again against unrelated damage");
	assert.match(warnings.pop(), /could not be undone|cannot be|check/i);
	later.flags.maelstrom.woundJournal = intact;
	assert.equal(service.woundStatus(built), "ready");
	// The same for a player-made record no GM was active to judge, which a GM's record follows.
	const lone = makeActor("Actor.lone");
	users.activeGM = null;
	const unjudged = lone.add(record(lone, 5));
	await service.recordCreated(unjudged, {}, "player");
	users.activeGM = gm;
	await service.submitWoundOperation(lone, set(6, 5));
	Array.from(lone.items).at(-1).flags.maelstrom.woundJournal.revision = 7;
	lone.own.delete(unjudged.id);
	await service.recordDeleted(unjudged, {}, "player");
	assert.ok(lone.own.has(unjudged.id), "a record the GM's records follow is restored whatever else is damaged");
	// Alone, with nothing after it, a player's own record stays deleted.
	const single = makeActor("Actor.single");
	users.activeGM = null;
	const own = single.add(record(single, 5));
	await service.recordCreated(own, {}, "player");
	users.activeGM = gm;
	single.own.delete(own.id);
	await service.recordDeleted(own, {}, "player");
	assert.equal(single.own.has(own.id), false);

	// A kept forgery is later removed by the GM's client. Another item a player makes under its ID has
	// not been judged: deleted by its author with nothing after it, it stays deleted.
	const reused = makeActor("Actor.reused");
	users.activeGM = null;
	const first = reused.add(record(reused, 5));
	await service.recordCreated(first, {}, "player");
	users.activeGM = gm;
	await service.submitWoundOperation(reused, set(6, 5));
	const follower2 = Array.from(reused.items).at(-1);
	// Judged now, and kept: a valid record follows it.
	await service.recordUpdated(first, { name: "y" }, {}, "player");
	assert.match(warnings.pop(), /could not be undone|cannot be|check/i);
	// The GM removes both (as its own removal of a forgery would), and the player makes another under the ID.
	reused.own.delete(first.id); reused.own.delete(follower2.id);
	service.recordDeleted(first, {}, "gm"); service.recordDeleted(follower2, {}, "gm");
	users.activeGM = null;
	const second = reused.add(first.toObject());
	await service.recordCreated(second, {}, "player");
	users.activeGM = gm;
	reused.own.delete(second.id);
	await service.recordDeleted(second, {}, "player");
	assert.equal(reused.own.has(second.id), false, "the mark of an earlier item under this ID does not restore it");

	// A stray copy of an old record that no GM was active to judge. Records that are not a player's
	// follow it, but the history reads without it, so it stays deleted when its author deletes it.
	const spare = makeActor("Actor.spare");
	await service.submitWoundOperation(spare, set(2, 0));
	await service.submitWoundOperation(spare, set(9, 2));
	users.activeGM = null;
	const copy = structuredClone(Array.from(spare.items)[0].toObject());
	copy._id = "madeupid00000001";
	const stray = spare.add(copy);
	await service.recordCreated(stray, {}, "player");
	users.activeGM = gm;
	assert.equal(service.woundStatus(spare), "invalidJournal");
	spare.own.delete(stray.id);
	await service.recordDeleted(stray, {}, "player");
	assert.equal(spare.own.has(stray.id), false, "a stray duplicate is not put back into a history that reads without it");
	assert.equal(service.woundStatus(spare), "ready");
	class Operator {}
	// The same numbers and the repair epoch written on the actor itself, as a changed client can: for an
	// unlinked token that is its synthetic actor, which core reports as an actor update and not a token's.
	warnings.length = 0;
	for (const changes of [{ system: { biography: "x" } }, { name: "x" }, { flags: { maelstrom: { other: 1 } } }, { flags: { core: {} } },
		{ system: { wounds: { injuries: "a note" } } }, { "system.wounds.longterm": "x" }, { system: { wounds: {} } }]) service.actorItemsUpdated(spare, changes, {}, "player");
	service.actorItemsUpdated(makeActor("Actor.plain"), { system: { wounds: { wounds: [] } } }, {}, "player");
	service.actorItemsUpdated(spare, { system: { wounds: { wounds: [] } } }, {}, "gm");
	// The epoch is no player's to write on any character, one repaired to its stored numbers included.
	// Not seen by this client before, so the written paths are all it has.
	service.actorItemsUpdated(makeActor("Actor.repaired"), { flags: { maelstrom: { woundEpoch: "x" } } }, {}, "player");
	assert.match(warnings.pop() ?? "", /cannot be put back automatically/);
	assert.equal(warnings.length, 0, "ordinary edits, a character with no history, and a GM are not reported");
	for (const changes of [{ system: { wounds: { wounds: [] } } }, { system: { wounds: { bloodloss: 1 } } },
		{ flags: { maelstrom: { woundEpoch: new Operator() } } }, { "flags.-=maelstrom": null }, { "==system": {} }]) {
		// Whatever the update looked like, the epoch is compared with the one seen before.
		if (!changes.system) spare.flags.woundEpoch = `${spare.flags.woundEpoch ?? ""}x`;
		service.actorItemsUpdated(spare, changes, {}, "player");
		assert.match(warnings.pop() ?? "", /cannot be put back automatically/, JSON.stringify(changes));
	}
	// The epoch together with an ordinary write of items, on a character with no records: one warning.
	const bare = makeActor("Actor.bare");
	service.noteRecords(bare);
	service.actorItemsUpdated(bare, { items: [{ _id: "rope" }], flags: {} }, { recursive: false }, "player");
	assert.equal(warnings.length, 0, "an ordinary import that leaves the epoch as it was is not reported");
	bare.flags.woundEpoch = "x";
	service.actorItemsUpdated(bare, { items: [{ _id: "rope" }], flags: { maelstrom: { woundEpoch: "x" } } }, {}, "player");
	assert.match(warnings.pop() ?? "", /cannot be put back automatically/);
	assert.equal(warnings.length, 0);
	// A whole replacement of the flags shows nothing of the epoch it drops.
	delete bare.flags.woundEpoch;
	service.actorItemsUpdated(bare, { flags: {} }, { recursive: false }, "player");
	assert.match(warnings.pop() ?? "", /cannot be put back automatically/);
	// A GM's own write is the new epoch, and a player's write that leaves it alone is not reported.
	bare.flags.woundEpoch = "y";
	service.actorItemsUpdated(bare, { flags: { maelstrom: { woundEpoch: "y" } } }, {}, "gm");
	service.actorItemsUpdated(bare, { flags: { maelstrom: { woundEpoch: "y" } } }, {}, "player");
	service.actorItemsUpdated(bare, { items: [{ _id: "rope" }], flags: { maelstrom: { woundEpoch: "y" } } }, { recursive: false }, "player");
	assert.equal(warnings.length, 0);

	// An unlinked token's other differences from its actor are written through the token too. Only
	// items and the stored wound numbers are reported.
	warnings.length = 0;
	const onToken = { uuid: "Scene.s.Token.t", actorLink: false, actor: built };
	for (const changes of [{ delta: { system: { biography: "x" } } }, { delta: { name: "x" } }, { x: 1 }, { delta: { itemsX: 1 } },
		{ delta: { system: { woundsOld: 1 } } }, { "delta.system.-=biography": null }, { delta: { flags: { other: { a: 1 } } } },
		{ delta: { system: { wounds: { injuries: "a note" } } } }]) service.tokenUpdated(onToken, changes, {}, "player");
	assert.equal(warnings.length, 0, "an ordinary token edit is not reported as a change to the wound history");
	for (const changes of [{ delta: { items: [] } }, { delta: { system: { wounds: [] } } }, { delta: { "==system": {} } }, { "==delta": {} }, { delta: null },
		{ delta: { flags: { maelstrom: { woundEpoch: "x" } } } }, { delta: { "-=flags": null } }, { "delta.system.wounds.wounds": [] }, { delta: { "flags.maelstrom.woundEpoch": "x" } },
		// An operator inside a dotted key, and Foundry 14's operator objects in place of operator keys.
		{ delta: { "flags.-=maelstrom": null } }, { "delta.-=flags": null }, { "delta.==system": {} }, { "delta.flags.maelstrom.-=woundEpoch": null },
		{ delta: { flags: { maelstrom: { woundEpoch: new Operator() } } } }, { delta: { flags: new Operator() } }, { delta: { items: new Operator() } }, { delta: new Operator() }]) {
		service.tokenUpdated(onToken, changes, {}, "player");
		assert.match(warnings.pop() ?? "", /cannot be put back automatically/, JSON.stringify(changes));
	}

	// Both records deleted in one request. Core removes them all before it reports any, so each alone
	// looks unneeded: the empty history reads. They are judged together and both are put back.
	const pair = makeActor("Actor.pair");
	users.activeGM = null;
	const made = pair.add(record(pair, 5));
	await service.recordCreated(made, {}, "player");
	users.activeGM = gm;
	await service.submitWoundOperation(pair, set(6, 5));
	const follower = Array.from(pair.items).at(-1);
	warnings.length = 0;
	pair.own.delete(made.id); pair.own.delete(follower.id);
	await Promise.all([service.recordDeleted(made, {}, "player"), service.recordDeleted(follower, {}, "player")]);
	assert.equal(service.woundStatus(pair), "ready");
	assert.equal(state(pair).wounds[0], 6);
	assert.equal(Array.from(pair.items).length, 2);
	assert.deepEqual(warnings.map((text) => /put back as it was/.test(text)), [true], "one warning for the one deletion");
	// Two requests, the second arriving while the first is being undone, in either order. The record that
	// was already on its way back is there when the other is judged.
	for (const [label, order] of [["newest", [follower, made]], ["oldest", [made, follower]]]) {
		const create = pair.createEmbeddedDocuments;
		let release;
		const slow = new Promise((resolve) => { release = resolve; });
		pair.createEmbeddedDocuments = async (...args) => { await slow; return create(...args); };
		const [first, second] = order.map((item) => pair.own.get(item.id));
		pair.own.delete(first.id);
		const one = service.recordDeleted(first, {}, "player");
		await new Promise(setImmediate);
		pair.own.delete(second.id);
		const two = service.recordDeleted(second, {}, "player");
		release();
		await Promise.all([one, two]);
		pair.createEmbeddedDocuments = create;
		assert.equal(service.woundStatus(pair), "ready", `deleted ${label} first`);
		assert.equal(Array.from(pair.items).length, 2);
		assert.equal(state(pair).wounds[0], 6);
	}
	// Two users delete one record each at the same moment. Neither record is enough alone: they are still
	// judged together, and each user is named for their own deletion.
	users.set("second", { id: "second", name: "Second", active: true });
	warnings.length = 0;
	const [older, newer] = Array.from(pair.items);
	pair.own.delete(older.id); pair.own.delete(newer.id);
	await Promise.all([service.recordDeleted(older, {}, "player"), service.recordDeleted(newer, {}, "second")]);
	assert.equal(service.woundStatus(pair), "ready");
	assert.equal(Array.from(pair.items).length, 2);
	assert.equal(warnings.length, 2);
	assert.equal(warnings.filter((text) => /Second/.test(text)).length, 1);
	users.delete("second");

	// Anything a GM does is left alone, and an actor's other updates are not reported.
	warnings.length = 0;
	await service.actorItemsUpdated(actor, { name: "x" }, {}, "player");
	await service.recordUpdated(rewritten, {}, {}, "gm");
	await service.recordDeleted(rewritten, {}, "gm");
	assert.equal(warnings.length, 0);
});

test("an item that is not a record cannot occupy the next revision and refuse every change", async (t) => {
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
	assert.equal(warnings.filter((text) => /held the place/.test(text)).length, 1);
	// A module refuses the deletion, and core returns normally. The request waits for a GM:
	// it is not tried sixteen times with a warning each time, and nothing claims the item was removed.
	const blocker = actor.add({ _id: revisionId(actor.uuid, 3), type: "equipment", name: "Rope" });
	let attempts = 0;
	actor.deleteEmbeddedDocuments = async () => { attempts++; };
	warnings.length = 0;
	await assert.rejects(service.submitWoundOperation(actor, set(6, 4)), { code: "recordBlocked" });
	assert.equal(attempts, 1);
	assert.deepEqual(warnings.filter((text) => /held the place/.test(text)), []);
	assert.equal(service.woundStatus(actor), "blocked");
	actor.own.delete(blocker.id);
	await service.retryWoundOperation(actor);
	assert.equal(state(actor).wounds[0], 6);
	actor.deleteEmbeddedDocuments = remove;
	// The same for a forged record whose removal is refused: it is not reported as removed.
	await service.recordCreated(actor.add(record(actor, 40)), {}, "gm");
	const forged = makeActor("Actor.refused");
	await service.submitWoundOperation(forged, set(2, 0));
	forged.deleteEmbeddedDocuments = async () => {};
	warnings.length = 0;
	t.mock.method(console, "error", () => {});
	await service.recordCreated(forged.add(record(forged, 40)), {}, "player");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /could not be put back/);
});

test("a token's deleted or changed copy of a base record is restored, by the hook or by repair", async () => {
	const base = makeActor("Actor.tb");
	for (const value of [2, 3, 4]) base.add(record(base, value));
	const token = makeActor("Scene.s.Token.tomb.Actor.tb", { base });
	const [, middle] = Array.from(base.items);
	assert.equal(state(token).wounds[0], 4);
	// With no GM connected nothing undid the deletion: the token sees a gap in the base history.
	token.drop(middle.id);
	assert.equal(service.woundStatus(token), "invalidJournal");
	// The GM is asked about what the repair will do: put the records back, and store or delete nothing.
	assert.deepEqual(service.woundRepairPlan(token), { records: [], state: null, restores: true });
	assert.equal(await service.repairWoundJournal(token), true);
	assert.equal(service.woundStatus(token), "ready");
	assert.equal(service.woundRepairPlan(token).restores, undefined);
	assert.equal(state(token).wounds[0], 4);
	assert.deepEqual(token.log, [], "nothing is stored or deleted when restoring is enough");
	// Core returns normally when a hook refuses the restore. Repair stops there and deletes nothing.
	token.drop(middle.id);
	const copies = token.parent.delta.collections.items, restore = copies.restoreDocuments;
	copies.restoreDocuments = async () => [];
	await assert.rejects(service.repairWoundJournal(token), { code: "repairNotStored" });
	assert.deepEqual(token.log, [], "the token's own records are not deleted on top of an unclosed gap");
	copies.restoreDocuments = restore;
	assert.equal(await service.repairWoundJournal(token), true);
	// With a GM connected the deletion is undone as it happens.
	token.drop(middle.id);
	warnings.length = 0;
	await service.recordDeleted(Object.assign(new MaelstromItem(middle.toObject()), { parent: token }), {}, "player");
	assert.equal(state(token).wounds[0], 4);
	assert.match(warnings.pop(), /put back as it was/);
	// A changed copy cannot be restored by core's update: repair deletes it first.
	const copy = token.add(middle.toObject());
	copy.flags.maelstrom.woundJournal.state.wounds[0] = 50;
	assert.equal(service.woundStatus(token), "invalidJournal");
	assert.deepEqual(service.woundRepairPlan(token), { records: [], state: null, restores: true });
	// A record of the token's own that is also broken is still planned for, as it will be after the copies are put back.
	const ownRecord = token.add(record({ items: base.items, uuid: token.uuid, system: token.system, parent: token.parent }, 7));
	ownRecord.flags.maelstrom.woundJournal.state.wounds[0] = 60;
	const both = service.woundRepairPlan(token);
	assert.deepEqual([both.restores, both.state.wounds[0], both.records.length], [true, 4, 1]);
	token.own.delete(ownRecord.id);
	await service.repairWoundJournal(token);
	assert.equal(service.woundStatus(token), "ready");
	assert.equal(state(token).wounds[0], 4);
	assert.equal(token.own.size, 0);

	// A player plants a copy of the base actor's newest record on the token. Removing it must show
	// the base actor's record again: deleting it alone leaves the record deleted for the token,
	// and the shortened history still reads.
	const newest = Array.from(base.items).at(-1);
	warnings.length = 0;
	await service.recordCreated(token.add(newest.toObject()), {}, "player");
	assert.match(warnings.pop(), /has been removed/);
	assert.equal(token.items.get(newest.id), newest, "the base actor's record shows through again");
	assert.equal(state(token).wounds[0], 4);
	assert.equal(token.own.size, 0);
	// A copy of an older base record: without it the token's history has a gap, since the copy hides
	// the base actor's record. That is no reason to keep it.
	const [, inner] = Array.from(base.items);
	await service.recordCreated(token.add(inner.toObject()), {}, "player");
	assert.match(warnings.pop(), /has been removed/);
	assert.equal(token.items.get(inner.id), inner);
	assert.equal(token.own.size, 0);
	// The base record is deleted through the token and a forgery planted under its ID before the
	// deletion is judged. The forgery goes, and nothing is created over the base actor's record.
	token.drop(newest.id);
	const undone = service.recordDeleted(Object.assign(new MaelstromItem(newest.toObject()), { parent: token }), {}, "player");
	await Promise.all([undone, service.recordCreated(token.add(newest.toObject()), {}, "player")]);
	assert.equal(token.items.get(newest.id), newest);
	assert.equal(token.own.size, 0, "no copy is created over the base actor's record");
	assert.ok(warnings.some((text) => /put back as it was/.test(text)), warnings.join(" / "));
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

test("a counterattack waits while a record of its parent attack's history is being put back", async () => {
	const head = (actor) => readWoundJournal(actor.items, actor.uuid, actor.system._source.wounds);
	const encounter = (actor, event, extra = {}) => ({ type: "encounter", event, revision: head(actor).history.last?.revision ?? 0,
		before: head(actor).state, after: head(actor).state, label: "x", ...extra });
	const counter = (struck, parent) => service.submitWoundOperation(struck, encounter(struck, "attack:card2"),
		{ requires: { actor: parent.uuid, event: "attack:card1", counter: "card2" } });
	// Putting a record back takes a moment. The counterattack's commit arrives in that moment.
	async function whileRestoring(parent, item, attempt) {
		const create = parent.createEmbeddedDocuments;
		let release;
		const held = new Promise((resolve) => { release = resolve; });
		parent.createEmbeddedDocuments = async (...args) => { await held; return create(...args); };
		parent.own.delete(item.id);
		const restoring = service.recordDeleted(item, {}, "player");
		await attempt();
		release();
		await restoring;
		parent.createEmbeddedDocuments = create;
	}

	// The parent attack was undone. Its owner deletes the undo: the shortened history reads as valid,
	// and says the attack stands.
	const undone = makeActor("Actor.undone"), first = makeActor("Actor.struck1");
	await service.submitWoundOperation(undone, encounter(undone, "attack:card1", { counter: "card2" }));
	const last = head(undone).history.last;
	await service.submitWoundOperation(undone, { ...encounter(undone, `undo:${last.revision}`), revision: last.revision, after: last.before });
	const undo = Array.from(undone.items).at(-1);
	await whileRestoring(undone, undo, async () => {
		await assert.rejects(counter(first, undone), { code: "retryableWrite" });
		assert.equal(Array.from(first.items).length, 0, "nothing is committed against a history that is being put back");
	});
	warnings.length = 0;
	await assert.rejects(service.retryWoundOperation(first), { code: "dependencyUndone" });
	assert.equal(Array.from(first.items).length, 0);

	// The other way round: the attack's own record is deleted, and a counterattack that is due
	// must not be refused for good because of it.
	const standing = makeActor("Actor.standing"), second = makeActor("Actor.struck2");
	await service.submitWoundOperation(standing, encounter(standing, "attack:card1", { counter: "card2" }));
	await whileRestoring(standing, Array.from(standing.items).at(-1), async () => {
		await assert.rejects(counter(second, standing), { code: "retryableWrite" });
	});
	await service.retryWoundOperation(second);
	assert.equal(head(second).history.events.has("attack:card2"), true);
});

test("a player-made record is judged by what was built on it, not by whether the whole history reads", async () => {
	// Made while no GM was active, so never judged; a GM's record follows it.
	const actor = makeActor("Actor.relied");
	users.activeGM = null;
	const first = actor.add(record(actor, 5));
	await service.recordCreated(first, {}, "player");
	// A stray duplicate of it under a made-up ID, also unjudged.
	const twin = structuredClone(first.toObject());
	twin._id = "strayduplicate00";
	users.activeGM = gm;
	await service.submitWoundOperation(actor, set(6, 5));
	const later = Array.from(actor.items).at(-1), intact = structuredClone(later.flags.maelstrom.woundJournal);
	// Another record is damaged when the player renames the first: it is needed all the same.
	later.flags.maelstrom.woundJournal.revision = 7;
	warnings.length = 0;
	first.name = "y";
	await service.recordUpdated(first, { name: "y" }, {}, "player");
	assert.equal(actor.own.get(first.id), first, "the record valid revisions depend on is not removed");
	assert.match(warnings.pop(), /could not be undone|cannot be|check/i);
	later.flags.maelstrom.woundJournal = intact;
	assert.equal(state(actor).wounds[0], 6);

	// The same for one first judged when it is deleted: it is put back, and known as kept from then on.
	const other = makeActor("Actor.judged");
	users.activeGM = null;
	const base = other.add(record(other, 5));
	await service.recordCreated(base, {}, "player");
	const stray = other.add({ ...structuredClone(base.toObject()), _id: "strayduplicate00" });
	await service.recordCreated(stray, {}, "player");
	other.own.delete(stray.id);
	users.activeGM = gm;
	await service.submitWoundOperation(other, set(6, 5));
	// The needed record and a stray duplicate of it are deleted together: only the needed one comes back.
	other.add(stray.toObject());
	const both = [other.own.get(base.id), other.own.get(stray.id)];
	for (const item of both) other.own.delete(item.id);
	await Promise.all(both.map((item) => service.recordDeleted(item, {}, "player")));
	assert.ok(other.own.has(base.id));
	assert.equal(other.own.has(stray.id), false, "a duplicate under another ID is not needed");
	assert.equal(service.woundStatus(other), "ready");
	const next = Array.from(other.items).find((item) => item.id !== base.id), whole = structuredClone(next.flags.maelstrom.woundJournal);
	next.flags.maelstrom.woundJournal.revision = 7;
	const back = other.own.get(base.id);
	back.name = "z";
	await service.recordUpdated(back, { name: "z" }, {}, "player");
	next.flags.maelstrom.woundJournal = whole;
	assert.equal(other.own.get(base.id), back);
	assert.equal(service.woundStatus(other), "ready");
});

test("a token waits for its base actor's records, and a deleted copy over one leaves no gap", async (t) => {
	const base = makeActor("Actor.wb");
	for (const value of [2, 4]) base.add(record(base, value));
	const token = makeActor("Scene.s.Token.wait.Actor.wb", { base });
	const newest = Array.from(base.items).at(-1);
	// A player's copy over the newest base record is deleted by the player before the GM's removal of it runs.
	warnings.length = 0;
	const copy = token.add(newest.toObject());
	const removal = service.recordCreated(copy, {}, "player");
	token.own.delete(copy.id);
	token.drop(copy.id);
	await Promise.all([removal, service.recordDeleted(copy, {}, "player")]);
	assert.equal(state(token).wounds[0], 4, "the base actor's record shows through again");
	assert.ok(warnings.length > 0);
	// The token has a history of its own, copied from its base actor's. A player's record placed in
	// the base actor's history on the token, after its newest, is not needed by that copy: it is removed.
	const forked = makeActor("Scene.s.Token.fork.Actor.wb", { base });
	forked.add(record({ items: base.items, uuid: forked.uuid, system: forked.system, parent: forked.parent }, 7));
	assert.equal(state(forked).wounds[0], 7);
	warnings.length = 0;
	await service.recordCreated(forked.add(record(base, 40)), {}, "player");
	assert.match(warnings.pop(), /has been removed/);
	assert.equal(forked.own.size, 1);
	assert.equal(state(forked).wounds[0], 7);
	// The base actor's newest record is deleted, and the token makes its first change before it is back.
	// The change is told to wait before anything is read: a first record made now would snapshot the
	// shortened history for good. (This fixture cannot store a token's record, so the retry is not run.)
	// The request stays pending; its retry timer is not left running.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const database = CONFIG.Item.documentClass.database, get = database.get;
	let reads = 0;
	database.get = async (cls, query) => { if (query.parent === token) reads++; return get(cls, query); };
	base.own.delete(newest.id);
	const undone = service.recordDeleted(newest, {}, "player");
	await assert.rejects(service.submitWoundOperation(token, set(9, 4)), { code: "retryableWrite" });
	assert.equal(reads, 0, "the token's history is not read while its base actor's record is being put back");
	await undone;
	database.get = get;
	t.mock.timers.reset();
	assert.equal(state(base).wounds[0], 4);
	assert.equal(state(token).wounds[0], 4);
});

test("a GM's ordinary token edit forgets nothing, a stripped copy still leaves a gap to close, and a malformed dependency ends", async () => {
	// A player-made record on a token, unjudged. A GM then edits the token's biography through its delta.
	const actor = makeActor("Scene.s.Token.gmw.Actor.gmw");
	users.activeGM = null;
	const forged = actor.add(record(actor, 5));
	await service.recordCreated(forged, {}, "player");
	users.activeGM = gm;
	const onToken = { uuid: "Scene.s.Token.gmw", actorLink: false, actor };
	service.tokenUpdated(onToken, { delta: { system: { biography: "x" } } }, {}, "gm");
	warnings.length = 0;
	forged.name = "y";
	await service.recordUpdated(forged, { name: "y" }, {}, "player");
	assert.match(warnings.pop(), /has been removed/, "it is still known as a record a player made");
	assert.equal(actor.own.size, 0);
	// A GM's replacement of the token's items does forget.
	users.activeGM = null;
	const second = actor.add(record(actor, 5));
	await service.recordCreated(second, {}, "player");
	users.activeGM = gm;
	service.tokenUpdated(onToken, { delta: { items: [] } }, {}, "gm");
	second.name = "y";
	await service.recordUpdated(second, { name: "y" }, {}, "player");
	assert.match(warnings.pop(), /cannot be put back automatically/);

	// A player's copy over the newest base record is stripped of its content, then deleted.
	const base = makeActor("Actor.sb");
	for (const value of [2, 4]) base.add(record(base, value));
	const token = makeActor("Scene.s.Token.strip.Actor.sb", { base });
	const newest = Array.from(base.items).at(-1);
	users.activeGM = null;
	const copy = token.add(newest.toObject());
	await service.recordCreated(copy, {}, "player");
	users.activeGM = gm;
	delete copy.flags;
	token.own.delete(copy.id);
	token.drop(copy.id);
	assert.equal(state(token).wounds[0], 2);
	warnings.length = 0;
	await service.recordDeleted(copy, {}, "player");
	assert.equal(state(token).wounds[0], 4, "the base actor's record shows through again");
	assert.equal(warnings.length, 1);

	// A dependency that names no actor is refused before the request is saved, so nothing is left pending.
	const plain = makeActor("Actor.dep");
	await assert.rejects(service.submitWoundOperation(plain, set(2, 0), { requires: { actor: null } }), { code: "invalidRequest" });
	await service.submitWoundOperation(plain, set(2, 0));
	assert.equal(state(plain).wounds[0], 2);
});
