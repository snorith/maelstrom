import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";

class Sheet {
	constructor(actor) { this.actor = actor; this.isEditable = true; }
	async _onRender() {}
	async _onFirstRender() {}
	_configureRenderOptions(options) { options.parts ??= Object.keys(this._configureRenderParts(options)); }
	_configureRenderParts() { return { header: {}, attributes: {}, description: {} }; }
	_canRender() { return "core"; }
	_onChangeForm(_config, event) { if (this.state === 2) (this.submitted ??= []).push(event.target.name); }
	_preSyncPartState() {}
	_syncPartState() {}
	_replaceHTML(result) { this.replaced = Object.keys(result); }
	_processFormData(_event, _form, data) { return structuredClone(data); }
	render() {}
}
globalThis.foundry = {
	data: { fields: {} }, abstract: { TypeDataModel: class {} }, utils: { expandObject: (object) => ({ expanded: object }), escapeHTML: String },
	applications: { api: { HandlebarsApplicationMixin: (cls) => cls, ApplicationV2: { RENDER_STATES: { RENDERING: 1, RENDERED: 2, CLOSING: -1 } } }, sheets: { ActorSheetV2: Sheet } }
};
const hooks = new EventEmitter();
hooks.setMaxListeners(100);
globalThis.Hooks = { on: (name, fn) => { hooks.on(name, fn); return fn; }, off: hooks.off.bind(hooks), callAll: hooks.emit.bind(hooks) };
const warnings = [];
globalThis.CSS = { escape: String };
globalThis.ui = { notifications: { warn: (message) => warnings.push(message) } };
globalThis.sessionStorage = { getItem: () => null, setItem() {} };
const socket = new EventEmitter();
socket.connected = true;
const users = new Map([["gm", { id: "gm", active: true, isGM: true }], ["player", { id: "player", active: true }]]);
users.activeGM = users.get("gm");
globalThis.game = { socket, users, user: users.get("player"), world: { id: "sheet" }, i18n: { has: () => true, localize: (key) => key } };
const service = await import("../module/wound-service.mjs");
const { MaelstromCharacterSheet } = await import("../module/apps/actor-sheet.mjs");
service.registerWoundService();
let sequence = 0;

function fixture() {
	const receipts = [];
	const actor = {
		uuid: `Actor.sheet${++sequence}`, items: new Map(), testUserPermission: () => true,
		getFlag: () => receipts,
		applyWoundOperation: (operation) => {
			if (failValidation) throw Object.assign(new Error("invalidOperation"), { code: "invalidOperation" });
			return service.submitWoundOperation(actor, operation);
		},
		sufferBleedingDamage: () => service.submitWoundOperation(actor, { type: "applyBleeding" })
	};
	let failValidation = false, loseReply = false, conflict = false, operations = 0;
	socket.on("system.maelstrom", (message) => {
		if (message.actorUuid !== actor.uuid) return;
		let error, result;
		if (message.kind === "operation") {
			if (!receipts.some((r) => r.id === message.request.id)) {
				operations++;
				receipts.push({ id: message.request.id });
			}
			if (loseReply) error = "retryableWrite";
			else result = { id: message.request.id, status: conflict ? "rejected" : "committed", error: conflict ? "conflict" : null };
		} else return;
		queueMicrotask(() => socket.emit("system.maelstrom", {
			protocol: "wound-journal-v1", kind: "reply", callId: message.callId, error, result
		}, "gm"));
	});
	const sheet = new MaelstromCharacterSheet(actor);
	const render = async (value = "", focused = false) => {
		const input = { name: "system.wounds.wounds.0", value, defaultValue: value, isConnected: true, ownerDocument: {} };
		if (focused) input.ownerDocument.activeElement = input;
		sheet.element = { querySelectorAll: selector => selector === "[data-drag-kind]" ? [] : [input] };
		await sheet._onRender({}, {});
		return input;
	};
	return { sheet, render, operations: () => operations,
		failValidation: (value) => { failValidation = value; }, loseReply: (value) => { loseReply = value; },
		conflict: () => { conflict = true; } };
}

test("retrying bleeding cannot erase a draft from an earlier rejected numeric edit", async () => {
	const f = fixture();
	let input = await f.render();
	input.value = "7"; input.oninput();
	f.failValidation(true);
	await f.sheet._onChangeForm({}, { target: input });
	f.failValidation(false); f.loseReply(true);
	await MaelstromCharacterSheet.onBleedingDamage.call(f.sheet);
	f.loseReply(false);
	await MaelstromCharacterSheet.onRetryWounds.call(f.sheet);
	input = await f.render();
	assert.equal(input.value, "7", "unrelated retry must preserve the failed numeric draft");
	assert.equal(f.operations(), 1);
});

