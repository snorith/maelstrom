import assert from "node:assert/strict";
import { test } from "node:test";
import { commitWoundRequest, readWoundJournal, nextWoundRevision, legacyTokenWoundOverrides, planRepair, journalEntry } from "../module/wound-journal.mjs";

const baseline = { wounds: Array(11).fill(0), bloodloss: 2 };
const request = (id, operation = { type: "applyBleeding" }) => ({ id: id.padStart(16, "0"), senderId: "player", operation });
function fixture() {
	const items = [];
	const adapter = {
		read: async () => ({ items: structuredClone(items), baseline }), canWrite: () => true,
		create: async (record) => {
			await new Promise((done) => setImmediate(done));
			if (items.some((item) => item._id === record._id)) throw Error("duplicate");
			items.push(structuredClone(record)); return true;
		}
	};
	return { items, adapter, head: () => readWoundJournal(items, "Actor.a", baseline),
		submit: (r) => commitWoundRequest(adapter, "Actor.a", r) };
}

test("independent writers serialize immutable revisions and deduplicate the same request", async () => {
	const f = fixture();
	await Promise.all([f.submit(request("a")), f.submit(request("b")), f.submit(request("a"))]);
	assert.equal(f.items.length, 2);
	assert.equal(f.head().state.wounds[10], 4);
});

test("late old writer cannot replace newer revisions after a reload", async () => {
	const f = fixture();
	const late = nextWoundRevision(f.head(), request("late"));
	await f.submit(request("new"));
	await assert.rejects(f.adapter.create(late), /duplicate/);
	await f.submit(request("late"));
	assert.equal(f.head().state.wounds[10], 4);
});

test("lost commit acknowledgement resolves from history without another write", async () => {
	const f = fixture();
	const create = f.adapter.create;
	f.adapter.create = async (record) => { await create(record); throw Error("lost ack"); };
	assert.equal((await f.submit(request("a"))).status, "committed");
	await f.submit(request("a"));
	assert.equal(f.items.length, 1);
});

test("failed write may arrive after retry without double applying", async () => {
	const f = fixture();
	let delayed;
	const create = f.adapter.create;
	f.adapter.create = async (record) => { delayed = record; throw Error("uncertain"); };
	await assert.rejects(f.submit(request("a")), /retryableWrite/);
	f.adapter.create = create;
	await f.submit(request("a"));
	await f.submit(request("b"));
	await assert.rejects(create(delayed), /duplicate/);
	assert.equal(f.head().state.wounds[10], 4);
});

test("conflicts are durable outcomes, not retryable edits after values change again", async () => {
	const f = fixture();
	await f.submit(request("set", { type: "setWound", slot: 0, expectedValue: 0, value: 3 }));
	const stale = request("stale", { type: "setWound", slot: 0, expectedValue: 0, value: 5 });
	assert.equal((await f.submit(stale)).error, "conflict");
	await f.submit(request("reset", { type: "setWound", slot: 0, expectedValue: 3, value: 0 }));
	assert.equal((await f.submit(stale)).error, "conflict");
	assert.equal(f.head().state.wounds[0], 0);
	assert.equal(f.items.length, 3);
});

test("unlinked token snapshots inherited wounds then becomes independent; clone follows leaf", async () => {
	const f = fixture();
	await f.submit(request("base"));
	const tokenScope = "Scene.s.Token.t.Actor.a";
	const token = readWoundJournal(f.items, tokenScope, baseline);
	assert.equal(token.state.wounds[10], 2);
	const tokenRecord = nextWoundRevision(token, request("token"));
	await f.submit(request("base2"));
	const inherited = [...f.items, tokenRecord];
	assert.equal(readWoundJournal(inherited, tokenScope, baseline).state.wounds[10], 4);
	assert.equal(readWoundJournal(inherited, "Actor.clone", baseline).state.wounds[10], 4);
	await f.submit(request("base3"));
	assert.equal(readWoundJournal([...f.items, tokenRecord], tokenScope, baseline).state.wounds[10], 4);
});

test("missing revisions, forged state and reused request IDs fail closed", async () => {
	const f = fixture();
	await f.submit(request("a")); await f.submit(request("b"));
	assert.throws(() => readWoundJournal(f.items.slice(1), "Actor.a", baseline), /invalidJournal/);
	await assert.rejects(f.submit(request("a", { type: "healAll" })), /requestIdReused/);
	f.items[1].flags.maelstrom.woundJournal.state.wounds[10] = 900;
	assert.throws(f.head, /invalidJournal/);
});

