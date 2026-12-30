import assert from "node:assert/strict";
import { test } from "node:test";
import { readWoundJournal, nextWoundRevision, projectWoundJournal } from "../module/wound-journal.mjs";

test("projection caches unchanged contents without cloning unrelated items, invalidates same-ID mutations", () => {
	const baseline = { wounds: Array(11).fill(0), bloodloss: 2 };
	const actor = { uuid: "Actor.cache", items: [] };
	const record = nextWoundRevision(readWoundJournal([], actor.uuid, baseline), {
		id: "projection-request", senderId: "gm", operation: { type: "applyBleeding" }
	});
	actor.items.push({ getFlag: () => undefined, toObject: () => { throw new Error("unrelated clone"); } });
	assert.equal(projectWoundJournal(actor, baseline), null);
	actor.items.push({ id: record._id, getFlag: (scope, key) => record.flags[scope][key] });
	const state = projectWoundJournal(actor, baseline);
	assert.equal(state.wounds[10], 2);
	assert.equal(projectWoundJournal(actor, baseline), state, "unchanged content reuses validated projection");
	record.flags.maelstrom.woundJournal.state.wounds[10] = 99;
	assert.throws(() => projectWoundJournal(actor, baseline), { code: "invalidJournal" });
	record.flags.maelstrom.woundJournal.state.wounds[10] = 2;
	assert.equal(projectWoundJournal(actor, baseline).wounds[10], 2);
	actor.items.pop();
	assert.equal(projectWoundJournal(actor, baseline), null, "deleting all records must not reuse stale head");
});

test("recovery direction survives fork, local edits and divergence, unless wounds are overridden", () => {
	const baseline = { wounds:[21,...Array(10).fill(0)], bloodloss:0 };
	const base = {uuid:"Actor.base",items:[]};
	const token = {uuid:"Scene.s.Token.t.Actor.base",items:base.items};
	function append(actor,operation) {
		const head = readWoundJournal(actor.items, actor.uuid, baseline);
		actor.items.push(nextWoundRevision(head,{id:"recovery-fork-test-"+head.revision, senderId:"gm",operation}));
	}
	append(base,{type:"setWound",slot:0,expectedValue:21,value:20});
	assert.equal(projectWoundJournal(token,baseline).previousTotal,21);
	assert.equal(readWoundJournal(base.items,token.uuid,baseline,{baseScopes:[base.uuid],wounds:true}).previousTotal,undefined);
	token.items = [...base.items];
	append(token,{type:"setBleedingCount",expectedValue:0,value:1});
	append(base,{type:"setWound",slot:0,expectedValue:20,value:19});
	token.items.push(base.items[1]);
	assert.equal(projectWoundJournal(token,baseline).previousTotal,21);
	assert.equal(projectWoundJournal(token,baseline).wounds[0],20);
});
