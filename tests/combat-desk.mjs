import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import vm from "node:vm";

// Exercise the installed core's button and content parsing against a narrow
// Application stub. Browser layout and event dispatch still require a world.
const app = process.env.FOUNDRY_APP_PATH;
const source = await readFile(resolve(app,"client/applications/api/dialog.mjs"),"utf8");
const escapeHTML = text => String(text).replaceAll("<","&lt;");
globalThis.foundry = {utils:{mergeObject:Object.assign,escapeHTML,cleanHTML:String,getType:()=> "string"},
	data:{fields:{}},abstract:{TypeDataModel:class {}},applications:{api:{},instances:new Map()}};
class Shell {
	constructor(opts) {this.options=this._initializeApplicationOptions(opts);}
	_initializeApplicationOptions(opts) {
		const defaults=this.constructor.DEFAULT_OPTIONS;
		return {...defaults,...opts,actions:{...defaults.actions}};
	}
	async _prepareContext(){return {};}
	_renderButtons(){return "";}
	async _onRender(){}
	async render(){this.rendered=true;this.markup=(await this._renderHTML({},{})).innerHTML;}
}
const start=source.indexOf("_initializeApplicationOptions(options) {");
assert.notEqual(start,-1);
const method=source.slice(start,source.indexOf("\n  }",start)+4);
foundry.applications.api.DialogV2=vm.runInNewContext("(class Dialog extends Shell { static DEFAULT_OPTIONS = {}; "+method+" })",{Shell,foundry,HTMLElement:class {}});
globalThis.game={user:{isGM:true},users:{activeGM:{}},socket:{connected:true},
	i18n:{localize:s=>s,format:s=>s}};
globalThis.document={createElement:()=>({addEventListener(){}})};
globalThis.ui={notifications:{error:assert.fail}};
const {openCombat}=await import("../module/apps/combat-desk.mjs");

test("desk opens with valid dialog options, escaped weapon actions and GM controls",async()=>{
	const actor={isOwner:true,documentName:"Actor",type:"character",name:"Hero",uuid:"Actor.test",
		system:{hp:{value:1,max:10,wounds:9},wounds:{wounds:Array(11).fill(0)}},
		items:[{type:"weapon",id:"item",name:"<weapon>",system:{damage:"1d6"}}]};
	const desk=await openCombat(actor);
	assert.match(desk.markup,/&lt;weapon>/);
	const {MANAGE_ACTIONS,manage}=await import("../module/apps/recovery.mjs");
	const actions=Array.from(desk.markup.matchAll(/data-manage-action="(\w+)"/g),m=>m[1]);
	assert.deepEqual(actions,["history","undo","bandage","injury","downtime","round","correction"]);
	for (const action of actions) assert.equal(typeof MANAGE_ACTIONS[action].run,"function");
	assert.equal(await manage(actor,"constructor"),undefined);
	assert.ok(Object.keys(desk.options.buttons).length);
	for(const [,action]of desk.markup.matchAll(/data-action="(\w+)"/g))assert.equal(typeof desk.options.actions[action],"function");
	game.user.isGM=false;
	await desk.render();
	assert.doesNotMatch(desk.markup,/data-manage-action/);
	actor.isOwner=false;
	assert.equal(await openCombat(actor),undefined);
});

test("desk controls recover when the GM connection returns",async()=>{
	const hooks={};
	globalThis.Hooks={on:(name,fn)=>{hooks[name]=fn;return name;},off(){}};
	const actor={isOwner:true,documentName:"Actor",type:"character",name:"Hero",uuid:"Actor.reconnect",
		system:{hp:{value:1,max:10,wounds:9},wounds:{wounds:[3,...Array(10).fill(0)]}},items:[]};
	const healDisabled=desk=>/data-action="healWounds"[^>]*disabled/.test(desk.markup);
	game.users.activeGM=null;
	const desk=await openCombat(actor);
	await desk._onRender({},{});
	assert.ok(healDisabled(desk));
	game.users.activeGM={};
	hooks.maelstromWoundStatus({uuid:"Actor.other"});
	await new Promise(setImmediate);
	assert.ok(healDisabled(desk));
	hooks.maelstromWoundStatus(null);
	await new Promise(setImmediate);
	assert.ok(!healDisabled(desk));
});
