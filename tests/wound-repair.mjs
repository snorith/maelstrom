import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { i18n } from "./helpers/i18n.mjs";
import { nextWoundRevision, readWoundJournal, legacyTokenWoundOverrides } from "../module/wound-journal.mjs";

const gm = { id: "gm", isGM: true, active: true }, player = { id: "player", active: true };
const users = new Map([["gm", gm], ["player", player]]);
users.activeGM = gm;
const saved = new Map(), warnings = [];
globalThis.sessionStorage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
globalThis.ui = { notifications: { warn: (text) => warnings.push(text) } };
globalThis.Hooks = { on() {}, callAll() {} };
class CoreItem {
	constructor(data) { Object.assign(this, data); this.id = data._id; }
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
	const own = new Map(), log = [];
	const actor = { uuid, id: uuid.split(".").at(-1), type: "character", documentName, name: "Hero", log, flags: {},
		testUserPermission: () => true, getFlag: (_s, key) => actor.flags[key],
		system: { _source: { wounds: structuredClone(baseline) },
			get woundJournalError() {
				try { readWoundJournal(actor.items, uuid, this._source.wounds, legacyTokenWoundOverrides(actor)); return null; }
				catch { return "invalidJournal"; }
			} },
		get items() {
			const all = new Map([...(base ? Array.from(base.items, (i) => [i.id, i]) : []), ...own]);
			return { [Symbol.iterator]: () => all.values(), has: (id) => all.has(id), some: (fn) => [...all.values()].some(fn) };
		},
		add: (record) => { const item = new MaelstromItem(record); item.parent = actor; own.set(item.id, item); return item; },
		async createEmbeddedDocuments(_type, [record], options) {
			const item = new MaelstromItem(record);
			if (await item._preCreate(record, { ...options }, gm) === false) return [];
			assert.ok(!own.has(item.id));
			return [actor.add(record)];
		},
		async deleteEmbeddedDocuments(_type, ids, options) {
			for (const id of ids) {
				await own.get(id)._preDelete({ ...options }, game.user);
				assert.ok(own.delete(id), "a repair must not delete inherited items");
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
	if (base) actor.parent = { baseActor: base, delta: { _source: {} } };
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
	await assert.rejects(item._preDelete({}, gm), /cannot be deleted/);
	await assert.rejects(item._preDelete({ maelstromRepair: true }, player), /cannot be deleted/);
	warnings.length = 0;
	await service.rejectForeignRevision(actor.add(forged), {}, "player");
	assert.equal(state(actor).wounds[0], 2);
	assert.match(warnings.pop(), /has been removed/);
	const kept = actor.add(record(actor, 41));
	actor.add(record(actor, 42));
	await service.rejectForeignRevision(kept, {}, "player");
	assert.equal(state(actor).wounds[0], 42, "removing a revision with successors would break the stream");
	assert.match(warnings.pop(), /later changes build on it/);
	await service.rejectForeignRevision(kept, {}, "gm");
	assert.equal(warnings.length, 0);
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
