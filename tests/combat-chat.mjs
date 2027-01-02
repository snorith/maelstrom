import assert from "node:assert/strict";
import { i18n, labels } from "./helpers/i18n.mjs";
import { test } from "node:test";
import { attack, renderExchange, postRoll, recordExchange, watchExchange, auditExchanges, ledgerChanged, ownershipChanged, correct } from "../module/documents/combat.mjs";
import { dependencyStands } from "../module/wound-service.mjs";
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
	// The GM's record of each attack is covered by its own tests below: here every attack has one.
	const userSettings={characterSheet:1,messageMode:"public",exchangeLedger:{}};
	globalThis.game={i18n,messages,release:{generation:14},user:player,users:{activeGM:gm,get:id=>({gm,player,foe})[id]},socket:{connected:true},
		settings:{get:(_,key)=>userSettings[key],set:async(_,key,value)=>{ userSettings[key]=value; }}};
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
			const user=game.user;
			game.user=gm;
			// The GM's client also stores the record.
			try { recordExchange(m,m.author.id); await new Promise(setImmediate); } finally { game.user=user; }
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
	assert.equal(button(second),undefined,"an attack that no longer matches the GM's record offers nothing");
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
	// A second free-attack card, recorded like the first, is still not the one the parent granted.
	const orphan={...free,id:"loser"};
	messages.set(orphan.id,orphan);
	recordExchange(orphan,orphan.author.id);
	await new Promise(setImmediate);
	await button(orphan).click();
	assert.match(warnings.pop(),/no confirmed parent/);
	messages.delete(orphan.id);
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

// A second exchange, set up like the first, for cards withdrawn after rolling.
let posted=0;
function table() {
	const gm={id:"gm",isGM:true,name:"GM",targets:[]},player={id:"player",name:"Ann"},foe={id:"foe",name:"Bob"};
	const messages=new Map(),warnings=[],dialogs=[],dice=[];
	let stored={},lowest=0;
	// A write a hook refuses returns normally and stores nothing; a failed one throws.
	const store={refused:false,failing:false,errors:[]};
	// The stored histories, as the GM's commit reads them.
	const storage={read:actor=>actor.items};
	globalThis.CONFIG??={};
	CONFIG.Item={documentClass:{database:{get:async(_cls,{parent})=>storage.read(parent)}}};
	// The active GM's client sees every card as it is posted.
	// Its record reaches the other clients through the world setting, a moment later.
	// The write of the record belongs to the GM's client as well, so it finishes before the user changes back.
	const asGM=async fn=>{ const user=game.user; game.user=gm; try { fn(); await new Promise(setImmediate); } finally { game.user=user; } };
	const users=new Map([gm,player,foe].map(u=>[u.id,u]));
	users.activeGM=gm;
	globalThis.game={i18n,messages,release:{generation:14},user:player,users,socket:{connected:true},
		settings:{get:(_,key)=>({characterSheet:1,messageMode:"public",exchangeLedger:stored,exchangeFloor:lowest})[key],
			set:async(_,key,value)=>{
				// A write still on its way to the server.
				await store.slow;
				if (store.failing) throw new Error("The write failed.");
				if (store.refused || (store.floorRefused && key==="exchangeFloor")) return;
				key==="exchangeLedger" ? stored=JSON.parse(JSON.stringify(value)) : lowest=value;
			}}};
	globalThis.foundry={utils:{escapeHTML:String},applications:{api:{DialogV2:{wait:()=>{
		assert.ok(dialogs.length,"unexpected prompt");
		return dialogs.shift();
	}}}}};
	globalThis.ui={notifications:{warn:m=>warnings.push(m),error:m=>store.errors.push(m)}};
	globalThis.document={createElement:()=>({addEventListener(_,fn){this.click=fn;}})};
	globalThis.ChatMessage={getSpeaker:()=>({alias:"x"})};
	globalThis.Roll=class {
		constructor(formula){this.formula=formula;}
		async evaluate(){this.total=dice.shift();return this;}
		async toMessage(data){
			const m={...data,rolls:[this],author:game.user,id:"w"+(++posted),whisper:[],isContentVisible:true,_stats:{createdTime:posted},
				async update(change){ for (const [path,value] of Object.entries(change)) path.split(".").reduce((o,k,i,keys)=>i===keys.length-1?o[k]=value:o[k]??={},m); }};
			messages.set(m.id,m);
			if (!gm.away) await asGM(()=>recordExchange(m,m.author.id));
			return m;
		}
	};
	const baseline={wounds:Array(11).fill(0),bloodloss:0};
	const all=new Map();
	function makeActor(id,user){
		const actor={type:"character",uuid:"Actor."+id,id,name:id,documentName:"Actor",items:[],sent:[],
			testUserPermission:u=>u===user,get isOwner(){return game.user.isGM || game.user===user;},
			getRollData:()=>({}),system:{_source:{wounds:baseline},attributes:{attack:{current:50},defence:{current:50}},armour:{ar:2}},
			getActiveTokens:()=>[actor.token],
			head(){return readWoundJournal(this.items,this.uuid,baseline);},
			async applyWoundOperation(operation,options){
				// The GM's commit refuses a change whose dependency no longer stands.
				this.sent.push(options);
				if (!await dependencyStands(options?.requires)) throw new WoundOperationError("dependencyUndone");
				this.items.push(nextWoundRevision(this.head(),{id:"withdrawn-request-"+id+this.items.length,senderId:"gm",operation}));
			}};
		actor.token={documentName:"Token",uuid:"Scene.s.Token."+id,actor,name:id};
		all.set(actor.uuid,actor); all.set(actor.token.uuid,actor.token);
		return actor;
	}
	const source=makeActor("a",player),target=makeActor("b",foe);
	const weapon=parent=>({type:"weapon",id:"sword",name:"Sword",parent,system:{kind:"sharp",damage:"3d6",attributes:{attack:"attack",defence:"defence"}}});
	for (const actor of [source,target]) { const item=weapon(actor); actor.weapon=item; actor.items.get=()=>item; actor.items.filter=fn=>[item].filter(fn); }
	globalThis.fromUuidSync=uuid=>all.get(uuid);
	globalThis.fromUuid=async uuid=>all.get(uuid);
	const button=m=>{ let b; renderExchange(m,{append:v=>{b=v;}}); return b; };
	const undo=actor=>{
		const head=actor.head(),last=head.history.last;
		actor.items.push(nextWoundRevision(head,{id:"withdrawn-undo-"+actor.id+actor.items.length,senderId:"gm",operation:{type:"encounter",
			event:"undo:"+last.revision,revision:last.revision,before:head.state,after:last.before,label:"Undo"}}));
	};
	return {gm,player,foe,messages,warnings,dialogs,dice,source,target,button,undo,asGM,storage,baseline,store,
		change:(m,changes,userId)=>asGM(()=>watchExchange(m,changes,userId)),
		defend:async(card,die,user)=>{
			game.user=user; dice.push(die); dialogs.push({weapon:"",situation:"0"});
			await button(card).click();
			return Array.from(messages.values()).at(-1);
		},
		last:()=>Array.from(messages.values()).at(-1),
		attack:async()=>{
			game.user=player; game.user.targets=[{document:target.token}];
			dialogs.push({kind:"sharp",route:"hand",mode:"public",situation:"0"});
			return attack(source,source.weapon);
		}};
}

