// Uses an installed Foundry v14 copy for the data model; roll flows run against stubs.
// FOUNDRY_APP_PATH=/path/to/resources/app node --test tests/ability-rolls.mjs
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const app = process.env.FOUNDRY_APP_PATH;
if (!app) throw new Error("Set FOUNDRY_APP_PATH to your Foundry v14 resources/app directory.");
const core = (path) => import(pathToFileURL(resolve(app, path)));
Object.defineProperty(Array.prototype, "filterJoin", { value(separator) { return this.filter(Boolean).join(separator); } });
const fields = await core("common/data/fields.mjs");
const { default: TypeDataModel } = await core("common/abstract/type-data.mjs");
const { default: DataModel } = await core("common/abstract/data.mjs");
const utils = await core("common/utils/_module.mjs");

const warnings = [];
const errors = [];
const messages = [];
const dialogs = [];
const rolled = [];
let rollQueue = [];
let dialogAnswers = [];
let settings;

class FakeRoll {
	constructor(formula) { this.formula = formula; }
	static validate() { return true; }
	async evaluate(options) {
		this.evaluation = options;
		if (this.formula.includes("BAD")) throw new Error("bad formula");
		this.total = rollQueue.shift() ?? 50;
		rolled.push(this.formula);
		return this;
	}
	async toMessage(data, options) { messages.push({ data, options, evaluation:this.evaluation }); }
}
globalThis.foundry = {
	data: { fields }, abstract: { TypeDataModel, DataModel }, utils,
	applications: { api: { DialogV2: { async wait(config) { dialogs.push(config); return dialogAnswers.shift() ?? null; } } } }
};
globalThis.CONFIG = { ChatMessage: { modes: { public: { label: "P" }, gm: { label: "G" }, blind: { label: "B" }, self: { label: "S" } } } };
globalThis.Roll = FakeRoll;
globalThis.ChatMessage = { getSpeaker: ({ actor }) => ({ actor: actor.uuid }) };
globalThis.ui = { notifications: { warn: (m) => warnings.push(m), error: (m) => errors.push(m) } };
globalThis.Actor = class { constructor() { this.items = new Map(); } getRollData() { return {}; } };
globalThis.game = {
	release: { generation: 14 },
	i18n: {
		localize: (key) => key,
		format: (key, data = {}) => key + ":" + JSON.stringify(data)
	},
	settings: { get: (ns, key) => settings[ns + "." + key] }
};

const { AbilityData } = await import("../module/data/ability-data.mjs");
const { CharacterData } = await import("../module/data/character-data.mjs");
const rules = await import("../module/rolls.mjs");
const adapter = await import("../module/ability-rolls.mjs");
const { rollOutcome } = rules;
const { getRollModifiers, readRollForm } = await import("../module/apps/modifiers-dialog.mjs");
const { MaelstromActor } = await import("../module/documents/actor.mjs");

beforeEach(() => {
	warnings.length = errors.length = messages.length = dialogs.length = rolled.length = 0;
	rollQueue = [];
	dialogAnswers = [];
	globalThis.game.release.generation = 14;
	settings = { "maelstrom.characterSheet": 1, "maelstrom.rollPresets": rules.DEFAULT_PRESET_TEXT, "core.messageMode": "public" };
});

function makeActor({ penalty = null, encounter } = {}) {
	const actor = new MaelstromActor();
	actor.type = "character";
	actor.uuid = "Actor.abc123";
	actor.isOwner = true;
	actor.system = new CharacterData({
		attributes: { attack: { orig: 50 }, knowledge: { orig: 60 }, will: { orig: 40 } },
		armour: { penalty },
		characteristics: { characteristic1: "Brave" }
	});
	actor.system.prepareDerivedData();
	if (encounter) actor.system.encounter = encounter;
	return actor;
}

function addAbility(actor, id, source) {
	const item = { id, type: "ability", name: "Lore", parent: actor, system: new AbilityData(source) };
	actor.items.set(id, item);
	return item;
}

/* -------------------------------------------- */