test("manual retry conflict emits one warning even with result hooks installed", async () => {
	const f = fixture();
	let input = await f.render();
	input.value = "7"; input.oninput();
	f.loseReply(true);
	await f.sheet._onChangeForm({}, { target: input });
	f.loseReply(false); f.conflict();
	warnings.length = 0;
	await MaelstromCharacterSheet.onRetryWounds.call(f.sheet);
	assert.equal(warnings.length, 1);
	input = await f.render("5");
	assert.equal(input.value, "5");
});

test("native change during pending retains draft without another submission or toast", async () => {
	const f = fixture();
	let input = await f.render();
	f.loseReply(true);
	await MaelstromCharacterSheet.onBleedingDamage.call(f.sheet);
	warnings.length = 0;
	input.value = "8";
	await f.sheet._onChangeForm({}, { target: input });
	assert.equal(warnings.length, 0);
	f.loseReply(false);
	await MaelstromCharacterSheet.onRetryWounds.call(f.sheet);
	input = await f.render();
	assert.equal(input.value, "8");
	assert.equal(f.operations(), 1);
});

test("numeric retry clears only the submitted draft, not subsequent typing", async () => {
	const f = fixture();
	let input = await f.render();
	input.value = "7"; input.oninput();
	f.loseReply(true);
	await f.sheet._onChangeForm({}, { target: input });
	input.value = "8"; input.oninput();
	f.loseReply(false);
	await MaelstromCharacterSheet.onRetryWounds.call(f.sheet);
	input = await f.render("7");
	assert.equal(input.value, "8");
	assert.equal(f.operations(), 1);
});

test("restored draft submits on blur without native change, once only", async () => {
	const f = fixture();
	let input = await f.render();
	input.value = "7"; input.oninput();
	input.isConnected = false;
	assert.equal(input.onblur(), undefined, "detached rerender input must not submit");
	input = await f.render();
	assert.equal(input.value, "7");
	const change = f.sheet._onChangeForm({}, { target: input });
	await Promise.all([change, input.onblur()]);
	assert.equal(f.operations(), 1, "change plus blur must not double-submit");
	input = await f.render("7");
	input.value = "8"; input.oninput();
	input = await f.render("7");
	await input.onblur();
	assert.equal(f.operations(), 2, "programmatic restoration needs no subsequent keystroke");
});

test("text the browser cannot read as a number is never submitted, even after a readable draft", async () => {
	const f = fixture();
	let input = await f.render("4");
	input.value = "1"; input.oninput();
	input.value = ""; input.validity = { badInput: true }; input.oninput();
	warnings.length = 0;
	await f.sheet._onChangeForm({}, { target: input });
	await input.onblur();
	assert.equal(f.operations(), 0);
	assert.equal(warnings.length, 1);
	input = await f.render("4");
	assert.equal(input.value, "4", "neither the blank nor the older draft is restored");
	await input.onblur();
	assert.equal(f.operations(), 0);
	// The input was not redrawn, so it still holds blank unreadable text.
	input.value = ""; input.validity = { badInput: true };
	await f.sheet._onRender({}, {});
	input.value = "5"; input.validity = {}; input.oninput();
	let sent;
	f.sheet.actor.applyWoundOperation = async operation => { sent = operation; };
	await f.sheet._onChangeForm({}, { target: input });
	assert.equal(sent.expectedValue, 4, "correcting bad text is compared with the stored wound");
});