test("a defence deleted, hidden or rewritten after rolling is rolled again only by a GM",async () => {
	const withdrawals={
		deleted:async(t,bad)=>{ t.messages.delete(bad.id); await t.change(bad,null,"foe"); },
		unflagged:async(t,bad)=>{ delete bad.flags.maelstrom.exchange; await t.change(bad,{flags:{maelstrom:{}}},"foe"); },
		repointed:async(t,bad)=>{ bad.flags.maelstrom.exchange.parent="nope"; await t.change(bad,{flags:{maelstrom:{exchange:{parent:"nope"}}}},"foe"); },
		rerolled:async(t,bad)=>{ bad.rolls=[{total:1}]; bad.flags.maelstrom.exchange.outcome="criticalsuccess"; await t.change(bad,{rolls:[]},"foe"); }
	};
	for (const [name,withdrawal] of Object.entries(withdrawals)) {
		const t=table();
		t.dice.push(40);
		const card=await t.attack();
		const bad=await t.defend(card,90,t.foe);
		assert.equal(bad.flags.maelstrom.exchange.outcome,"fail");
		await withdrawal(t,bad);
		assert.match(t.warnings.pop(),/Bob deleted or changed a defence roll for b/,name);
		game.user=t.foe;
		assert.equal(t.button(card),undefined,name+": no second roll for the player");
		// A modified client can still post one. It is never the selected defence.
		const forged={...bad,id:"forged"+(++posted),author:t.foe,rolls:[{total:1}],flags:{maelstrom:{exchange:{stage:"defence",parent:card.id,weapon:"",
			actor:t.target.uuid,outcome:"criticalsuccess",situation:0,threshold:50,edition:1}}}};
		t.messages.set(forged.id,forged);
		await t.asGM(()=>recordExchange(forged,"foe"));
		game.user=t.gm;
		assert.equal(t.button(forged),undefined,name);
		const fresh=await t.defend(card,95,t.gm);
		assert.equal(fresh.author,t.gm);
		assert.ok(t.button(fresh),name+": the GM's roll resolves");
		await t.change(fresh,{whisper:["gm"]},"gm");
		await t.change(fresh,{flags:{"dice-so-nice":{x:1}}},"foe");
		assert.equal(t.warnings.length,0,"a GM's change, or another module's flag, is not a withdrawal");
	}
});

test("only the selected defence counts as withdrawn, and nobody else can withdraw it",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const good=await t.defend(card,3,t.foe);
	// The attacker posts a defence for the target and deletes it, hoping for a GM reroll.
	const planted={id:"planted",author:t.player,rolls:[{total:99}],whisper:[],isContentVisible:true,
		flags:{maelstrom:{exchange:{...good.flags.maelstrom.exchange}}}};
	t.messages.set(planted.id,planted);
	await t.asGM(()=>recordExchange(planted,"player"));
	t.messages.delete(planted.id);
	await t.change(planted,null,"player");
	t.warnings.length=0;
	game.user=t.gm;
	assert.ok(t.button(good),"the real defence still stands");
	// Cards changed while no GM was connected are found when one returns.
	good.rolls=[{total:1}];
	await t.asGM(auditExchanges);
	assert.match(t.warnings.pop(),/1 combat cards were deleted or changed/);
	assert.equal(t.button(good),undefined);
	game.user=t.foe;
	assert.equal(t.button(card),undefined);
});