test("rank parsing: Roman I-V or short whole numbers, everything else is zero", () => {
	for (const [text, rank] of [["I", 1], ["iii", 3], [" V ", 5], ["4", 4], ["12", 12], ["VI", 0], ["", 0],
		["2.5", 0], ["-1", 0], ["III+", 0], ["100", 0], ["1+1", 0], [null, 0], ["rank 2", 0]]) {
		assert.equal(rules.rankBonus(text, 1).rank, rank, String(text));
	}
	assert.deepEqual(rules.rankBonus("III", 5), { rank: 3, perRank: 5, bonus: 15 });
	assert.equal(rules.rankBonus("III", null).bonus, 0);
});

test("presets: parsed, bounded, defaults only when text is invalid", () => {
	assert.deepEqual(rules.parsePresets("Easy: +20; Hard: -20\nWith: colon: 5"), [
		{ label: "Easy", value: 20 }, { label: "Hard", value: -20 }, { label: "With: colon", value: 5 }]);
	assert.deepEqual(rules.parsePresets(""), []);
	assert.equal(rules.parsePresets("nonsense; Big: +999").length, 4); // defaults
	assert.equal(rules.parsePresets(Array.from({ length: 30 }, (_, i) => "P" + i + ": 1").join(";")).length, 12);
	assert.equal(rules.parsePresets("A".repeat(100) + ": 5")[0].label.length, 40);
});

test("named terms floor at zero and drop zero modifiers", () => {
	const stacked = rules.stackNamedTerms({ label: "Attack", value: 20 },
		[{ label: "Armour", value: -30 }, { label: "None", value: 0 }, { label: "Bad", value: NaN }]);
	assert.deepEqual(stacked.terms.map((t) => t.label), ["Attack", "Armour"]);
	assert.equal(stacked.raw, -10);
	assert.equal(stacked.total, 0);
	assert.match(adapter.renderTermsHTML({ terms: [{ label: '<b>"x"</b>', value: 5 }] }), /&lt;b&gt;&quot;x&quot;&lt;\/b&gt;/);
});

test("d100 boundaries preserve critical success, the 90 cutoff and automatic failure", () => {
	for (const [target, roll, expected] of [
		[0,1,"fail"], [49,4,"criticalsuccess"], [49,5,"success"], [49,50,"fail"],
		[90,96,"criticalfail"], [91,96,"fail"], [100,95,"success"], [1000,96,"fail"]
	]) assert.equal(rollOutcome(roll,target),expected);
});

test("preview matches d100 outcomes for targets 0 through 130", () => {
	for (let target = 0; target <= 130; target++) {
		const bands = rules.rollBands(target);
		for (let roll = 1; roll <= 100; roll++) {
			const expected = rollOutcome(roll, target);
			const predicted = roll >= bands.failFrom ? (bands.criticalFail ? "criticalfail" : "fail")
				: roll <= bands.critical ? "criticalsuccess" : roll <= bands.success ? "success" : "fail";
			assert.equal(predicted, expected, "roll " + roll + " target " + target);
		}
	}
});

test("visibility modes cover public, gm, blind and self on both cores", () => {
	assert.deepEqual(adapter.rollModeOptions().map((o) => o.id), ["public", "gm", "blind", "self"]);
	assert.deepEqual(adapter.messageModeOption("blindroll"), { messageMode: "blind" });
	assert.equal(adapter.normalizeRollMode("bogus"), "public");
	game.release.generation = 13;
	assert.deepEqual(adapter.rollModeOptions().map((o) => o.id), ["publicroll", "gmroll", "blindroll", "selfroll"]);
	assert.deepEqual(adapter.messageModeOption("self"), { rollMode: "selfroll" });
	settings["core.rollMode"] = "gmroll";
	assert.equal(adapter.defaultRollMode(), "gmroll");
});