test("permission revoked after read prevents creation", async () => {
	const f = fixture();
	let allowed = true;
	f.adapter.canWrite = () => allowed;
	f.adapter.read = async () => { allowed = false; return { items: [], baseline }; };
	await assert.rejects(f.submit(request("a")), /permissionDenied/);
	assert.equal(f.items.length, 0);
});

test("legacy token numeric overrides survive base journal adoption but not over copied token history", async () => {
	const f = fixture();
	await f.submit(request("base"));
	const oldToken = { wounds: [9, ...Array(10).fill(0)], bloodloss: 3 };
	const overrides = { wounds: true, bloodloss: false, baseScopes: ["Actor.a"] };
	assert.deepEqual(legacyTokenWoundOverrides({ parent: {
		baseActor: { uuid: "Actor.a", items: [] }, delta: { _source: { system: { wounds: { wounds: oldToken.wounds } } } }
	} }), overrides, "base scope is known even before its first revision broadcast");
	const head = readWoundJournal(f.items, "Scene.s.Token.old.Actor.a", oldToken, overrides);
	assert.equal(head.state.wounds[0], 9);
	assert.equal(head.state.bloodloss, 2);
	const record = nextWoundRevision(head, request("token"));
	const clone = readWoundJournal([...f.items, record], "Scene.s.Token.copy.Actor.a", oldToken, overrides);
	assert.equal(clone.state.wounds[10], 2, "copied token journal wins over its stale numeric baseline");
});

const chain = (scope, values, items = [], overrides) => {
	const own = [];
	for (const value of values) {
		const head = readWoundJournal([...items, ...own], scope, baseline, overrides);
		own.push(nextWoundRevision(head, request(`${scope.replaceAll(".", "_")}_${value}`.slice(-40),
			{ type: "setWound", slot: 0, expectedValue: head.state.wounds[0], value })));
	}
	return own;
};
const token = (id, actor = "a") => `Scene.s.Token.${id}.Actor.${actor}`;
const from = (...baseScopes) => ({ wounds: false, bloodloss: false, baseScopes });

test("a copied token keeps its own wounds whichever of token and base was edited first", () => {
	const t = chain(token("t"), [6]), base = chain("Actor.a", [3]);
	const copy = readWoundJournal([...base, ...t], token("copy"), baseline, from("Actor.a"));
	assert.equal(copy.state.wounds[0], 6);
	assert.equal(copy.parentScope, token("t"));
	assert.equal(readWoundJournal([...base, ...t], "Actor.export", baseline).state.wounds[0], 6);
	assert.throws(() => readWoundJournal([...base, ...chain("Actor.b", [2])], "Actor.c", baseline), /invalidJournal/);
	assert.throws(() => readWoundJournal([...t, ...chain(token("u"), [2])], token("copy"), baseline, from("Actor.a")), /invalidJournal/);
});

test("a token given another represented actor takes that actor's wounds, and its own again if restored", () => {
	const old = chain(token("t"), [6]), other = chain("Actor.b", [2]);
	const scope = token("t", "b");
	assert.equal(readWoundJournal([...old, ...other], scope, baseline, from("Actor.b")).state.wounds[0], 2);
	assert.equal(readWoundJournal(old, scope, baseline, from("Actor.b")).state.wounds[0], 0);
	const next = chain(scope, [4], [...old, ...other], from("Actor.b"));
	assert.equal(readWoundJournal([...old, ...other, ...next], scope, baseline, from("Actor.b")).state.wounds[0], 4);
	assert.equal(readWoundJournal([...old, ...next], token("t"), baseline, from("Actor.a")).state.wounds[0], 6);
	// A stream inherited by the new base actor, for example after an import, is not foreign.
	assert.equal(readWoundJournal([...old, ...chain("Actor.z", [5])], scope, baseline, from("Actor.b", "Actor.z")).state.wounds[0], 5);
});

test("repair recovers the last state that still replays", () => {
	const records = chain("Actor.a", [1, 2, 3, 4]);
	assert.equal(planRepair(records.filter((_, i) => i !== 2), [], "Actor.a", baseline).state.wounds[0], 2);
	records[3].flags.maelstrom.woundJournal.state.wounds[0] = 99;
	assert.equal(planRepair(records, [], "Actor.a", baseline).state.wounds[0], 3);
	assert.deepEqual(planRepair(records.slice(1), [], "Actor.a", baseline).state, baseline);
});