test("an attack altered or posted again is void, and a deleted parent card cannot block a counterattack",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const reply=await t.defend(card,90,t.foe);
	game.user=t.gm;
	assert.ok(t.button(reply));
	// The attacker conceals the card, which unmatches the defence, then reveals it.
	card.whisper=["gm"];
	await t.change(card,{whisper:["gm"],blind:false},"player");
	card.whisper=[];
	await t.change(card,{whisper:[]},"player");
	assert.match(t.warnings.pop(),/Ann changed an attack card against b/);
	assert.equal(t.warnings.length,0);
	assert.equal(t.button(reply),undefined);
	assert.equal(t.button(card),undefined);
	// Deleted and posted again under the same ID with a better roll.
	t.dice.push(60);
	const second=await t.attack();
	const lost=await t.defend(second,3,t.foe);
	t.messages.delete(second.id);
	await t.change(second,null,"player");
	assert.match(t.warnings.pop(),/Ann deleted an attack card against b/);
	second.rolls=[{total:2}]; second.flags.maelstrom.exchange.outcome="criticalsuccess";
	t.messages.set(second.id,second);
	await t.asGM(()=>recordExchange(second,"player"));
	assert.match(t.warnings.pop(),/Ann changed an attack card against b/);
	game.user=t.gm;
	assert.equal(t.button(lost),undefined);

	// A failed attack against a critical defence grants a free attack.
	t.dice.push(71);
	const parent=await t.attack();
	const defence=await t.defend(parent,3,t.foe);
	game.user=t.gm;
	t.dice.push(22);
	t.dialogs.push({},{token:t.source.token.uuid,counter:"sword"},{kind:"sharp",route:"hand",situation:"0"});
	await t.button(defence).click();
	const free=t.last();
	assert.equal(t.target.head().history.events.has("attack:"+parent.id),true);
	// The original attacker deletes their card to escape the counterattack.
	t.messages.delete(parent.id);
	await t.change(parent,null,"player");
	assert.match(t.warnings.pop(),/Ann deleted an attack card against b/);
	t.dice.push(12);
	t.dialogs.push({},{formula:"3d6",armour:"2"},{damage:"10",bleed:"0",stun:"0"});
	await t.button(free).click();
	assert.deepEqual(t.warnings,[]);
	assert.equal(t.source.head().state.wounds[0],10);
	assert.deepEqual(t.source.sent.at(-1).requires,{actor:t.target.uuid,event:"attack:"+parent.id,counter:free.id});

	// Undo the counterattack, then its parent: Correction must not record the counterattack again.
	t.undo(t.source);
	t.undo(t.target);
	const head=t.source.head();
	await assert.rejects(correct(t.source,head,head.history.last),/no confirmed parent/);
	assert.equal(t.source.head().state.wounds[0],0);
	// A write still waiting from before the parent was undone is refused by the GM's commit.
	assert.equal(await dependencyStands(t.source.sent.at(-1).requires),false);
	assert.equal(await dependencyStands(undefined),true);
	assert.equal(await dependencyStands({actor:t.target.uuid,event:"attack:nothing",counter:free.id}),false);
	// The undo is read from storage, not from this client's copy, which can lag behind it.
	t.storage.read=actor=>actor.items.slice(0,-1);
	assert.equal(await dependencyStands(t.source.sent.at(-1).requires),true,"the same check on a stale copy would pass");
	// A parent history that cannot be read shows no undo: the request waits, and is not refused for good.
	t.storage.read=actor=>actor.items.slice(1);
	await assert.rejects(dependencyStands(t.source.sent.at(-1).requires),{code:"dependencyUnreadable"});
});

test("a second card, a junk card, a card made by update or a flood of cards cannot bring a defence back",async () => {
	const forgedDefence=(t,card,id,extra={})=>({id,author:t.foe,rolls:[{total:1}],whisper:[],isContentVisible:true,...extra,
		flags:{maelstrom:{exchange:{stage:"defence",parent:card.id,weapon:"",actor:t.target.uuid,outcome:"criticalsuccess",situation:0,threshold:50,edition:1}}}});
	const post=async(t,m)=>{ t.messages.set(m.id,m); await t.asGM(()=>recordExchange(m,"foe")); return m; };
	const withdrawn=(t,card,text)=>{
		game.user=t.foe; assert.equal(t.button(card),undefined,text+": no Defend for the player");
		game.user=t.gm; for (const m of t.messages.values()) if (m.flags.maelstrom.exchange?.stage === "defence") assert.equal(t.button(m),undefined,text+": nothing resolves");
	};
	// A junk card that could never be selected comes first; the real roll is still the recorded one.
	let t=table();
	t.dice.push(40);
	let card=await t.attack();
	await post(t,forgedDefence(t,card,"junk"+(++posted),{whisper:["foe"]}));
	let bad=await t.defend(card,90,t.foe);
	// A second eligible card is posted before the bad roll is deleted.
	await post(t,forgedDefence(t,card,"second"+(++posted)));
	t.messages.delete(bad.id);
	await t.change(bad,null,"foe");
	withdrawn(t,card,"a second card");
	// Hundreds of further cards do not push the record out.
	assert.match(t.warnings.pop(),/Bob deleted or changed a defence roll/);
	for (let i=0;i<320;i++) { t.dice.push(50); await t.attack(); }
	withdrawn(t,card,"a flood of cards");

	// An ordinary message turned into the defence is recorded then, so changing it later is noticed.
	t=table();
	t.dice.push(40);
	card=await t.attack();
	const made=forgedDefence(t,card,"made"+(++posted),{rolls:[{total:90}]});
	const exchange=made.flags.maelstrom.exchange;
	made.flags.maelstrom={};
	await post(t,made);
	made.flags.maelstrom.exchange={...exchange,outcome:"fail"};
	await t.change(made,{flags:{maelstrom:{exchange}}},"foe");
	game.user=t.gm;
	assert.ok(t.button(made),"it counts as the defence");
	t.messages.delete(made.id);
	await t.change(made,null,"foe");
	assert.match(t.warnings.pop(),/Bob deleted or changed a defence roll for b/);
	withdrawn(t,card,"a card made by update");

	// A GM clearing the chat log makes one write, not one for each card.
	let writes=0;
	const {set}=game.settings;
	game.settings.set=async(...args)=>{ writes++; return set(...args); };
	const cards=[];
	for (let i=0;i<5;i++) { t.dice.push(50); cards.push(await t.attack()); }
	writes=0;
	await t.asGM(()=>{ for (const m of cards) { t.messages.delete(m.id); watchExchange(m,null,"gm"); } });
	assert.equal(writes,1);
	assert.equal(t.warnings.length,0);
});