test("unsaved text and its selection survive a redraw and are submitted when focus leaves", async () => {
	const { sheet } = fixture();
	sheet.state = 2;
	const listeners = {}, dom = { activeElement: null };
	let fields = {}, lastEvent;
	const field = (name, value, type = "textarea") => {
		const element = { name, value, defaultValue: value, type, tagName: type === "textarea" ? "TEXTAREA" : "INPUT", isConnected: true,
			ownerDocument: dom, closest: () => null, selectionStart: 2, selectionEnd: 3, selectionDirection: "forward",
			setSelectionRange(...range) {
				if (type === "number") throw new Error("InvalidStateError");
				this.range = range;
			},
			dispatchEvent(event) {
				Object.defineProperty(event, "target", { value: this });
				lastEvent = event;
				return sheet._onChangeForm({}, event);
			} };
		fields[name] = element;
		return element;
	};
	const part = () => ({ querySelectorAll: () => Object.values(fields),
		querySelector: selector => fields[/name="(.+)"/.exec(selector)[1]] });
	sheet.element = { addEventListener: (name, fn) => { listeners[name] = fn; },
		querySelector: selector => part().querySelector(selector), querySelectorAll: () => [] };
	await sheet._onFirstRender({}, {});
	const redraw = async () => {
		const prior = part(), state = {};
		sheet._preSyncPartState("attributes", null, prior, state);
		const old = Object.values(fields);
		fields = {};
		for (const f of old) {
			f.isConnected = false;
			const next = field(f.name, "saved", f.type);
			if (dom.activeElement === f) dom.activeElement = next;
		}
		sheet._syncPartState("attributes", part(), prior, state);
		await sheet._onRender({}, {});
	};
	const notes = field("system.notes", "saved"), age = field("system.age", "saved", "number");
	for (const [element, value] of [[notes, "half typed"], [age, "3"]]) {
		element.value = value;
		dom.activeElement = element;
		listeners.input({ target: element });
	}
	await redraw();
	assert.equal(fields["system.age"].value, "3");
	assert.deepEqual(sheet.submitted, ["system.notes"], "a field that lost focus during the redraw is submitted");
	assert.deepEqual(sheet._processFormData(lastEvent, null, { object: { "system.notes": "half typed", "system.race": "stale" } }),
		{ expanded: { "system.notes": "half typed" } }, "the rest of the redrawn form can be older than the actor");
	fields["system.notes"].value = "more"; dom.activeElement = fields["system.notes"];
	listeners.input({ target: fields["system.notes"] });
	sheet.submitted = [];
	await redraw();
	assert.equal(fields["system.notes"].value, "more");
	assert.deepEqual(fields["system.notes"].range, [2, 3, "forward"]);
	assert.deepEqual(sheet.submitted, ["system.age"]);
	listeners.focusout({ target: fields["system.notes"] });
	listeners.focusout({ target: fields["system.notes"] });
	assert.deepEqual(sheet.submitted, ["system.age", "system.notes"]);
	await redraw();
	assert.equal(fields["system.notes"].value, "saved");
	const typed = fields["system.notes"];
	dom.activeElement = typed;
	for (const value of ["saved!", "saved"]) { typed.value = value; listeners.input({ target: typed }); }
	sheet.submitted = [];
	listeners.focusout({ target: typed });
	assert.deepEqual(sheet.submitted, [], "text returned to the stored value is not an edit");
	typed.value = "lost access"; listeners.input({ target: typed });
	sheet.isEditable = false;
	await redraw();
	assert.equal(fields["system.notes"].value, "saved", "unsaveable text is not shown as if it were stored");
});

test("limited viewers get only the header, an open editor is not redrawn, and lost access closes the sheet", async () => {
	const { sheet } = fixture();
	sheet.document = { limited: true };
	const parts = options => { sheet._configureRenderOptions(options); return options.parts; };
	assert.deepEqual(parts({ parts: ["attributes"] }), ["header"]);
	assert.deepEqual(parts({}), ["header"]);
	const removed = [];
	const parted = applicationPart => ({ dataset: { applicationPart }, remove: () => removed.push(applicationPart) });
	sheet.element = { querySelectorAll: selector => selector.includes("application-part") ? ["header", "attributes"].map(parted) : [] };
	await sheet._onRender({}, {});
	assert.deepEqual(removed, ["attributes"]);
	sheet.document.limited = false;
	let open = true;
	const content = { querySelector: () => ({ hasAttribute: () => open }) };
	const replaced = () => { sheet._replaceHTML({ attributes: 1, description: 1 }, content, {}); return sheet.replaced; };
	const submit = target => sheet._processFormData({ target }, content, { name: "n", system: { biography: "old" } });
	assert.deepEqual(replaced(), ["attributes"]);
	assert.deepEqual(submit({}), { name: "n", system: {} }, "another field must not submit the editor's older text");
	open = false;
	assert.deepEqual(replaced(), ["attributes", "description"]);
	let closed = 0;
	Object.assign(sheet, { rendered: true, isVisible: false, close: async () => { closed++; } });
	assert.equal(sheet._canRender({}), false);
	assert.equal(closed, 1);
	sheet.isVisible = true;
	assert.equal(sheet._canRender({}), "core");
});

