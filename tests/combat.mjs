import { WoundOperationError } from "../module/wound-operations.mjs";
import assert from "node:assert/strict";
import { i18n } from "./helpers/i18n.mjs";
import { test } from "node:test";
import { combatOutcome, opposed, damageResult, conditionModifier, advanceRound, healingInterval, specialTable } from "../module/combat-rules.mjs";
import { canHeal, canonical, healDays, validEncounter } from "../module/encounter.mjs";
import { readWoundJournal, nextWoundRevision, commitWoundRequest } from "../module/wound-journal.mjs";
import { applyWoundOperation } from "../module/wound-operations.mjs";
import { trackRounds, notifyStatus } from "../module/recovery-service.mjs";

const baseline = {wounds:Array(11).fill(0),bloodloss:0};
function fixture() {
	const items = [];
	const head = () => readWoundJournal(items,"Actor.test",baseline);
	const op = (event,after) => ({type:"encounter",event,label:"Test",revision:head().history.last?.revision ?? 0,before:head().state,after});
	const push = operation => {
		const request = {id:String(items.length).padStart(16,"a"),senderId:"gm",operation};
		const record = nextWoundRevision(head(),request);
		items.push(record);
		return record.flags.maelstrom.woundJournal.error;
	};
	return {items,head,op,push};
}

test("opposed results, high scores, armour thresholds and edition differences", () => {
	const b = ["criticalsuccess","success","fail","criticalfail"];
	assert.deepEqual(b.map(a => b.map(d => opposed(a,d)).join(" ")),[
		"miss hit serious critical","free miss hit serious","free bonus miss half","free-fumble free-fumble fumble fumble"
	]);
	assert.deepEqual([1,2,3].map(e=>combatOutcome(96,91,e)),["criticalfail","fail","criticalfail"]);
	assert.equal(combatOutcome(5,50,1),"criticalsuccess");
	assert.deepEqual(damageResult("serious",13,2,"sharp",1),{damage:24,bleed:1,stun:0});
	assert.equal(damageResult("hit",13,4,"sharp",1).bleed,0);
	assert.equal(damageResult("hit",13,3,"blunt",3).stun,2);
	assert.equal(damageResult("hit",10,0,"firearm",2).bleed,1);
	assert.deepEqual([1,2,3].map(e=>damageResult("half",7,1,"other",e).damage),[3,3,2]);
	assert.deepEqual(specialTable("critical","blunt",false,3,91),{result:"critical",category:"blunt",page:171,roll:91,gap:true});
	assert.deepEqual(specialTable("free-fumble","firearm",true,2,91),{result:"fumble",category:"firearm",page:107,roll:91,gap:false});
});

test("attack, duplicate, undo, correction, interrupted correction and transport retries", async () => {
	const {items,head,op,push} = fixture();
	const hit = structuredClone(baseline);
	hit.wounds[0] = 14;
	hit.bloodloss = 1;
	const attack = op("attack:A",hit);
	assert.equal(push(attack),null);
	assert.equal(push(attack),"conflict");
	assert.equal(push(op("undo:1",baseline)),null);
	const correction = op("correction:A:3",hit);
	assert.equal(push(op("attack:A",hit)),"conflict");
	assert.equal(push(correction),null);
	assert.equal(push(op("undo:5",baseline)),null);
	assert.equal(push({type:"setWound",slot:1,expectedValue:0,value:4}),null);
	assert.equal(push(op("correction:A:6",hit)),"conflict");
	assert.equal(head().state.wounds[1],4);
	for (const entry of head().requests.values()) {
		const result = await commitWoundRequest({canWrite:()=>true,read:()=>({items}),create:()=>assert.fail()},"Actor.test",entry.request);
		assert.equal(result.error,entry.error);
	}
	assert.equal(items.length,8);
	assert.equal(readWoundJournal(items,"Actor.clone",baseline).history.events.size,0);
});