test("an attack the GM holds no record of is worth nothing to a player, however the record was lost",async () => {
	// The record is pushed out before the bad roll is deleted, so the deletion itself goes unseen.
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const bad=await t.defend(card,90,t.foe);
	const flood=[];
	for (let i=0;i<320;i++) { t.dice.push(50); flood.push(await t.attack()); }
	t.messages.delete(bad.id);
	await t.change(bad,null,"foe");
	// The flood is deleted too, and a GM's client starts again: the old attack is not learnt as new.
	for (const m of flood) { t.messages.delete(m.id); await t.change(m,null,"player"); }
	t.warnings.length=0;
	await t.asGM(auditExchanges);
	for (const user of [t.foe,t.gm]) { game.user=user; assert.equal(t.button(card),undefined,"a fresh attack is needed"); }

	// Posted while no GM was connected: nothing is offered until a GM's client has recorded it.
	const late=table();
	late.dice.push(40);
	late.gm.away=true;
	const unseen=await late.attack();
	game.user=late.foe;
	assert.equal(late.button(unseen),undefined);
	late.gm.away=false;
	await late.asGM(auditExchanges);
	game.user=late.foe;
	assert.ok(late.button(unseen),"the returning GM records it, and the player can defend");

	// A GM touching a withdrawn defence does not hand the roll back or accept the forged one.
	const g=table();
	g.dice.push(40);
	const attacked=await g.attack();
	const rolled=await g.defend(attacked,90,g.foe);
	rolled.rolls=[{total:1}]; rolled.flags.maelstrom.exchange.outcome="criticalsuccess";
	await g.change(rolled,{rolls:[]},"foe");
	await g.change(rolled,{flags:{other:{x:1}}},"gm");
	game.user=g.gm;
	assert.equal(g.button(rolled),undefined,"the forged roll is not made the record");
	g.messages.delete(rolled.id);
	await g.change(rolled,null,"gm");
	game.user=g.foe;
	assert.equal(g.button(attacked),undefined,"deleting the altered card does not return the roll");

	// Putting the altered card back as it was does not let the player choose between two rolls.
	const two=table();
	two.dice.push(40);
	const struck=await two.attack();
	const first=await two.defend(struck,60,two.foe);
	first.whisper=["foe"];
	await two.change(first,{whisper:["foe"]},"foe");
	const gmRoll=await two.defend(struck,90,two.gm);
	first.whisper=[];
	await two.change(first,{whisper:[]},"foe");
	game.user=two.gm;
	assert.equal(two.button(first),undefined,"the withdrawn roll stays withdrawn");
	assert.ok(two.button(gmRoll));

	// A defence that becomes eligible by a change of audience alone is recorded then.
	const w=table();
	w.dice.push(40);
	const hit=await w.attack();
	const hidden={id:"hidden"+(++posted),author:w.foe,rolls:[{total:90}],whisper:["foe"],isContentVisible:true,
		flags:{maelstrom:{exchange:{stage:"defence",parent:hit.id,weapon:"",actor:w.target.uuid,outcome:"fail",situation:0,threshold:50,edition:1}}}};
	w.messages.set(hidden.id,hidden);
	await w.asGM(()=>recordExchange(hidden,"foe"));
	hidden.whisper=[];
	await w.change(hidden,{whisper:[]},"foe");
	w.messages.delete(hidden.id);
	await w.change(hidden,null,"foe");
	assert.match(w.warnings.pop(),/Bob deleted or changed a defence roll/);
	game.user=w.foe;
	assert.equal(w.button(hit),undefined);
});

test("a card is checked against its record wherever it is used, and old records are never forgotten into new attacks",async () => {
	// This client holds the altered card before the active GM's withdrawal of it has arrived.
	const t=table();
	t.dice.push(40);
	const struck=await t.attack();
	const reply=await t.defend(struck,60,t.foe);
	game.user=t.gm;
	assert.ok(t.button(reply));
	struck.rolls=[{total:1}];
	assert.equal(t.button(reply),undefined,"an altered attack is not resolved by any client");
	game.user=t.foe;
	assert.equal(t.button(struck),undefined);

	// The exchange is first seen with a GM's replacement already made: the replacement is the defence.
	const late=table();
	late.dice.push(40);
	late.gm.away=true;
	const card=await late.attack();
	const exchange={stage:"defence",parent:card.id,weapon:"",actor:late.target.uuid,outcome:"fail",situation:0,threshold:50,edition:1};
	const reply1={id:"old"+(++posted),author:late.foe,rolls:[{total:90}],whisper:[],isContentVisible:true,flags:{maelstrom:{exchange}}};
	const reply2={id:"new"+(++posted),author:late.gm,rolls:[{total:30}],whisper:[],isContentVisible:true,
		flags:{maelstrom:{exchange:{...exchange,outcome:"success",replaces:reply1.id}}}};
	late.messages.set(reply1.id,reply1).set(reply2.id,reply2);
	late.gm.away=false;
	await late.asGM(auditExchanges);
	game.user=late.gm;
	assert.ok(late.button(reply2),"the recorded replacement resolves");
	assert.equal(late.button(reply1),undefined);
	game.user=late.foe;
	assert.equal(late.button(card),undefined,"and the attack does not offer Defend again");

	// More cards than the record of spent attacks holds: the oldest is still not learnt again.
	const f=table();
	f.dice.push(40);
	const old=await f.attack();
	await f.defend(old,90,f.foe);
	for (let i=0;i<2400;i++) { f.dice.push(50); await f.attack(); }
	for (const m of Array.from(f.messages.values())) if (m.flags.maelstrom.exchange.stage === "defence") f.messages.delete(m.id);
	await f.change(old,{flags:{other:{x:1}}},"player");
	await f.asGM(auditExchanges);
	game.user=f.foe;
	assert.equal(f.button(old),undefined,"a forgotten attack does not return with a fresh Defend");
	f.dice.push(40);
	const next=await f.attack();
	game.user=f.foe;
	assert.ok(f.button(next),"new attacks are recorded as before");
});

test("a card is drawn again on every client when its record changes, also by a GM's edit of the card",async () => {
	const t=table();
	t.dice.push(40);
	const struck=await t.attack();
	const drawn=[];
	ui.chat={updateMessage:m=>drawn.push(m.id)};
	document.querySelector=()=>({});
	const stored=()=>game.settings.get(null,"exchangeLedger");
	ledgerChanged(stored());
	assert.deepEqual(drawn,[struck.id],"the Defend button waits for the record");
	ledgerChanged(stored());
	assert.equal(drawn.length,1,"an unchanged record draws nothing");
	// A GM reveals the card. Each client drew it against the old record, and refused it.
	struck.blind=true;
	game.user=t.foe;
	assert.equal(t.button(struck),undefined);
	await t.change(struck,{blind:true},"gm");
	ledgerChanged(stored());
	assert.equal(drawn.length,2,"the card is drawn again once the GM's edit is recorded");
	game.user=t.foe;
	assert.ok(t.button(struck));
});