test("a wound caught half typed by a redraw waits until the user leaves the field", async () => {
	const f = fixture();
	const sent = [];
	f.sheet.actor.applyWoundOperation = async (operation) => { sent.push(operation); };
	let input = await f.render("0");
	for (const focused of [true, false]) {
		input.value = "1"; input.oninput();
		f.sheet.state = 1;
		await f.sheet._onChangeForm({}, { target: input });
		assert.deepEqual(sent, [], "the browser reports a change while the input is being replaced");
		f.sheet.state = 2;
		input = await f.render("0", focused);
		assert.equal(input.value, "1");
		assert.equal(sent.length, focused ? 0 : 1);
	}
	assert.deepEqual([sent[0].expectedValue, sent[0].value], [0, 1]);
});

test("the biography is saved alone, once, and never silently over someone else's version", async () => {
	const { sheet } = fixture();
	const updates = [], listeners = {};
	let answer, fail = false, asked = 0;
	foundry.applications.api.DialogV2 = { wait: async () => { asked++; return answer; } };
	ui.notifications.error = (message) => warnings.push(message);
	sheet.actor.system = { biography: "old" };
	sheet.actor.update = async ({ system }) => {
		if (fail) throw new Error("offline");
		updates.push(system.biography); sheet.actor.system.biography = system.biography;
	};
	const editor = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
	sheet.element = { addEventListener: (name, fn) => { listeners[name] = fn; } };
	const draw = () => {
		const result = { description: 1 };
		sheet._replaceHTML(result, { querySelector: () => editor }, {});
		return !!result.description;
	};
	await sheet._onFirstRender({}, {});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const save = async (value) => { editor.value = value; sheet._onChangeForm({}, { target: editor }); await settle(); };
	const open = (value) => { editor.value = value; listeners.open({ target: editor }); };
	open("old normalised");
	await save("old normalised");
	assert.deepEqual(updates, [], "an untouched editor saves nothing");
	sheet.state = 1;
	fail = true;
	const log = console.error; console.error = () => {};
	await save("mine");
	console.error = log;
	assert.equal(draw(), false, "text that could not be saved stays in the editor");
	fail = false;
	answer = "mine";
	await save("mine again");
	assert.deepEqual(updates, ["mine again"], "a save during a redraw is not lost");
	sheet.actor.system.biography = "theirs";
	answer = null;
	await save("mine 2");
	assert.equal(updates.at(-1), "theirs<hr>mine 2");
	const prompts = asked;
	await save("mine 2 and more");
	assert.equal(updates.at(-1), "theirs<hr>mine 2 and more", "the other text is kept once, without asking again");
	assert.equal(asked, prompts);
	const { update } = sheet.actor;
	sheet.actor.update = async () => {};
	console.error = () => {};
	await save("refused");
	console.error = log;
	assert.equal(draw(), false, "an update refused by a hook is not a save");
	sheet.actor.update = () => new Promise(() => {});
	console.error = () => {};
	warnings.length = 0;
	await save("lost reply");
	assert.equal(warnings.length, 0);
	socket.emit("disconnect");
	await settle();
	console.error = log;
	assert.equal(warnings.length, 1, "a save whose reply was lost ends with a message");
	assert.equal(draw(), false);
	sheet.actor.update = update;
	open("lost reply");
	listeners.close({ target: editor });
	await settle();
	assert.equal(updates.at(-1), "theirs<hr>lost reply", "saving the same text again after a failure works");
	listeners.close({ target: editor });
	await settle();
	assert.equal(updates.filter((text) => text.endsWith("lost reply")).length, 1);
	// Opened again before the failure arrived, then saved as it was.
	let failSave;
	const stall = () => new Promise((resolve, reject) => { failSave = () => reject(new Error("failed")); });
	console.error = () => {};
	warnings.length = 0;
	sheet.actor.update = stall;
	await save("stalled");
	open("stalled");
	failSave();
	await settle();
	assert.equal(warnings.length, 1);
	sheet.actor.update = update;
	listeners.close({ target: editor });
	await settle();
	assert.equal(updates.at(-1), "theirs<hr>stalled", "a retry works in an editor opened before the failure");
	// The first of two saves fails while the second waits: only the second counts.
	warnings.length = 0;
	sheet.actor.update = stall;
	await save("older");
	await save("newer");
	sheet.actor.update = update;
	failSave();
	await settle(); await settle();
	console.error = log;
	assert.equal(warnings.length, 0, "no failure is reported when newer text was saved");
	assert.equal(updates.at(-1), "theirs<hr>newer");
	answer = "mine";
	sheet.actor.system.biography = "theirs 2";
	await save("mine 3");
	assert.equal(updates.at(-1), "mine 3");
	const count = asked;
	await save("mine 4");
	assert.equal(asked, count, "the user's own earlier save is not a conflict");
	assert.equal(draw(), true);
	// Closed and opened again before the save returned: the new editor shows the older text.
	let finish;
	sheet.actor.update = ({ system }) => new Promise((resolve) => { finish = () => { update({ system }).then(resolve); }; });
	await save("first");
	sheet._replaceHTML({ description: 1 }, { querySelector: () => null }, {});
	const before = asked;
	await save("second");
	sheet.actor.update = update;
	finish(); await settle(); await settle();
	assert.equal(asked, before + 1, "the first save is not overwritten silently");
	assert.equal(updates.at(-2), "first");
});