test("exclusions survive manual healing, downtime, token forks and undo", () => {
	const {head,push,op,items}=fixture();
	const state={wounds:[4,2,...Array(8).fill(0),3],bloodloss:0,encounter:{excluded:[0]}};
	push(op("edit:mark",state));
	push({type:"healAll"});
	assert.deepEqual(head().state.wounds,[4,1,...Array(8).fill(0),2]);
	const after=healDays(head().state,4,2);
	assert.equal(push({...op("rest:t",after),days:4,interval:2}),null);
	assert.deepEqual(head().state.wounds,[4,...Array(10).fill(0)]);
	assert.equal(readWoundJournal(items,"Actor.other",baseline,{wounds:true,baseScopes:["Actor.test"]}).state.encounter,undefined);
	assert.deepEqual(readWoundJournal(items,"Actor.other",baseline,{bloodloss:true,baseScopes:["Actor.test"]}).state.encounter.excluded,[0]);
	push({type:"setWound",slot:0,expectedValue:4,value:null});
	assert.equal(head().state.encounter,undefined);
	push(op("undo:4",after));
	assert.deepEqual(head().state,after);
	const treated={...after}; delete treated.encounter;
	push(op("edit:treat",treated));
	push({type:"healAll"});
	assert.equal(head().state.wounds[0],3);
	assert.equal(validEncounter(op("edit:x",{...after,encounter:{excluded:[10]}})),false);
	for(let i=0;i<10;i++){
		const s={wounds:Array(11).fill(3),bloodloss:0,encounter:{excluded:[i]}};
		assert.deepEqual(applyWoundOperation(s,{type:"healAll"}).wounds,s.wounds.map((_,j)=>i===j?3:2));
	}
});

test("intervals and fractional legacy values", () => {
	assert.deepEqual([1,2,3].map(e=>[0,1,2,3].map(i=>healingInterval(e,i<2,i%2===0))),[[1,2,7,14],[1,2,2,7],[1,2,7,7]]);
	const f={...baseline,wounds:[0.5,...Array(10).fill(0)]};
	assert.equal(healDays(f,1,1).wounds[0],-0.5);
	assert.equal(healDays(f,2,1).wounds[0],0);
});

test("round effects, bandaging order, duplicate linked combatants, repeat and rewind", async () => {
	const state={...baseline,bloodloss:1,encounter:{stun:2,bandage:1,conditions:[{label:"pain",attribute:"all",modifier:-5,rounds:1}]}};
	assert.equal(conditionModifier(state.encounter,"defence",2),-15);
	const next=canonical(advanceRound(state));
	assert.equal(next.wounds[10],1);
	assert.equal(next.bloodloss,0);
	assert.deepEqual(next.encounter,{stun:1});
	const {items,push,op}=fixture();
	push(op("edit:start",canonical(state)));
	assert.equal(push(op("round:fight:1",baseline)),"conflict");
	const actor={uuid:"Actor.test",type:"character",items,system:{_source:{wounds:baseline}},applyWoundOperation:push};
	globalThis.game={i18n,settings:{get:()=>true},users:{activeGM:{id:"gm"}},user:{id:"gm",isGM:true},socket:{connected:true}};
	const combat={id:"fight",previous:{round:1},combatants:[{actor},{actor}]};
	await trackRounds(combat,{round:2});
	await trackRounds(combat,{round:2});
	await trackRounds(combat,{round:0});
	assert.equal(items.length,3);
	assert.deepEqual(items[2].flags.maelstrom.woundJournal.state,next);
	const notices=[];
	globalThis.ui={notifications:{warn:text=>notices.push(text)}};
	globalThis.foundry={utils:{escapeHTML:String}};
	actor.name="Hero";
	push(op("edit:bleed",{...baseline,bloodloss:1}));
	for (const error of [new WoundOperationError("retryableWrite"),Object.assign(new WoundOperationError("conflict"),{notified:true})]) {
		actor.applyWoundOperation=async()=>{throw error;};
		combat.previous.round=2;
		await trackRounds(combat,{round:3});
	}
	assert.match(notices[0],/^Hero round 2: The wound change is awaiting confirmation/);
	assert.match(notices[1],/^Hero round 2: check history and retry missed round\.$/);
});

test("downtime confirms once, skips unchanged wounds and refuses incomplete intervals", async () => {
	const {manage} = await import("../module/apps/recovery.mjs");
	const forms = [], notices = [], writes = [];
	globalThis.game = {user:{isGM:true},socket:{connected:true},users:{activeGM:{}},settings:{get:()=>1},i18n};
	globalThis.ui = {notifications:{info:s=>notices.push(s)}};
	globalThis.foundry = {utils:{escapeHTML:String},applications:{api:{DialogV2:{wait:()=>forms.shift()}}}};
	const actor = {uuid:"Actor.rest",items:[],system:{_source:{wounds:structuredClone(baseline)}},applyWoundOperation:op=>writes.push(op)};
	forms.push({days:"1",rest:"on",care:"on"});
	await manage(actor,"downtime");
	assert.equal(notices.length,1);
	// Blank slots normalize to 0, which is not healing. Nor is an excluded wound.
	for (const wounds of [Array(11).fill(null),[null,-0.5,...Array(9).fill(0)]]) {
		actor.system._source.wounds.wounds = wounds;
		forms.push({days:"1",rest:"on",care:"on"});
		await manage(actor,"downtime");
	}
	assert.equal(notices.length,3);
	assert.equal(writes.length,0);
	actor.system._source.wounds = structuredClone(baseline);
	actor.system._source.wounds.wounds[0]=4;
	forms.push({days:"1"});
	await assert.rejects(manage(actor,"downtime"),/No complete interval/);
	forms.push({days:"2",rest:"on",care:"on"},false);
	await manage(actor,"downtime");
	assert.equal(writes.length,0);
	forms.push({days:"2",rest:"on",care:"on"},{});
	await manage(actor,"downtime");
	assert.equal(writes.length,1);
	assert.equal(writes[0].after.wounds[0],2);
	assert.ok(validEncounter(writes[0]));
});