test("a record that could not be stored is kept and stored later, so a withdrawn defence is not offered again",async t0 => {
	for (const mode of ["refused","failing"]) {
		const t=table();
		t0.mock.method(console,"error",()=>{});
		t.dice.push(40);
		const card=await t.attack();
		t.store[mode]=true;
		const bad=await t.defend(card,90,t.foe);
		assert.equal(game.settings.get(null,"exchangeLedger")[card.id].defence,undefined,mode+": the defence did not reach storage");
		t.messages.delete(bad.id);
		await t.change(bad,null,"foe");
		assert.match(t.warnings.pop(),/Bob deleted or changed a defence roll for b/,mode);
		game.user=t.foe;
		assert.equal(t.button(card),undefined,mode+": no second roll for the player");
		// The next card stores everything that was waiting.
		t.store[mode]=false;
		t.dice.push(50);
		await t.attack();
		const kept=game.settings.get(null,"exchangeLedger")[card.id];
		assert.deepEqual(kept.defence,{id:bad.id,warned:true},mode);
		game.user=t.foe;
		assert.equal(t.button(card),undefined,mode);
	}
});

test("the GM is told when the record keeps failing to store, and it is tried again",async t0 => {
	const t=table();
	t0.mock.method(console,"error",()=>{});
	t0.mock.timers.enable({apis:["setTimeout"]});
	t.store.failing=true;
	t.dice.push(40);
	const card=await t.attack();
	// The retries run on the GM's client.
	game.user=t.gm;
	for (let tries=0; tries<4; tries++) {
		t0.mock.timers.tick(30000);
		for (let turn=0; turn<20; turn++) await Promise.resolve();
	}
	assert.equal(t.store.errors.length,1,"one warning, not one for every attempt");
	assert.match(t.store.errors[0],/could not be stored/);
	t.store.failing=false;
	t0.mock.timers.tick(30000);
	for (let turn=0; turn<20; turn++) await Promise.resolve();
	assert.ok(game.settings.get(null,"exchangeLedger")[card.id],"stored once the write works again");
	t0.mock.timers.reset();
});

test("a recorded defence that no longer qualifies is replaced by a GM, and by nobody else",async () => {
	const cases={
		// A GM hides the defence but not the attack. The GM's edit becomes the record, so the card is intact.
		concealed:async(t,good)=>{ good.whisper=["gm"]; await t.change(good,{whisper:["gm"]},"gm"); },
		// The defender's player no longer owns the character.
		disowned:async t=>{ t.target.testUserPermission=()=>false; }
	};
	for (const [name,change] of Object.entries(cases)) {
		const t=table();
		t.dice.push(40);
		const card=await t.attack();
		const good=await t.defend(card,90,t.foe);
		await change(t,good);
		assert.equal(t.warnings.length,0,name);
		game.user=t.gm;
		assert.equal(t.button(good),undefined,name+": the old defence cannot be resolved");
		if (name==="concealed") {
			game.user=t.foe;
			assert.equal(t.button(card),undefined,name+": the player is not offered a roll that could never count");
		}
		const fresh=await t.defend(card,95,t.gm);
		assert.equal(fresh.author,t.gm,name);
		game.user=t.gm;
		assert.ok(t.button(fresh),name+": the GM's roll resolves");
		assert.equal(t.button(card),undefined,name+": and the attack is defended");
	}
});

test("a correction is refused for an attack that no longer matches its record",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const reply=await t.defend(card,90,t.foe);
	game.user=t.gm;
	t.dice.push(12);
	t.dialogs.push({},{formula:"3d6",armour:"2"},{damage:"10",bleed:"0",stun:"0"});
	await t.button(reply).click();
	assert.equal(t.target.head().state.wounds[0],10);
	t.undo(t.target);
	// The author rewrites the attack after seeing the result.
	card.rolls=[{total:1,formula:"1d100"}];
	await t.change(card,{rolls:[]},"player");
	assert.match(t.warnings.pop(),/Ann changed an attack card against b/);
	game.user=t.gm;
	const head=t.target.head();
	await assert.rejects(correct(t.target,head,head.history.last),/Make a fresh attack/);
	assert.equal(t.dialogs.length,0);
	assert.equal(t.target.head().state.wounds[0],0);
});

test("a GM that stops being the active one does not write its older record over the new one's",async t0 => {
	const t=table();
	t0.mock.method(console,"error",()=>{});
	t0.mock.timers.enable({apis:["setTimeout"]});
	t.dice.push(40);
	const card=await t.attack();
	t.store.failing=true;
	await t.defend(card,90,t.foe);
	// Another GM takes over and stores a newer record while this one's write is still being retried.
	game.user=t.gm;
	game.users.activeGM={id:"other"};
	t.store.failing=false;
	const newer={...game.settings.get(null,"exchangeLedger"),later:{print:"x"}};
	await game.settings.set(null,"exchangeLedger",newer);
	t0.mock.timers.tick(30000);
	for (let turn=0; turn<5; turn++) await Promise.resolve();
	assert.deepEqual(game.settings.get(null,"exchangeLedger"),newer,"the stored record is the new active GM's");
	// Active again, it works from what is stored.
	game.users.activeGM=t.gm;
	await t.change({id:"later"},{blind:true},"gm");
	assert.ok(game.settings.get(null,"exchangeLedger").later,"and does not build on its old copy");
	t0.mock.timers.reset();

	// A withdrawal that never reached storage is not lost with the copy. The player changes the attack,
	// the GM's write fails, the player puts the card back as it was, and another GM takes over for a while.
	const w=table();
	w.dice.push(40);
	const struck=await w.attack();
	const reply=await w.defend(struck,90,w.foe);
	w.store.failing=true;
	struck.rolls=[{total:1}];
	await w.change(struck,{rolls:[]},"player");
	assert.match(w.warnings.pop(),/Ann changed an attack card against b/);
	struck.rolls=[{total:40}];
	game.user=w.gm;
	game.users.activeGM={id:"other"};
	w.store.failing=false;
	ledgerChanged(game.settings.get(null,"exchangeLedger"));
	assert.equal(game.settings.get(null,"exchangeLedger")[struck.id].void,undefined,"the mark never reached storage");
	assert.equal(w.button(reply),undefined,"this window still refuses the attack it saw withdrawn");
	// Active again. Nothing else changes the record, so the audit that runs on taking over must store the mark.
	game.users.activeGM=w.gm;
	await w.asGM(auditExchanges);
	assert.equal(game.settings.get(null,"exchangeLedger")[struck.id].void,true,"and stores the mark once it is the active GM again");
	assert.equal(w.button(reply),undefined);
});