test("two biographies saved at the same moment are both kept, or the later writer chooses", async () => {
	const { sheet } = fixture();
	const updates = [], listeners = {};
	let answer = null, asked = 0, crossing;
	foundry.applications.api.DialogV2 = { wait: async () => { asked++; return answer; } };
	sheet.actor.system = { biography: "old" };
	// The server stores the other owner's text first. Its broadcast reaches this client before its own reply.
	sheet.actor.update = async ({ system }) => {
		if (crossing !== undefined) {
			sheet.actor.system.biography = crossing;
			Hooks.callAll("updateActor", sheet.actor, { system: { biography: crossing } }, {}, "other");
			crossing = undefined;
		}
		updates.push(system.biography); sheet.actor.system.biography = system.biography;
	};
	const editor = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
	sheet.element = { addEventListener: (name, fn) => { listeners[name] = fn; } };
	await sheet._onFirstRender({}, {});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const save = async (value) => { editor.value = value; sheet._onChangeForm({}, { target: editor }); await settle(); await settle(); };
	listeners.open({ target: editor });
	answer = "mine";
	await save("start");
	asked = 0; updates.length = 0;
	answer = null;
	crossing = "theirs";
	await save("mine");
	assert.equal(asked, 1, "the writer whose save landed second is asked");
	assert.deepEqual(updates, ["mine", "theirs<hr>mine"]);
	assert.equal(sheet.actor.system.biography, "theirs<hr>mine");
	// The other owner cleared the text, or cut it down to part of this save: still a change to ask about.
	for (const cut of ["", "mine"]) {
		asked = 0;
		answer = "mine";
		crossing = cut;
		await save(`mine ${cut.length}`);
		assert.equal(asked, 1, "a shorter text is not taken to be included already");
	}
	// Keeping both when the other owner cleared the text adds no empty section.
	answer = null;
	crossing = "";
	await save("mine kept");
	assert.ok(!updates.at(-1).includes("<hr><hr>") && !updates.at(-1).startsWith("<hr>"), updates.at(-1));
	crossing = "theirs";
	await save("mine again");
	answer = null;
	await save("mine");
	asked = 1;
	// Choosing to replace leaves the save as it is.
	answer = "mine";
	crossing = "theirs again";
	await save("mine 2");
	assert.equal(asked, 2);
	assert.equal(updates.at(-1), "theirs<hr>mine 2", "the text kept earlier still precedes this user's");
	// A third save arrives while the question is open: keeping both keeps that one as well.
	answer = null;
	crossing = "theirs 3";
	foundry.applications.api.DialogV2 = { wait: async () => { asked++; sheet.actor.system.biography = "late"; return answer; } };
	await save("mine 2b");
	assert.equal(updates.at(-1), "theirs 3<hr>late<hr>theirs<hr>mine 2b");
	foundry.applications.api.DialogV2 = { wait: async () => { asked++; return answer; } };
	answer = "mine"; asked = 2;
	await save("mine 2");
	// A broadcast for another field, or one that already holds this text, is not a conflict.
	sheet.actor.update = async ({ system }) => {
		Hooks.callAll("updateActor", sheet.actor, { system: { race: "x" } }, {}, "other");
		Hooks.callAll("updateActor", { uuid: "Actor.else" }, { system: { biography: "elsewhere" } }, {}, "other");
		updates.push(system.biography); sheet.actor.system.biography = system.biography;
	};
	await save("mine 3");
	assert.equal(asked, 2);
	assert.equal(updates.at(-1), "theirs 3<hr>late<hr>theirs<hr>mine 3");
	// Two more saves cross this one, one after the other. Keeping both twice keeps all of them.
	const crossings = ["B", "C"];
	sheet.actor.update = async ({ system }) => {
		const other = crossings.shift();
		if (other !== undefined) {
			sheet.actor.system.biography = other;
			Hooks.callAll("updateActor", sheet.actor, { system: { biography: other } }, {}, "other");
		}
		updates.push(system.biography); sheet.actor.system.biography = system.biography;
	};
	answer = null;
	await save("mine 4"); await settle(); await settle();
	assert.equal(asked, 4);
	assert.deepEqual(updates.slice(-3), ["theirs 3<hr>late<hr>theirs<hr>mine 4", "B<hr>theirs 3<hr>late<hr>theirs<hr>mine 4", "C<hr>B<hr>theirs 3<hr>late<hr>theirs<hr>mine 4"],
		"the text kept at the first question is not dropped at the second");
	// A later text that already holds what was kept is not joined to it a second time.
	crossings.push("B2", "B2 and more<hr>B2<hr>C<hr>B<hr>theirs 3<hr>late<hr>theirs");
	await save("mine 5"); await settle(); await settle();
	assert.equal(updates.at(-1), "B2 and more<hr>B2<hr>C<hr>B<hr>theirs 3<hr>late<hr>theirs<hr>mine 5");
	// The other owner's save lands last, and this user chooses their own text: only that is stored.
	sheet.actor.update = async ({ system }) => {
		updates.push(system.biography); sheet.actor.system.biography = system.biography;
		const other = crossings.shift();
		if (other !== undefined) {
			sheet.actor.system.biography = other;
			Hooks.callAll("updateActor", sheet.actor, { system: { biography: other } }, {}, "other");
		}
	};
	crossings.push("theirs last");
	answer = "mine";
	await save("mine 6"); await settle();
	assert.equal(sheet.actor.system.biography, "B2 and more<hr>B2<hr>C<hr>B<hr>theirs 3<hr>late<hr>theirs<hr>mine 6",
		"Use Mine refuses the text it was asked about, and keeps what was accepted before");
	// Keep Both for one crossing save, then Use Mine for the next. Whether that second save lands before
	// this one's write or after it, the first choice stands.
	for (const after of [false, true]) {
		const { sheet: other } = fixture();
		// The first answer is for the text that was stored before the editor opened.
		const sent = [], answers = ["mine", null, "mine"], waiting = ["B", "C"];
		foundry.applications.api.DialogV2 = { wait: async () => answers.shift() };
		other.actor.system = { biography: "old" };
		const cross = () => {
			const text = waiting.shift();
			if (text === undefined) return;
			other.actor.system.biography = text;
			Hooks.callAll("updateActor", other.actor, { system: { biography: text } }, {}, "other");
		};
		other.actor.update = async ({ system }) => {
			// The first crossing save lands before this write. The second lands before it or after it.
			if (!after || waiting.length === 2) cross();
			sent.push(system.biography); other.actor.system.biography = system.biography;
			if (after && waiting.length === 1 && sent.length === 2) cross();
		};
		const handlers = {}, field = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
		other.element = { addEventListener: (name, fn) => { handlers[name] = fn; } };
		await other._onFirstRender({}, {});
		handlers.open({ target: field });
		field.value = "A";
		other._onChangeForm({}, { target: field });
		for (let turn = 0; turn < 6; turn++) await settle();
		assert.equal(other.actor.system.biography, "B<hr>A", `the text kept at the first question survives Use Mine at the second (${after ? "after" : "before"} the write)`);
	}
	// A text already answered for comes back and replaces this save: X, Y, then X again, or the text
	// that was there to begin with. It is not asked about again, and the save is written again.
	// A refused write of it again is a failed save, not a stored one.
	for (const [crossing, expected, refused] of [[["X", "Y", "X"], "Y<hr>X<hr>A"], [["old"], "A"], [["X", "Y", "X"], "X", 4]]) {
		const { sheet: other } = fixture();
		const sent = [], answers = ["mine", null, null], waiting = [...crossing], errors = [];
		foundry.applications.api.DialogV2 = { wait: async () => answers.shift() };
		ui.notifications.error = (text) => errors.push(text);
		other.actor.system = { biography: "old" };
		other.actor.update = async ({ system }) => {
			if (sent.push(system.biography) === refused) return;
			other.actor.system.biography = system.biography;
			// Each of the other owner's saves lands just after this one's write.
			const text = waiting.shift();
			if (text === undefined) return;
			other.actor.system.biography = text;
			Hooks.callAll("updateActor", other.actor, { system: { biography: text } }, {}, "other");
		};
		const handlers = {}, field = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
		other.element = { addEventListener: (name, fn) => { handlers[name] = fn; } };
		await other._onFirstRender({}, {});
		handlers.open({ target: field });
		field.value = "A";
		other._onChangeForm({}, { target: field });
		for (let turn = 0; turn < 12; turn++) await settle();
		assert.deepEqual([other.actor.system.biography, errors.length], [expected, refused ? 1 : 0], `the save is stored after ${crossing.join(", ")}, or reported`);
	}
});