test("repair follows the broken history's own ancestor, not the stream with the most revisions", () => {
	// A was edited often, B is a copy of A edited twice, and C is a copy of B.
	const a = chain("Actor.a", [1, 2, 3, 4, 5, 6]);
	const b = chain("Actor.b", [8, 9], a);
	const c = chain("Actor.c", [7], [...a, ...b]);
	assert.equal(journalEntry(c[0]).parentScope, "Actor.b");
	c[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	const plan = planRepair([...a, ...b, ...c], [], "Actor.c", baseline);
	assert.equal(plan.state.wounds[0], 9, "the copy's parent, although the grandparent has more revisions");
	assert.ok(!plan.uncertain);
	// Without a legible parent the normal rule applies: the one stream nothing was copied from.
	delete c[0].flags.maelstrom.woundJournal.parentScope;
	assert.equal(planRepair([...a, ...b, ...c], [], "Actor.c", baseline).state.wounds[0], 9);
	// Two unrelated histories and no legible parent: nothing says which applies.
	const other = chain("Actor.z", [3]);
	const unknown = planRepair([...a, ...other, ...c], [], "Actor.c", baseline);
	assert.deepEqual([unknown.state, unknown.uncertain], [{ ...baseline }, true]);
	// Only a later record of the character's own survives: the stored numbers predate its history.
	const lone = chain("Actor.lone", [4, 5]).slice(1);
	const alone = planRepair(lone, [], "Actor.lone", baseline);
	assert.deepEqual([alone.state, alone.uncertain], [{ ...baseline }, true]);
	// The named parent is missing or unreadable, and one unrelated history can be read: it is not adopted.
	c[0].flags.maelstrom.woundJournal.parentScope = "Actor.b";
	const stranger = chain("Actor.z", [15]);
	const adrift = planRepair([...stranger, ...c], [], "Actor.c", baseline);
	assert.deepEqual([adrift.state, adrift.uncertain], [{ ...baseline }, true], "the stored numbers, not a stranger's wounds");
	const unreadable = structuredClone(b); unreadable[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	assert.deepEqual(planRepair([...stranger, ...unreadable, ...c], [], "Actor.c", baseline).state, { ...baseline });
	// A history that began from the stored numbers takes no other history either.
	c[0].flags.maelstrom.woundJournal.parentScope = null;
	assert.deepEqual(planRepair([...stranger, ...c], [], "Actor.c", baseline).state, { ...baseline });
	// A token's first record names its base actor, whose records it does not own: that history is the named one.
	const base = chain("Actor.b2", [2]), onToken = chain(token("t", "b2"), [4], base, from("Actor.b2"));
	onToken[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	const tokenPlan = planRepair(onToken, base, token("t", "b2"), baseline, from("Actor.b2"));
	assert.deepEqual([tokenPlan.state.wounds[0], !!tokenPlan.uncertain], [2, false]);
	// A pre-journal token that overrides both numbers gets its stored ones, not the base actor's: the GM is told.
	// With one number overridden the other is still the base actor's.
	const both = planRepair(onToken, base, token("t", "b2"), baseline, { ...from("Actor.b2"), wounds: true, bloodloss: true });
	assert.deepEqual([both.state.wounds[0], both.uncertain], [0, true]);
	const one = planRepair(onToken, base, token("t", "b2"), baseline, { ...from("Actor.b2"), bloodloss: true });
	assert.deepEqual([one.state.wounds[0], !!one.uncertain], [2, false]);
	// A copy of a repaired token inherits from the token it was copied from, not from the base actor.
	// Broken, it is repaired to that token's wounds, as it read before.
	const was = { ...from("Actor.b2"), wounds: true, bloodloss: true, repaired: true };
	const original = chain(token("o", "b2"), [3], base, was), twin = chain(token("o2", "b2"), [6], [...base, ...original], was);
	assert.equal(journalEntry(twin[0]).parentScope, token("o", "b2"));
	twin[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	const twinPlan = planRepair([...original, ...twin], base, token("o2", "b2"), baseline, was);
	assert.deepEqual([twinPlan.state.wounds[0], !!twinPlan.uncertain], [3, false]);
	// The same when the named history is among the token's own records: its stored wounds stand over
	// it, and a token repaired before takes nothing from it.
	const kept = { wounds: [5, ...Array(10).fill(0)], bloodloss: 0 };
	const held = planRepair([...base, ...onToken], [], token("t", "b2"), kept, { ...from("Actor.b2"), wounds: true });
	assert.deepEqual([held.state.wounds[0], !!held.uncertain], [5, false]);
	const heldBoth = planRepair([...base, ...onToken], [], token("t", "b2"), kept, { ...from("Actor.b2"), wounds: true, bloodloss: true });
	assert.deepEqual([heldBoth.state.wounds[0], heldBoth.uncertain], [5, true]);
	const heldAgain = planRepair([...base, ...onToken], [], token("t", "b2"), kept, { ...from("Actor.b2"), wounds: true, bloodloss: true, repaired: true });
	assert.deepEqual([heldAgain.state.wounds[0], heldAgain.uncertain], [5, true]);
	assert.equal(planRepair([...base, ...onToken], [], token("t", "b2"), baseline, from("Actor.b2")).state.wounds[0], 2);
	// A token that was repaired before no longer inherits: broken again, it gets its stored numbers, and the GM is told so.
	const again = planRepair(onToken, base, token("t", "b2"), baseline, { ...from("Actor.b2"), wounds: true, bloodloss: true, repaired: true });
	assert.deepEqual([again.state, again.uncertain], [{ ...baseline }, true]);
	// A copy with no record of its own, whose inherited history cannot be read at all: it keeps its stored
	// numbers, and the GM is told that is what they are.
	const source = chain("Actor.src", [3]);
	source[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	const copied = planRepair(source, [], "Actor.copy", baseline);
	assert.deepEqual([copied.state, copied.uncertain, copied.records.length], [{ ...baseline }, true, 1]);
	// A parent that is itself partly unreadable gives its last readable state.
	c[0].flags.maelstrom.woundJournal.parentScope = "Actor.b";
	b[1].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	assert.equal(planRepair([...a, ...b, ...c], [], "Actor.c", baseline).state.wounds[0], 8);
});

test("token repair never takes a former actor's wounds, and a repaired token stops inheriting", () => {
	const old = chain(token("t"), [6]), base = chain("Actor.b", [2]), scope = token("t", "b");
	const overrides = from("Actor.b");
	const own = chain(scope, [4], [...old, ...base], overrides);
	const corrupt = structuredClone(old); corrupt[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	assert.deepEqual(planRepair([...corrupt, ...own], base, scope, baseline, overrides), { records: corrupt, state: null });
	own[0].flags.maelstrom.woundJournal.state.wounds[0] = 50;
	const plan = planRepair([...old, ...own], base, scope, baseline, overrides);
	assert.equal(plan.state.wounds[0], 2);
	assert.deepEqual(plan.records, own, "a former actor's readable history is kept");
	const repaired = { ...overrides, wounds: true, bloodloss: true, repaired: true };
	const head = readWoundJournal(base, scope, baseline, repaired);
	assert.deepEqual([head.state, head.parentScope], [{ ...baseline }, "Actor.b"]);
	const later = chain(scope, [3], base, repaired);
	assert.equal(readWoundJournal([...base, ...later], token("copy", "b"), baseline, repaired).state.wounds[0], 3);
});

test("an actor made from a repaired token follows the token, even when its base is a duplicate", () => {
	for (const source of ["Actor.a", "Actor.z"]) {
		const base = chain(source, [7]);
		const overrides = { ...from("Actor.a", source), wounds: true, bloodloss: true, repaired: true };
		const own = chain(token("t"), [2], base, overrides);
		const exported = readWoundJournal([...base, ...own], "Actor.new", baseline);
		assert.equal(exported.state.wounds[0], 2);
		const edited = chain("Actor.new", [5], [...base, ...own]);
		assert.equal(readWoundJournal([...base, ...own, ...edited], "Actor.dup", baseline).state.wounds[0], 5);
	}
});

test("a receipt is honoured before a request is rejected as older than a repair", async () => {
	const f = fixture();
	await f.submit(request("a"));
	f.adapter.isCurrent = () => false;
	assert.equal((await f.submit(request("a"))).status, "committed");
	await assert.rejects(f.submit(request("b")), { code: "historyReset" });
	assert.equal(f.items.length, 1);
});