test("attacks older than the audit looks at cannot be learnt later through an update",async () => {
	const t=table();
	t.gm.away=true;
	t.dice.push(40);
	const old=await t.attack();
	for (let i=0;i<310;i++) { t.dice.push(50); await t.attack(); }
	// A world with more attack cards than the audit reads: an upgrade, or a long time with no GM connected.
	t.gm.away=false;
	await t.asGM(auditExchanges);
	assert.equal(game.settings.get(null,"exchangeLedger")[old.id],0,"recorded as spent, by ID");
	assert.ok(game.settings.get(null,"exchangeFloor") < old._stats.createdTime,"no boundary in time is needed, which a tie or a filled-in time could get past");
	await t.change(old,{flags:{other:{x:1}}},"player");
	game.user=t.foe;
	assert.equal(t.button(old),undefined,"an old attack does not become usable by being edited");
	assert.ok(t.button(t.last()),"a recent one was learnt");
	// A card with no creation time from the server, from a world older than Foundry 12, is only learnt as it is posted.
	const bare=table();
	bare.gm.away=true;
	bare.dice.push(40);
	const unstamped=await bare.attack();
	delete unstamped._stats;
	bare.gm.away=false;
	await bare.asGM(auditExchanges);
	await bare.change(unstamped,{flags:{other:{x:1}}},"player");
	game.user=bare.foe;
	assert.equal(bare.button(unstamped),undefined);
	// An attack waiting for a GM that shares its millisecond with an old one is still learnt,
	// and Foundry 14 giving an old card a creation time when it is updated does not bring it back.
	const tie=table();
	tie.gm.away=true;
	tie.dice.push(40);
	const oldest=await tie.attack();
	delete oldest._stats;
	for (let i=0;i<301;i++) { tie.dice.push(50); await tie.attack(); }
	// The second card is also older than the audit reads, and the newest card shares its millisecond.
	const all=Array.from(tie.messages.values());
	all.at(-1)._stats.createdTime=all.at(1)._stats.createdTime;
	tie.gm.away=false;
	await tie.asGM(auditExchanges);
	game.user=tie.foe;
	assert.ok(tie.button(all.at(-1)),"a tie in time costs a waiting attack nothing");
	oldest._stats={createdTime:Date.now()};
	await tie.change(oldest,{flags:{other:{x:1}}},"player");
	game.user=tie.foe;
	assert.equal(tie.button(oldest),undefined);

	// More old attacks than the spent records hold. A player gives a new card an old chat time, so it
	// sorts among the oldest in the log: the audit goes by the server's time, and reads it as the newest.
	const many=table();
	many.gm.away=true;
	for (let i=0;i<2320;i++) { many.dice.push(50); await many.attack(); }
	const cards=Array.from(many.messages.values());
	const fresh=cards.pop(), waiting=cards.at(-1);
	many.messages.clear();
	for (const m of [fresh,...cards]) many.messages.set(m.id,m);
	many.gm.away=false;
	await many.asGM(auditExchanges);
	assert.ok(game.settings.get(null,"exchangeFloor") < waiting._stats.createdTime);
	assert.ok(game.settings.get(null,"exchangeLedger")[fresh.id],"the misplaced card is read as the recent card it is");
	game.user=many.foe;
	assert.ok(many.button(waiting),"an attack waiting for the GM is still learnt");
	// Many cards created later but placed earlier in the log do not push a waiting attack out of what is read.
	const shuffled=table();
	shuffled.gm.away=true;
	shuffled.dice.push(40);
	const early=await shuffled.attack();
	for (let i=0;i<2310;i++) { shuffled.dice.push(50); await shuffled.attack(); }
	const later=Array.from(shuffled.messages.values()).slice(1);
	// The log is in the reverse of the order of creation, newest first, and the oldest card is last.
	shuffled.messages.clear();
	for (const m of [...later.toReversed(),early]) shuffled.messages.set(m.id,m);
	shuffled.gm.away=false;
	await shuffled.asGM(auditExchanges);
	assert.equal(game.settings.get(null,"exchangeLedger")[early.id],undefined,"its place in the log earns an old card nothing");
	assert.ok(game.settings.get(null,"exchangeLedger")[later.at(-1).id]);
	assert.ok(game.settings.get(null,"exchangeFloor") < later.at(-300)._stats.createdTime,"and the boundary stays behind every card that is read");
	// A second audit finds the same record and sends nothing.
	let writes=0;
	const set=game.settings.set;
	game.settings.set=async(...args)=>{ writes++; return set(...args); };
	await many.asGM(auditExchanges);
	assert.equal(writes,0);
});

test("the record is not trimmed in storage before the boundary that replaces what it drops",async t0 => {
	const t=table();
	t0.mock.method(console,"error",()=>{});
	t0.mock.timers.enable({apis:["setTimeout"]});
	t.dice.push(40);
	const old=await t.attack();
	// A hook refuses the boundary, and core returns normally.
	t.store.floorRefused=true;
	for (let i=0;i<2400;i++) { t.dice.push(50); await t.attack(); }
	const stored=game.settings.get(null,"exchangeLedger");
	assert.ok(stored[old.id] !== undefined || game.settings.get(null,"exchangeFloor") >= old._stats.createdTime,
		"storage still says the old attack is known, or holds the boundary that says it was spent");
	t.store.floorRefused=false;
	t.dice.push(50);
	await t.attack();
	assert.ok(game.settings.get(null,"exchangeFloor") >= old._stats.createdTime);
	assert.equal(game.settings.get(null,"exchangeLedger")[old.id],undefined,"the trimmed record follows its boundary");
	t0.mock.timers.reset();
});