test("every biography saved by someone else during a write or an open question is kept or refused by name", async () => {
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	// `rounds` are the other owners' texts that land before each of this client's writes; `during`
	// is one saved while the first question is open. The first answer is for the text stored before the editor opened.
	const run = async ({ rounds = [], answers, during, user = "other" }) => {
		const { sheet } = fixture();
		const sent = [], waiting = rounds.map((round) => [...round]);
		let asked = 0;
		foundry.applications.api.DialogV2 = { wait: async () => {
			// Each of them is broadcast, as the server does; a plain string is only found in storage afterwards.
			if (!asked++ && Array.isArray(during)) for (const other of during) {
				sheet.actor.system.biography = other;
				Hooks.callAll("updateActor", sheet.actor, { system: { biography: other } }, {}, "other");
			} else if (asked === 1 && during !== undefined) sheet.actor.system.biography = during;
			return answers.shift();
		} };
		sheet.actor.system = { biography: "old" };
		sheet.actor.update = async ({ system }) => {
			for (const text of waiting.shift() ?? []) {
				sheet.actor.system.biography = text;
				Hooks.callAll("updateActor", sheet.actor, { system: { biography: text } }, {}, user);
			}
			sent.push(system.biography); sheet.actor.system.biography = system.biography;
		};
		const handlers = {}, field = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
		sheet.element = { addEventListener: (name, fn) => { handlers[name] = fn; } };
		await sheet._onFirstRender({}, {});
		handlers.open({ target: field });
		field.value = "A";
		sheet._onChangeForm({}, { target: field });
		for (let turn = 0; turn < 12; turn++) await settle();
		return [sheet.actor.system.biography, asked];
	};
	// The same user's other window is someone else here: its save is asked about like any other.
	assert.deepEqual(await run({ rounds: [["Ann"]], answers: ["mine", null], user: game.user.id }), ["Ann<hr>A", 2]);
	// Two owners save during one write. One question, and Keep Both keeps each of them.
	assert.deepEqual(await run({ rounds: [["Ann", "Beth"]], answers: ["mine", null] }), ["Ann<hr>Beth<hr>A", 2]);
	assert.deepEqual(await run({ rounds: [["Ann", "Beth"]], answers: ["mine", "mine"] }), ["A", 2]);
	assert.deepEqual(await run({ rounds: [["Ann", "Beth", "Ann"]], answers: ["mine", null] }), ["Beth<hr>Ann<hr>A", 2]);
	// One text already answered for and one new: only the new one is asked about.
	assert.deepEqual(await run({ rounds: [["X"], ["X", "Z"]], answers: ["mine", null, null] }), ["Z<hr>X<hr>A", 3]);
	assert.deepEqual(await run({ rounds: [["X"], ["X", "Z"]], answers: ["mine", null, "mine"] }), ["X<hr>A", 3]);
	// A later text that merely contains one kept earlier does not stand in for it.
	assert.deepEqual(await run({ rounds: [["B"], ["Bob"]], answers: ["mine", null, null] }), ["Bob<hr>B<hr>A", 3]);
	// A kept text that holds a rule of its own stays whole, beside a later one that shares a part of it.
	assert.deepEqual(await run({ rounds: [["P<hr>Q"], ["P<hr>R"]], answers: ["mine", null, null] }), ["P<hr>R<hr>P<hr>Q<hr>A", 3]);
	// Someone saves while the question about the text found on opening is still open.
	assert.deepEqual(await run({ answers: [null], during: "C" }), ["old<hr>C<hr>A", 1], "Keep Both keeps the text asked about and the one saved since");
	assert.deepEqual(await run({ answers: ["mine"], during: "C" }), ["C<hr>A", 1], "Use Mine does not overwrite a text this user never saw");
	// Two owners save while it is open: both are kept, or both left in place, not only the last.
	assert.deepEqual(await run({ answers: [null], during: ["Ann", "Beth"] }), ["old<hr>Ann<hr>Beth<hr>A", 1]);
	assert.deepEqual(await run({ answers: ["mine"], during: ["Ann", "Beth"] }), ["Ann<hr>Beth<hr>A", 1]);
	// A text saved on top of the one asked about holds it already: it is not written twice.
	assert.deepEqual(await run({ answers: [null], during: "old<hr>Y" }), ["old<hr>Y<hr>A", 1]);
	assert.deepEqual(await run({ rounds: [["X", "X<hr>Y"]], answers: ["mine", null] }), ["X<hr>Y<hr>A", 2]);
	assert.deepEqual(await run({ answers: [null] }), ["old<hr>A", 1]);
	assert.deepEqual(await run({ answers: ["mine"] }), ["A", 1]);
});