test("healing is offered only for wounds it would reduce, and old blank-slot histories still replay", () => {
	assert.equal(canHeal({wounds:[4,null,0,-1]}),true);
	assert.equal(canHeal({wounds:[4,null],encounter:{excluded:[0]}}),false);
	assert.equal(canHeal({wounds:[4,2],encounter:{excluded:[0]}}),true);
	assert.equal(canHeal({wounds:[null,0,-1]}),false);
	// Recorded before this check existed: healing turned every blank slot into 0.
	const blank = {wounds:[2,...Array(10).fill(null)],bloodloss:null};
	const record = nextWoundRevision(readWoundJournal([],"Actor.blank",blank),
		{id:"blank-slot-request",senderId:"gm",operation:{type:"healAll"}});
	const stored = record.flags.maelstrom.woundJournal;
	stored.state = {wounds:[1,...Array(10).fill(0)],bloodloss:null};
	assert.deepEqual(readWoundJournal([record],"Actor.blank",blank).state,stored.state);
});

test("an invalid recovery form stays open with a warning and never reaches core's click handler", async () => {
	const { ask } = await import("../module/apps/recovery.mjs");
	const warnings = [], events = [];
	let options, click;
	globalThis.game = {i18n};
	globalThis.ui = {notifications:{warn:text=>warnings.push(text)}};
	globalThis.foundry = {utils:{escapeHTML:String},applications:{api:{DialogV2:{wait:config=>{options=config;}}}}};
	await ask("Downtime","");
	const input = {valueAsNumber:NaN};
	const form = {querySelectorAll:()=>[input],checkValidity:()=>true,reportValidity:()=>events.push("report")};
	const button = {form,addEventListener:(_,fn)=>{click=fn;}};
	options.render(null,{element:{querySelector:()=>button,querySelectorAll:()=>[]}});
	const press = () => click({preventDefault:()=>events.push("prevent"),stopPropagation:()=>events.push("stop")});
	for (const value of [NaN,1.5]) {
		input.valueAsNumber = value;
		press();
	}
	assert.deepEqual(events,["prevent","stop","report","prevent","stop","report"]);
	assert.equal(warnings.length,2);
	input.valueAsNumber = 3;
	press();
	assert.equal(events.length,6);
	form.checkValidity = () => false;
	press();
	assert.equal(events.length,9);
});

test("status notices follow the sheet, including Domesday recovery to exactly END", () => {
	const warnings = [];
	globalThis.game = {i18n,settings:{get:()=>1}};
	globalThis.ui = {notifications:{warn:text=>warnings.push(text)}};
	globalThis.foundry = {utils:{escapeHTML:String}};
	const {items,push,op,head} = fixture();
	const actor = {uuid:"Actor.test",name:"Hero",isOwner:true,items,
		system:{attributes:{endurance:{current:21}},_source:{wounds:baseline}}};
	const apply = operation => {
		assert.equal(push(operation),null);
		notifyStatus({...items.at(-1),parent:actor});
		return warnings.splice(0);
	};
	const wounds = value => ({wounds:[value,...Array(10).fill(0)],bloodloss:0});
	assert.deepEqual(apply(op("edit:a",wounds(25))),["Hero is unconscious."]);
	assert.deepEqual(apply(op("edit:b",wounds(21))),[]);
	assert.deepEqual(apply(op("edit:c",wounds(45))),["Hero is dead."]);
	assert.deepEqual(apply(op("undo:3",head().history.last.before)),["Hero is unconscious."]);
	assert.deepEqual(apply(op("edit:d",wounds(22))),[]);
	assert.deepEqual(apply(op("edit:e",wounds(5))),[]);
	assert.deepEqual(apply(op("edit:f",wounds(21))),[]);
});