test("a GM roll that competed with the recorded defence does not take its place when that defence is withdrawn",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const first=await t.defend(card,90,t.foe);
	// The GM rolled for the same attack a moment later. The player's roll was first and is the defence.
	const rival={...first,id:"rival"+(++posted),author:t.gm,rolls:[{total:3,formula:"1d100"}],
		flags:{maelstrom:{exchange:{...first.flags.maelstrom.exchange,outcome:"criticalsuccess"}}}};
	t.messages.set(rival.id,rival);
	await t.asGM(()=>recordExchange(rival,"gm"));
	game.user=t.gm;
	assert.equal(t.button(rival),undefined);
	assert.ok(t.button(first));
	// The player deletes their roll. The GM is asked for a fresh one: the roll already on the table is not it.
	t.messages.delete(first.id);
	await t.change(first,null,"foe");
	assert.match(t.warnings.pop(),/Bob deleted or changed a defence roll for b/);
	game.user=t.gm;
	assert.equal(t.button(rival),undefined,"the earlier competing roll does not resolve");
	assert.ok(t.button(card),"the attack still asks the GM to defend");
	const fresh=await t.defend(card,95,t.gm);
	assert.equal(fresh.flags.maelstrom.exchange.replaces,first.id,"the GM's new roll names the one it replaces");
	game.user=t.gm;
	assert.ok(t.button(fresh));
	assert.equal(t.button(card),undefined);
});

test("cards on screen are drawn again when a character changes hands",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const reply=await t.defend(card,90,t.foe);
	const plain={id:"plain"};
	t.messages.set(plain.id,plain);
	const drawn=[];
	ui.chat={updateMessage:m=>drawn.push(m.id)};
	document.querySelectorAll=()=>[card,reply,plain,{id:"gone"}].map(m=>({dataset:{messageId:m.id}}));
	ownershipChanged(t.target,{name:"x"});
	assert.deepEqual(drawn,[]);
	// The defender's player loses the character: the attack must offer the GM a defence without a reload.
	t.target.testUserPermission=()=>false;
	ownershipChanged(t.target,{ownership:{foe:0}});
	assert.deepEqual(drawn,[card.id,reply.id]);
	game.user=t.gm;
	assert.ok(t.button(card));
});

test("a deleted attack known only by a withdrawal that was never stored is still reported",async t0 => {
	const t=table();
	t0.mock.method(console,"error",()=>{});
	t0.mock.timers.enable({apis:["setTimeout"]});
	// Nothing reaches storage. The defence is withdrawn, and another GM is the active one for a while.
	t.store.failing=true;
	t.dice.push(40);
	const card=await t.attack();
	const reply=await t.defend(card,90,t.foe);
	t.messages.delete(reply.id);
	await t.change(reply,null,"foe");
	game.user=t.gm;
	game.users.activeGM={id:"other"};
	ledgerChanged(game.settings.get(null,"exchangeLedger"));
	game.users.activeGM=t.gm;
	t.warnings.length=0;
	// The record of the attack is now only the withdrawal mark, with no copy of the card.
	t.messages.delete(card.id);
	await t.change(card,null,"player");
	assert.match(t.warnings.pop(),/Ann deleted an attack card/);
	t0.mock.timers.reset();
});

const defenceCard=(t,attack,total=90)=>({...attack,id:"made"+(++posted),author:t.foe,rolls:[{total}],_stats:{createdTime:++posted},
	flags:{maelstrom:{exchange:{stage:"defence",parent:attack.id,weapon:"",actor:t.target.uuid,outcome:"fail",situation:0,threshold:50,edition:1}}}});