test("a save that begins from someone else's text asks about that text, which has succeeded what was kept before", async () => {
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	for (const [answer, expected] of [["mine", "C"], [null, "Y<hr>C"]]) {
		const { sheet } = fixture();
		const answers = ["mine", null, answer];
		let crossing = "X";
		foundry.applications.api.DialogV2 = { wait: async () => answers.shift() };
		sheet.actor.system = { biography: "old" };
		sheet.actor.update = async ({ system }) => {
			if (crossing !== undefined) {
				sheet.actor.system.biography = crossing;
				Hooks.callAll("updateActor", sheet.actor, { system: { biography: crossing } }, {}, "other");
				crossing = undefined;
			}
			sheet.actor.system.biography = system.biography;
		};
		const handlers = {}, field = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
		sheet.element = { addEventListener: (name, fn) => { handlers[name] = fn; } };
		await sheet._onFirstRender({}, {});
		handlers.open({ target: field });
		const save = async (value) => { field.value = value; sheet._onChangeForm({}, { target: field }); for (let turn = 0; turn < 8; turn++) await settle(); };
		// Keep Both for the other owner's X. The editor stays open.
		await save("A");
		assert.equal(sheet.actor.system.biography, "X<hr>A");
		// Another owner then stores Y, and this user saves again.
		sheet.actor.system.biography = "Y";
		await save("C");
		assert.equal(sheet.actor.system.biography, expected, answer ? "Use Mine" : "Keep Both");
	}
});