test("hotbar commands embed only validated ids and run through fromUuid", async () => {
	assert.equal(adapter.buildHotbarCommand({ kind: "ability", uuid: 'Actor.x"); evil(); ("', key: "abc" }), null);
	assert.equal(adapter.buildHotbarCommand({ kind: "ability", uuid: "Actor.x", key: "a;b" }), null);
	assert.equal(adapter.buildHotbarCommand({ kind: "other", uuid: "Actor.x", key: "ab" }), null);
	const calls = [];
	const target = { documentName: "Actor", rollAbility: (...args) => calls.push(args) };
	const command = adapter.buildHotbarCommand({ kind: "ability", uuid: "Scene.s1.Token.t1.Actor.a1", key: "item1" });
	const AsyncFunction = (async () => {}).constructor;
	await new AsyncFunction("fromUuid", "ui", "game", command)(async (uuid) => (calls.push(uuid), target), ui, { keyboard: { isModifierActive: (key) => key === "Shift" } });
	assert.deepEqual(calls, ["Scene.s1.Token.t1.Actor.a1", ["item1", { quick: true }]]);
	const missing = new AsyncFunction("fromUuid", "ui", command);
	await missing(async () => null, ui);
	assert.equal(warnings.length, 1);
});

test("registerAbilityRolls registers the setting and a hotbar hook that claims only its drops", async () => {
	const registered = [];
	let hook;
	globalThis.Hooks = { on: (name, fn) => { if (name === "hotbarDrop") hook = fn; } };
	game.settings.register = (ns, key, config) => registered.push([ns, key, config.default]);
	adapter.registerAbilityRolls();
	assert.deepEqual(registered, [["maelstrom", "rollPresets", rules.DEFAULT_PRESET_TEXT]]);
	assert.equal(hook({}, { type: "Macro", uuid: "Macro.x" }, 1), undefined);
	assert.equal(hook({}, { type: "Item", uuid: "Actor.a.Item.b" }, 1), undefined); // unresolvable: core decides
	globalThis.fromUuidSync = (_, { strict = true } = {}) => { // core throws for items inside compendium actors
		if (strict) throw new Error("cannot be retrieved synchronously");
		return null;
	};
	assert.equal(hook({}, { type: "Item", uuid: "Compendium.world.pack.Actor.a.Item.b" }, 1), undefined);
	globalThis.fromUuidSync = () => ({ type: "weapon", parent: { documentName: "Actor" } });
	assert.equal(hook({}, { type: "Item", uuid: "Actor.a.Item.b" }, 1), undefined);
	globalThis.fromUuidSync = () => ({ type: "ability", id: "b", parent: { documentName: "Actor", uuid: "Actor.a" } });
	const created = []; const assigned = [];
	globalThis.Macro = { create: async (data) => (created.push(data), { id: "m1" }) };
	game.macros = { find: () => null };
	game.user = { assignHotbarMacro: async (macro, slot) => assigned.push([macro.id, slot]) };
	globalThis.fromUuid = async () => ({ documentName: "Actor", name: "A", items: new Map([["b", { name: "Lore" }]]), system: {} });
	assert.equal(hook({ locked: true }, { type: "Item", uuid: "Actor.a.Item.b" }, 1), undefined);
	assert.equal(hook({}, { type: "Item", uuid: "Actor.a.Item.b" }, 1), false);
	assert.equal(hook({}, { type: adapter.CHECK_DRAG_TYPE, kind: "attribute", uuid: "Actor.a", key: "will" }, 1), false);
	await new Promise((r) => setImmediate(r));
	assert.equal(created[0].name, "A: Lore");
	assert.equal(created[0].flags.maelstrom.hotbar, "ability|Actor.a|b");
	assert.match(created[0].command, /fromUuid\("Actor\.a"\)[\s\S]*rollAbility\("b"/);
	assert.deepEqual(assigned[0], ["m1", 1]);
	assert.equal(created.length, 2); // attribute drop also created a macro
	delete globalThis.Macro;
	delete globalThis.Hooks; delete globalThis.fromUuidSync; delete globalThis.fromUuid;
});

test("a hotbar drop never reuses a macro someone else wrote, or one whose script differs", async () => {
	let hook;
	globalThis.Hooks = { on: (name, fn) => { if (name === "hotbarDrop") hook = fn; } };
	game.settings.register = () => {};
	adapter.registerAbilityRolls();
	const spec = { kind: "attribute", uuid: "Actor.a", key: "will" };
	const flag = adapter.hotbarKey(spec), command = adapter.buildHotbarCommand(spec);
	const macro = (id, author, script = command, type = "script") => ({ id, type, command: script, author: { id: author },
		isOwner: true, getFlag: (scope, key) => scope === "maelstrom" && key === "hotbar" ? flag : undefined });
	const created = []; const assigned = [];
	globalThis.Macro = { create: async (data) => (created.push(data), { id: "new" }) };
	game.user = { id: "gm", assignHotbarMacro: async (found, slot) => assigned.push(found.id) };
	globalThis.fromUuid = async () => ({ documentName: "Actor", name: "A", items: new Map(), system: {} });
	const drop = async (macros) => {
		game.macros = macros;
		hook({}, { type: adapter.CHECK_DRAG_TYPE, ...spec }, 1);
		await new Promise((r) => setImmediate(r));
		return assigned.pop();
	};
	// A GM owns every macro, so ownership alone would hand them a player's script.
	assert.equal(await drop([macro("planted", "player", "game.users.forEach(u => u.delete())")]), "new");
	assert.equal(await drop([macro("copied", "player")]), "new");
	assert.equal(await drop([macro("edited", "gm", command + "\nevil()")]), "new");
	assert.equal(await drop([macro("chat", "gm", command, "chat")]), "new");
	assert.equal(created.length, 4);
	assert.equal(await drop([macro("planted", "player", "evil()"), macro("mine", "gm")]), "mine");
	assert.equal(created.length, 4);
	delete globalThis.Macro; delete globalThis.Hooks; delete globalThis.fromUuid;
});

/* -------------------------------------------- */

test("ability model: legacy abilities default to no roll and bad values are repaired", () => {
	const legacy = new AbilityData({ rank: "II", benefit: "+5", notes: "" });
	assert.deepEqual(legacy.check.toObject?.() ?? legacy.check, { mode: "none", attribute: "", rankBonus: 0, modifier: 0, formula: "" });
	assert.equal(legacy.rank, "II");
	const repaired = AbilityData.migrateData({ check: { mode: "bogus", attribute: "luck", rankBonus: "", modifier: "" } });
	assert.deepEqual(repaired.check, { mode: "none", attribute: "", rankBonus: null, modifier: null });
	assert.deepEqual(AbilityData.migrateData({ rank: "I" }), { rank: "I" }); // absent keys untouched
	const again = AbilityData.migrateData(structuredClone(repaired));
	assert.deepEqual(again.check, repaired.check); // idempotent
	const valid = new AbilityData({ check: { mode: "attribute", attribute: "knowledge", rankBonus: 5, modifier: 2 } });
	assert.equal(valid.check.attribute, "knowledge");
});

/* -------------------------------------------- */

test("dialog: cancel, preset replaces modifier, preview shows named terms", async () => {
	dialogAnswers = [null];
	assert.deepEqual(await getRollModifiers(0), { cancelled: true });
	dialogAnswers = ["cancel"];
	assert.deepEqual(await getRollModifiers(0), { cancelled: true });

	dialogAnswers = [{ modifier: 10, preset: "Easy", rollMode: "blind" }];
	const result = await getRollModifiers(0, { describe: () => ({ base: { label: "Attack", value: 50 }, modifiers: [] }) });
	assert.deepEqual(result, { cancelled: false, modifier: 10, preset: "Easy", rollMode: "blind" });

	// Drive the render callback with minimal fake controls.
	const listeners = {};
	const control = (name, value) => ({ name, value, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, select() {} });
	const modifier = control("modifier", "0"); const preset = control("preset", "");
	const preview = { innerHTML: "" };
	const form = { querySelector: (sel) => sel.includes("modifier") ? modifier : sel.includes("preset") ? preset : sel.includes("preview") ? preview : null };
	const config = dialogs.at(-1);
	assert.equal(config.rejectClose, false);
	config.render({}, { element: { querySelector: () => form } });
	assert.match(preview.innerHTML, /Attack<\/span> <span class="term-value">50/);
	preset.value = "1"; preset.listeners.change();
	assert.equal(modifier.value, 20); // second default preset: Easy +20
	assert.match(preview.innerHTML, /Easy<\/span> <span class="term-value">\+20/);
	assert.match(preview.innerHTML, /preview.target:{&quot;target&quot;:70}/);
	modifier.value = "7"; modifier.listeners.input();
	assert.equal(preset.value, ""); // hand edit leaves the preset
	assert.match(preview.innerHTML, /MAELSTROM.check.term.situation/);

	const readback = readRollForm({ modifier: { value: "1e1" }, preset: { value: "1" }, rollMode: { value: "selfroll" } },
		rules.parsePresets(rules.DEFAULT_PRESET_TEXT), adapter.rollModeOptions());
	assert.deepEqual(readback, { modifier: 10, preset: "", rollMode: "self" }); // 10 does not match Easy (+20)
});

/* -------------------------------------------- */

function values(message) {
	return [...message.data.flavor.matchAll(/class="term-value">([^<]+)</g)].map(match => Number(match[1]));
}

function assertCard(message, target, outcome) {
	assert.ok(message.data.flavor.includes('modified:{&quot;value&quot;:' + target + '}'));
	if (outcome) assert.ok(message.data.flavor.includes('maelstrom-roll-outcome-' + outcome + '"'));
	assert.equal(message.data.flags, undefined);
}

test("attribute roll: quick, named terms, armour, conditions, visibility, chat card", async () => {
	const actor = makeActor({ penalty: -10, encounter: { conditions: [{ attribute: "all", modifier: -5 }] } });
	rollQueue = [30];
	await actor.rollAttribute("attack", { modifiers: [{ label: "Sword AS", value: 10 }], itemName: "Sword", quick: true });
	assert.equal(dialogs.length, 0);
	const { data, options } = messages[0];
	assert.deepEqual(values(messages[0]), [50,-10,-5,10]);
	for (const label of ["MAELSTROM.attribute.name.attack","MAELSTROM.check.term.armour","MAELSTROM.check.term.conditions","Sword AS"]) {
		assert.ok(data.flavor.includes(label));
	}
	assertCard(messages[0],45,"success");
	assert.deepEqual(options, { messageMode: "public" });
	assert.match(data.flavor, /maelstrom-roll-terms/);
	assert.match(data.flavor, /maelstrom-roll-outcome-success/);

	// Non-physical attribute ignores armour; each visibility mode reaches toMessage.
	for (const mode of ["public", "gm", "blind", "self"]) {
		settings["core.messageMode"] = mode;
		await actor.rollAttribute("knowledge", { quick: true });
		assert.deepEqual(messages.at(-1).options, { messageMode: mode });
	}
	// Armour is physical-only; the "all" condition still applies.
	assert.deepEqual(values(messages.at(-1)), [60, -5]);
});

test("attribute roll: dialog result applies preset and visibility; cancel rolls nothing", async () => {
	const actor = makeActor();
	dialogAnswers = [{ modifier: -20, preset: "Hard", rollMode: "gm" }];
	rollQueue = [96];
	await actor.rollAttribute("attack", { modifiers: [5] });
	assert.deepEqual(values(messages[0]),[50,5,-20]);
	assert.match(messages[0].data.flavor,/Hard/);
	assertCard(messages[0],35,"criticalfail");
	assert.deepEqual(messages[0].options, { messageMode: "gm" });
	assert.equal(dialogs[0].window.title, "MAELSTROM.roll.outcome.attribute.without.item:{\"attribute\":\"MAELSTROM.attribute.detail.attack\"}");

	dialogAnswers = [null];
	await actor.rollAttribute("attack");
	assert.equal(messages.length, 1);
	assert.equal(rolled.length, 1);
});

test("attribute roll: legacy numeric modifiers still stack and floor at zero", async () => {
	const actor = makeActor({ penalty: -80 });
	rollQueue = [1];
	await actor.rollAttribute("attack", { modifiers: [10], quick: true });
	assertCard(messages[0],0,"fail");
	assert.match(messages[0].data.flavor, /preview.floor:{&quot;raw&quot;:-20}/);
});

test("ability roll: attribute plus rank bonus and fixed modifier", async () => {
	const actor = makeActor();
	addAbility(actor, "ab1", { rank: "III", check: { mode: "attribute", attribute: "knowledge", rankBonus: 5, modifier: 2 } });
	rollQueue = [10];
	await actor.rollAbility("ab1", { quick: true });
	assertCard(messages[0],77);
	assert.deepEqual(values(messages[0]), [60,15,2]);
	assert.match(messages[0].data.flavor, /check.title:{&quot;name&quot;:&quot;Lore&quot;/);

	// unknown rank text contributes nothing and never evaluates as a formula
	addAbility(actor, "ab2", { rank: "2d6", check: { mode: "attribute", attribute: "will", rankBonus: 10 } });
	await actor.rollAbility("ab2", { quick: true });
	assertCard(messages[1],40);
	assert.deepEqual(rolled, ["1d100", "1d100"]);
});

test("ability roll: guards for owner, missing item, no-roll and missing attribute", async () => {
	const actor = makeActor();
	addAbility(actor, "none", { rank: "I" });
	addAbility(actor, "noattr", { check: { mode: "attribute" } });
	await actor.rollAbility("none", { quick: true });
	await actor.rollAbility("noattr", { quick: true });
	await actor.rollAbility("ghost", { quick: true });
	actor.isOwner = false;
	await actor.rollAbility("none");
	assert.equal(warnings.length, 4);
	assert.equal(messages.length, 0);
	assert.equal(dialogs.length, 0);
});

test("ability formula: rolled as written with visibility, invalid formula warns", async () => {
	const actor = makeActor();
	addAbility(actor, "f1", { check: { mode: "formula", formula: "1d6 + 2" } });
	dialogAnswers = [{ rollMode: "self" }];
	rollQueue = [5];
	await actor.rollAbility("f1");
	assert.equal(dialogs[0].buttons.length, 2);
	assert.deepEqual(messages[0].options, { messageMode: "self" });
	assert.equal(rolled[0], "1d6 + 2");

	addAbility(actor, "f2", { check: { mode: "formula", formula: "BAD<b>" } });
	await actor.rollAbility("f2", { quick: true });
	assert.equal(errors.length, 1);
	assert.match(errors[0], /BAD&lt;b&gt;/);
	assert.equal(messages.length, 1);

	addAbility(actor, "f3", { check: { mode: "formula", formula: "  " } });
	await actor.rollAbility("f3", { quick: true });
	assert.equal(warnings.length, 1);
	dialogAnswers = [null];
	await actor.rollAbility("f1");
	assert.equal(messages.length, 1); // cancelled
});

test("characteristic check: attribute chosen per check, remembered for quick rolls", async () => {
	const actor = makeActor();
	// Quick with nothing remembered falls back to the dialog.
	dialogAnswers = [{ modifier: 0, preset: "", rollMode: "public", attribute: "will" }];
	rollQueue = [20];
	await actor.rollCharacteristic("characteristic1", { quick: true });
	assert.equal(dialogs.length, 1);
	assert.match(messages[0].data.flavor, /attribute.name.will/);
	assert.match(messages[0].data.flavor, /Brave/);

	await actor.rollCharacteristic("characteristic1", { quick: true });
	assert.equal(dialogs.length, 1); // reused, no dialog
	assert.equal(messages.length, 2);

	dialogAnswers = [{ modifier: 0, preset: "", rollMode: "public", attribute: "knowledge" }];
	await actor.rollCharacteristic("characteristic1");
	assert.match(messages[2].data.flavor, /attribute.name.knowledge/);
	dialogAnswers = [{ modifier: 0, preset: "", rollMode: "public", attribute: "luck" }]; // invalid choice ignored
	await actor.rollCharacteristic("characteristic1");
	assert.match(messages[3].data.flavor, /attribute.name.knowledge/); // falls back to the previous choice

	await actor.rollCharacteristic("characteristic2", { quick: true }); // blank text
	await actor.rollCharacteristic("bogus", { quick: true });
	assert.equal(warnings.length, 2);
	dialogAnswers = [null];
	await actor.rollCharacteristic("characteristic1");
	assert.equal(messages.length, 4);
});

test("rollCheck requires ownership", async () => {
	const actor = makeActor();
	actor.isOwner = false;
	await actor.rollCheck("attack", { quick: true });
	assert.equal(messages.length, 0);
	assert.equal(warnings.length, 1);
	actor.isOwner = true;
	await actor.rollCheck("attack", { quick: true });
	assert.equal(messages.length, 1);
});

test("standalone blind rolls disable interactive fulfilment before posting on both cores", async () => {
	const actor = makeActor();
	addAbility(actor,"formula",{check:{mode:"formula",formula:"1d6"}});
	for (const generation of [13,14]) {
		game.release.generation = generation;
		const key = generation === 14 ? "messageMode" : "rollMode";
		for (const mode of ["blind","public"]) {
			const value = generation === 14 ? mode : mode+"roll";
			settings["core."+key] = value;
			messages.length = 0;
			await actor.rollAttribute("attack",{quick:true});
			await actor.rollAbility("formula",{quick:true});
			await actor.rollItemDamage("Sword","1d6");
			await actor.rollActorInitiative();
			assert.equal(messages.length,4);
			for (const message of messages) {
				assert.deepEqual(message.options,{[key]:value});
				assert.equal(message.evaluation.allowInteractive,mode !== "blind");
			}
		}
	}
});

test("targeted attacks share core mode options, blind fulfilment and edition-specific weapon choices", async t => {
	const actor = makeActor({penalty:-5});
	const item = {parent:actor,type:"weapon",id:"a",name:"Pistol",system:{
		attributes:{attack:"attack"},as:10,kind:"firearm",damage:"1d6"
	}};
	game.user = {targets:[{document:{uuid:"Scene.s.Token.t",name:"Target",actor:{type:"character",uuid:"Actor.t"}}}]};
	t.after(() => { delete game.user; });
	const shot = mode => {
		dialogAnswers = [{mode,kind:"firearm",route:"missile",situation:"-2"}];
		return actor.rollAttack(item);
	};
	for (const edition of [1,3]) {
		settings["maelstrom.characterSheet"] = edition;
		await assert.rejects(shot("public"),/chooseAWeaponType/);
		assert.doesNotMatch(dialogs.at(-1).content,/value="firearm"/);
	}
	settings["maelstrom.characterSheet"] = 2;
	await shot("unknown");
	assert.equal(messages.length,0);
	for (const generation of [13,14]) {
		game.release.generation = generation;
		const key = generation === 14 ? "messageMode" : "rollMode";
		for (const mode of ["blind","self","gm","public"]) {
			const value = generation === 14 ? mode : mode+"roll";
			settings["core."+key] = value;
			const count = messages.length;
			await shot(value);
			assert.equal(messages.length,count+1);
			assert.ok(dialogs.at(-1).content.includes('value="'+value+'" selected'));
			const {data,options,evaluation} = messages.at(-1);
			assert.deepEqual(options,{[key]:value});
			assert.equal(evaluation.allowInteractive,mode !== "blind");
			assert.equal(data.flags.maelstrom.exchange.stage,mode === "self" ? "practice" : "attack");
			assert.equal(data.flags.maelstrom.exchange.threshold,53);
		}
	}
});

test("invalid damage cards keep the selected visibility on both cores", async t => {
	const { create, applyRollMode } = ChatMessage;
	t.after(() => Object.assign(ChatMessage, { create, applyRollMode }));
	const posted = [];
	ChatMessage.create = async (data, options) => { posted.push({ data, options }); };
	ChatMessage.applyRollMode = (data, mode) => { data.appliedMode = mode; };
	const actor = makeActor();
	settings["core.messageMode"] = "gm";
	await actor.rollItemDamage("Sword", "BAD");
	assert.deepEqual(posted[0].options, { messageMode: "gm" });
	assert.equal(posted[0].data.appliedMode, undefined);
	game.release.generation = 13;
	settings["core.rollMode"] = "gmroll";
	await actor.rollItemDamage("Sword", "BAD");
	assert.equal(posted[1].data.appliedMode, "gmroll");
});