test("a defence is recorded while its attack cannot be resolved, so it cannot be deleted and rolled again",async () => {
	const breaks={
		formula:t=>{ t.source.weapon.system.damage="1d4"; return ()=>{ t.source.weapon.system.damage="3d6"; }; },
		ownership:t=>{ const owns=t.source.testUserPermission; t.source.testUserPermission=()=>false; return ()=>{ t.source.testUserPermission=owns; }; }
	};
	for (const [name,broken] of Object.entries(breaks)) {
		const t=table();
		t.dice.push(40);
		const card=await t.attack();
		// The attacker makes the attack unresolvable while the defender's prompt is open, and mends it after.
		const mend=broken(t);
		const bad=defenceCard(t,card);
		t.messages.set(bad.id,bad);
		await t.asGM(()=>recordExchange(bad,"foe"));
		mend();
		assert.equal(game.settings.get(null,"exchangeLedger")[card.id].defence?.id,bad.id,name+": the defence is recorded");
		t.messages.delete(bad.id);
		await t.change(bad,null,"foe");
		assert.match(t.warnings.pop() ?? "",/Bob deleted or changed a defence roll for b/,name);
		game.user=t.foe;
		assert.equal(t.button(card),undefined,name+": no second roll for the player");
	}
});
test("a record write still on its way is not overtaken by a later change that matches what is stored",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	// The write that records the defence is slow. A GM deletes the defence before it lands.
	const slow=Promise.withResolvers();
	t.store.slow=slow.promise;
	const reply=defenceCard(t,card);
	t.messages.set(reply.id,reply);
	await t.asGM(()=>recordExchange(reply,"foe"));
	assert.equal(game.settings.get(null,"exchangeLedger")[card.id].defence,undefined,"the write has not landed");
	t.messages.delete(reply.id);
	await t.change(reply,null,"gm");
	// The writes belong to the GM's client.
	game.user=t.gm;
	slow.resolve();
	t.store.slow=undefined;
	for (let i=0;i<5;i++) await new Promise(setImmediate);
	assert.equal(game.settings.get(null,"exchangeLedger")[card.id].defence,undefined,"the deleted defence is not left in the stored record");
	game.user=t.foe;
	assert.ok(t.button(card),"the player can defend again");
});
test("an attack posted again under its old ID is void even after its record was forgotten",async t0 => {
	const t=table();
	t0.mock.method(console,"error",()=>{});
	t.dice.push(90);
	const old=await t.attack();
	for (let i=0;i<2400;i++) { t.dice.push(50); await t.attack(); }
	assert.equal(game.settings.get(null,"exchangeLedger")[old.id],undefined,"the record of the old attack is forgotten");
	// Deleted and created again with the same ID and a better roll: the server gives it a new creation time.
	t.messages.delete(old.id);
	await t.change(old,null,"player");
	t.warnings.length=0;
	const again={...old,rolls:[{total:1}],_stats:{createdTime:++posted}};
	t.messages.set(again.id,again);
	await t.asGM(()=>recordExchange(again,"player",{keepId:true}));
	assert.match(t.warnings.pop() ?? "",/Ann/);
	game.user=t.foe;
	assert.equal(t.button(again),undefined,"the reposted attack cannot be defended");
	assert.equal(game.settings.get(null,"exchangeLedger")[old.id]?.void,true);
	// A GM may post a card under a chosen ID.
	const byGM={...old,id:"restored",author:t.gm,_stats:{createdTime:++posted}};
	t.source.testUserPermission=()=>true;
	t.messages.set(byGM.id,byGM);
	await t.asGM(()=>recordExchange(byGM,"gm",{keepId:true}));
	assert.equal(t.warnings.length,0);
});
test("the cards of a record that became spent are drawn again, once, and lose their buttons",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const reply=await t.defend(card,90,t.foe);
	const drawn=[];
	ui.chat={updateMessage:m=>drawn.push(m.id)};
	document.querySelector=()=>({});
	const stored=game.settings.get(null,"exchangeLedger");
	ledgerChanged(stored);
	drawn.length=0;
	ledgerChanged({...stored,[card.id]:0});
	assert.deepEqual(drawn.sort(),[card.id,reply.id].sort());
	ledgerChanged({...stored,[card.id]:0});
	ledgerChanged({});
	assert.equal(drawn.length,2,"a spent or forgotten record is not drawn again");
});
test("an attack whose record never reached storage keeps its withdrawn defence for the GM across a handover",async t0 => {
	const t=table();
	t0.mock.method(console,"error",()=>{});
	t0.mock.timers.enable({apis:["setTimeout"]});
	t.store.failing=true;
	t.dice.push(40);
	const card=await t.attack();
	const reply=await t.defend(card,90,t.foe);
	t.messages.delete(reply.id);
	await t.change(reply,null,"foe");
	// Another GM is the active one for a while, and this window drops its copy of the record.
	game.user=t.gm;
	game.users.activeGM={id:"other"};
	ledgerChanged(game.settings.get(null,"exchangeLedger"));
	game.users.activeGM=t.gm;
	t.warnings.length=0;
	// The attack is as it was posted: it is not void, and the GM can roll the withdrawn defence again.
	game.user=t.foe;
	assert.equal(t.button(card),undefined,"no second roll for the player");
	game.user=t.gm;
	assert.ok(t.button(card),"the GM can roll the defence");
	await t.asGM(()=>auditExchanges());
	assert.equal(t.warnings.length,0,"the unchanged attack is not reported as changed");
	game.user=t.gm;
	assert.ok(t.button(card));
	t0.mock.timers.reset();
});
test("a GM's replacement counts wherever it stands in the chat log",async () => {
	const t=table();
	t.dice.push(40);
	const card=await t.attack();
	const bad=await t.defend(card,90,t.foe);
	t.messages.delete(bad.id);
	await t.change(bad,null,"foe");
	const first=await t.defend(card,95,t.gm);
	assert.equal(first.flags.maelstrom.exchange.replaces,bad.id);
	// A second GM roll replaces the first, and carries an earlier time: it stands before it in the log.
	const second={...first,id:"second"+(++posted),flags:{maelstrom:{exchange:{...first.flags.maelstrom.exchange,replaces:first.id}}}};
	t.messages.delete(first.id);
	t.messages.set(second.id,second);
	t.messages.set(first.id,first);
	game.user=t.gm;
	assert.ok(t.button(second),"the later replacement is the selected defence");
	assert.equal(t.button(first),undefined,"the roll it replaced is not");
});
test("a message posted under a chosen ID cannot be made a usable attack by an update",async () => {
	const t=table();
	t.dice.push(40);
	const real=await t.attack();
	// An ordinary message under an ID the player chose, then given the flags and roll of an attack.
	const plain={id:"chosen"+(++posted),author:t.player,whisper:[],isContentVisible:true,rolls:[],_stats:{createdTime:++posted}};
	t.messages.set(plain.id,plain);
	await t.asGM(()=>recordExchange(plain,"player",{keepId:true}));
	plain.flags=structuredClone(real.flags);
	plain.rolls=[{total:1}];
	await t.change(plain,{flags:plain.flags},"player");
	assert.match(t.warnings.pop() ?? "",/Ann/);
	game.user=t.foe;
	assert.equal(t.button(plain),undefined,"it cannot be defended");
	// The same update of a message the server gave its ID is an attack like any other.
	const other={id:"given"+(++posted),author:t.player,whisper:[],isContentVisible:true,rolls:[{total:40}],_stats:{createdTime:++posted}};
	t.messages.set(other.id,other);
	await t.asGM(()=>recordExchange(other,"player",{}));
	other.flags=structuredClone(real.flags);
	await t.change(other,{flags:other.flags},"player");
	game.user=t.foe;
	assert.ok(t.button(other));
});
test("a defence withdrawn from one attack cannot be pointed at another",async () => {
	const t=table();
	t.dice.push(40);
	const first=await t.attack();
	t.dice.push(40);
	const second=await t.attack();
	const bad=await t.defend(first,90,t.foe);
	// Its author points it at the second attack.
	bad.flags.maelstrom.exchange.parent=second.id;
	await t.change(bad,{flags:{maelstrom:{exchange:{parent:second.id}}}},"foe");
	assert.match(t.warnings.pop() ?? "",/Bob deleted or changed a defence roll for b/);
	game.user=t.gm;
	assert.equal(t.button(bad),undefined,"the card is no defence of the second attack");
	assert.equal(game.settings.get(null,"exchangeLedger")[second.id].defence,undefined);
	// The second attack was never defended: its defender still can.
	game.user=t.foe;
	assert.ok(t.button(second));
	assert.equal(t.button(first),undefined,"and gets no second roll against the first");
});