test("a save that failed after a write of its own is tried again with what it had kept", async () => {
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const { sheet } = fixture();
	const answers = ["mine", null, null], crossings = ["B", "C"], errors = [], sent = [];
	let asked = 0, refuse = 3;
	foundry.applications.api.DialogV2 = { wait: async () => { asked++; return answers.shift(); } };
	ui.notifications.error = (text) => errors.push(text);
	const log = console.error; console.error = () => {};
	sheet.actor.system = { biography: "old" };
	sheet.actor.update = async ({ system }) => {
		// A hook refuses the third write, the merged one, and core returns normally.
		if (sent.push(system.biography) === refuse) return;
		const other = crossings.shift();
		if (other !== undefined) {
			sheet.actor.system.biography = other;
			Hooks.callAll("updateActor", sheet.actor, { system: { biography: other } }, {}, "other");
		}
		sheet.actor.system.biography = system.biography;
	};
	const handlers = {}, field = { name: "system.biography", value: "old", matches: () => true, hasAttribute: () => false };
	sheet.element = { addEventListener: (name, fn) => { handlers[name] = fn; } };
	sheet.render = async () => {};
	await sheet._onFirstRender({}, {});
	handlers.open({ target: field });
	field.value = "A";
	sheet._onChangeForm({}, { target: field });
	for (let turn = 0; turn < 12; turn++) await settle();
	assert.deepEqual([sheet.actor.system.biography, errors.length], ["B<hr>A", 1], "the merged write was refused and reported");
	// Closing the editor saves the text again. The stored text is this editor's own earlier write.
	refuse = 0;
	handlers.close({ target: field });
	for (let turn = 0; turn < 12; turn++) await settle();
	console.error = log;
	assert.equal(sheet.actor.system.biography, "C<hr>B<hr>A", "both accepted versions are still there, once each");
	assert.equal(asked, 3, "its own write is not asked about");
});
