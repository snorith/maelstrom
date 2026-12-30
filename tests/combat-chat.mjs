import assert from "node:assert/strict";
import { i18n, labels } from "./helpers/i18n.mjs";
import { test } from "node:test";
import { attack, renderExchange, postRoll } from "../module/documents/combat.mjs";
import { WoundOperationError } from "../module/wound-operations.mjs";
import { nextWoundRevision, readWoundJournal } from "../module/wound-journal.mjs";

test("a private reply preserves the original whisper audience and blind flag on 13 and 14", async () => {
	for (const generation of [13,14]) {
		globalThis.game={release:{generation}};
		globalThis.ChatMessage={create:data=>data};
		const roll={toMessage:(_,options)=>{
			assert.equal(options.create,false);
			assert.equal(generation===14?options.messageMode:options.rollMode,generation===14?"blind":"blindroll");
			return {whisper:["laterGM"]};
		}};
		const response=await postRoll(roll,{},"blind",{whisper:["originalGM"],blind:true});
		assert.deepEqual(response,{whisper:["originalGM"],blind:true});
	}
});

test("targeted chat, owner defence, GM confirmation and no double application",async () => {
	const gm={id:"gm",isGM:true},player={id:"player"},foe={id:"foe"};
	const messages=new Map(),warnings=[],dialogs=[],prompts=[],dice=[40,80,12];
	const userSettings={characterSheet:1,messageMode:"public"};
	globalThis.game={i18n,messages,release:{generation:14},user:player,users:{activeGM:gm},socket:{connected:true},
		settings:{get:(_,key)=>userSettings[key]}};
	globalThis.foundry={utils:{escapeHTML:s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;")},applications:{api:{DialogV2:{wait:options=>{
		prompts.push(options);
		assert.ok(dialogs.length,"unexpected prompt");
		return dialogs.shift();
	}}}}};
	globalThis.ui={notifications:{warn:m=>warnings.push(m)}};
	globalThis.document={createElement:()=>({addEventListener(_,fn){this.click=fn;}})};
	globalThis.ChatMessage={getSpeaker:()=>({alias:"Tom & Jerry <Jr>"})};
	globalThis.Roll=class {
		constructor(formula){this.formula=formula;}
		async evaluate(){this.total=dice.shift();return this;}
		async toMessage(data){
			const m={...data,rolls:[this],author:game.user,id:"m"+messages.size,whisper:[],isContentVisible:true};
			messages.set(m.id,m);
			return m;
		}
	};
	const baseline={wounds:Array(11).fill(0),bloodloss:0};
	function makeActor(id,user){
		return {type:"character",uuid:"Actor."+id,name:id,documentName:"Actor",items:[],
			testUserPermission:u=>u===user,get isOwner(){return game.user.isGM || game.user===user;},
			getRollData:()=>({}),system:{_source:{wounds:baseline},attributes:{attack:{current:50},defence:{current:50}},armour:{ar:2}},
			async applyWoundOperation(operation){
				this.items.push(nextWoundRevision(readWoundJournal(this.items,this.uuid,this.system._source.wounds),
					{id:"chat-test-request"+this.items.length,senderId:"gm",operation}));
			}};
	}
	const source=makeActor("a",player),target=makeActor("b",foe);
	target.name="Dombey & Son <Jr>";
	source.system._source.wounds={wounds:[-0.5,...Array(9).fill(1),0],bloodloss:0};
	const item={type:"weapon",id:"sword",name:"Sword",parent:source,system:{kind:"sharp",damage:"3d6",attributes:{attack:"attack"}}};
	source.items.get=()=>item;
	target.items.get=()=>undefined;
	const token={documentName:"Token",uuid:"Scene.s.Token.t",actor:target,name:"Defender"};
	game.user.targets=[{document:token}];
	globalThis.fromUuidSync=uuid=>uuid===token.uuid?token:source;
	const button=m=>{
		let b;
		renderExchange(m,{append:v=>{b=v;}});
		return b;
	};
	dialogs.push({kind:"sharp",route:"hand",mode:"public",situation:"0"});
	await attack(source,item);
	const first=messages.get("m0");
	assert.equal(button(first),undefined);
	game.user=foe;
	dialogs.push({weapon:"",situation:"0"});
	const defend = button(first);
	await defend.click();
	assert.equal(button(first),undefined);
	await defend.click();
	assert.match(warnings.pop(),/first defence/);
	let second=messages.get("m1");
	assert.match(second.flavor,/Result · Hit</);
	assert.match(second.flavor, /Defence against Tom &amp; Jerry &lt;Jr>/);
	assert.equal(button(second),undefined);
	game.user=gm;
	const duplicate = {...second,id:"duplicate"};
	messages.set("duplicate",duplicate);
	assert.equal(button(duplicate),undefined);
	token.actor=source;
	assert.equal(button(second),undefined);
	token.actor=target;
	first.flags.maelstrom.exchange.outcome="criticalsuccess";
	await button(second).click();
	assert.match(warnings.pop(),/Roll or target changed/);
	first.flags.maelstrom.exchange.outcome="forged";
	assert.equal(button(second),undefined,"an unknown outcome is refused before any rules lookup");
	first.flags.maelstrom.exchange.outcome="success";
	target.system.attributes.defence.current=40;
	dialogs.push(false);
	await button(second).click();
	assert.equal(messages.size,3);
	const stale = second;
	dialogs.push({}, {weapon:"",situation:"0"});
	dice.unshift(80);
	await button(stale).click();
	second=Array.from(messages.values()).at(-1);
	assert.equal(second.flags.maelstrom.exchange.replaces,stale.id);
	assert.equal(second.flags.maelstrom.exchange.threshold,40);
	assert.equal(button(stale),undefined);
	const rival={...second,id:"rival"};
	messages.set(rival.id,rival);
	assert.equal(button(rival),undefined);
	const impostor={...second,id:"impostor",author:foe,flags:{maelstrom:{exchange:{
		...second.flags.maelstrom.exchange,replaces:second.id
	}}}};
	messages.set(impostor.id,impostor);
	assert.equal(button(impostor),undefined);
	dialogs.push({}, {formula:"3d6",armour:"2"},{damage:"10",bleed:"1",stun:"0"});
	const write=target.applyWoundOperation;
	for (const [error,expected] of [
		[new WoundOperationError("retryableWrite"),[labels["MAELSTROM.wounds.coordinator.retryableWrite"]]],
		[Object.assign(new WoundOperationError("conflict"),{notified:true}),[]]
	]) {
		const answers=[...dialogs],numbers=[...dice];
		target.applyWoundOperation=async()=>{throw error;};
		await button(second).click();
		assert.deepEqual(warnings.splice(0),expected);
		dialogs.push(...answers);
		dice.push(...numbers);
	}
	target.applyWoundOperation=write;
	const note={dataset:{maxlength:"240"}};
	prompts.at(-1).render(null,{element:{querySelector:()=>({addEventListener(){}}),querySelectorAll:selector=>selector==="input[data-maxlength]"?[note]:[]}});
	assert.equal(note.maxLength,240);
	assert.match(prompts.at(-1).content,/name="note" data-maxlength="240"/);
	await button(second).click();
	assert.deepEqual(warnings,[]);
	assert.equal(prompts.at(-1).window.title, "Apply to Dombey & Son <Jr>");
	assert.match(prompts.at(-2).content, /Dombey &amp; Son &lt;Jr>/);
	const state=readWoundJournal(target.items,target.uuid,baseline).state;
	assert.equal(state.wounds[0],10);
	assert.equal(state.bloodloss,1);
	await button(second).click();
	assert.equal(target.items.length,1);
	assert.match(warnings.pop(),/already recorded/);
	assert.equal(dice.length,0);

	// A failed attack against critical defence offers a free attack.
	// Cancelling before its roll must leave the original outcome retryable.
	const sourceToken={documentName:"Token",uuid:"Scene.s.Token.hero",actor:source,name:"Hero"};
	const shield={...item,id:"shield",parent:target};
	source.getActiveTokens=()=>[sourceToken];
	target.items.get=id=>id==="shield"?shield:undefined;
	globalThis.fromUuidSync=uuid=>[token,sourceToken,source,target].find(d=>d.uuid===uuid);
	game.user.targets=[{document:token}];
	dice.push(71,3,22,12);
	dialogs.push({kind:"sharp",route:"hand",mode:"public",situation:"0"});
	const parent=await attack(source,item);
	dialogs.push({weapon:"",situation:"0"});
	await button(parent).click();
	const defence=Array.from(messages.values()).at(-1);
	const counter={token:sourceToken.uuid,counter:"shield"};
	dialogs.push({},counter,false);
	await button(defence).click();
	assert.equal(target.items.length,1);
	dialogs.push({},counter,{kind:"sharp",route:"hand",situation:"0"});
	await button(defence).click();
	const free=Array.from(messages.values()).at(-1);
	assert.equal(target.items[1].flags.maelstrom.woundJournal.request.operation.counter,free.id);
	const orphan={...free,id:"loser"};
	await button(orphan).click();
	assert.match(warnings.pop(),/no confirmed parent/);
	dialogs.push({}, {formula:"3d6",armour:"2"},{damage:"10",bleed:"1",stun:"0"});
	await button(free).click();
	assert.deepEqual(warnings,[]);
	assert.equal(source.items.length,1);
	assert.equal(source.items[0].flags.maelstrom.woundJournal.state.wounds[0],10);
	assert.equal(dice.length,0);

	// Undoing the parent while the counter's dialogs are open must stop the counter.
	const undo=()=>{
		const {items,uuid}=target, head=readWoundJournal(items,uuid,baseline), last=head.history.last;
		items.push(nextWoundRevision(head,{id:"undo-parent-request",senderId:"gm",operation:{type:"encounter",
			event:"undo:"+last.revision,revision:last.revision,before:head.state,after:last.before,label:"Undo"}}));
	};
	const recorded=source.items.splice(0);
	const wait=foundry.applications.api.DialogV2.wait;
	const countdown=steps=>{foundry.applications.api.DialogV2.wait=async options=>{ if (!--steps) undo(); return wait(options); };};
	dialogs.push({}, {formula:"3d6",armour:"2"},{damage:"10",bleed:"1",stun:"0"});
	dice.push(12);
	countdown(3);
	await button(free).click();
	assert.match(warnings.pop(),/no confirmed parent/);
	assert.equal(source.items.length,0);
	target.items.pop();
	// An undo landing during the write itself is reported.
	foundry.applications.api.DialogV2.wait=wait;
	const record=source.applyWoundOperation;
	source.applyWoundOperation=async function (operation) { await record.call(this,operation); undo(); };
	dialogs.push({}, {formula:"3d6",armour:"2"},{damage:"10",bleed:"1",stun:"0"});
	dice.push(12);
	await button(free).click();
	assert.match(warnings.pop(),/Undo the counterattack on a as well/);
	assert.equal(source.items.length,recorded.length);

	// The card explains a target held at zero.
	target.system.attributes.attack.current=-20;
	target.isOwner || (game.user=gm);
	dice.push(50);
	game.user.targets=[{document:sourceToken}];
	dialogs.push({kind:"sharp",route:"hand",mode:"public",situation:"0"});
	assert.match((await attack(target,shield)).flavor,/rolls use a minimum target of 0/);
});
