import assert from "node:assert/strict";
import { test } from "node:test";

class Sheet {
	constructor(item) { this.item = item; this.isEditable = true; this.state = 2; }
	async _onRender() {}
	async _onFirstRender() {}
	async _onClose() {}
	_onChangeForm(_config, event) { if (this.state === 2) (this.submitted ??= []).push(event.target.name); }
	_preSyncPartState() {}
	_syncPartState() {}
	_replaceHTML(result) { this.replaced = Object.keys(result); }
	_processFormData(_event, _form, data) { return structuredClone(data); }
	render(options) { (this.renders ??= []).push(options.parts); }
}
globalThis.foundry = {
	data: { fields: {} }, abstract: { TypeDataModel: class {} },
	utils: { expandObject: (object) => ({ expanded: object }) },
	applications: { api: { HandlebarsApplicationMixin: (cls) => cls, ApplicationV2: { RENDER_STATES: { RENDERING: 1, RENDERED: 2, CLOSING: -1 } } },
		sheets: { ItemSheetV2: Sheet } }
};
globalThis.CSS = { escape: String };
globalThis.game = { i18n: { localize: (key) => key }, settings: { get: () => 1 } };
const { MaelstromWeaponSheet } = await import("../module/apps/item-sheets.mjs");

test("text typed on an item sheet survives a redraw, and an open notes editor is neither redrawn nor sent by other fields", async () => {
	const sheet = new MaelstromWeaponSheet({});
	const listeners = {}, dom = { activeElement: null };
	let fields = {};
	const field = (name, value) => {
		const element = { name, value, defaultValue: value, type: "text", tagName: "INPUT", isConnected: true, ownerDocument: dom,
			closest: () => null, setSelectionRange(...range) { this.range = range; },
			dispatchEvent(event) { Object.defineProperty(event, "target", { value: this }); return sheet._onChangeForm({}, event); } };
		return fields[name] = element;
	};
	const part = () => ({ querySelectorAll: () => Object.values(fields), querySelector: (selector) => fields[/name="(.+)"/.exec(selector)[1]] });
	sheet.element = { addEventListener: (name, fn) => { listeners[name] = fn; }, querySelector: (selector) => part().querySelector(selector) };
	await sheet._onFirstRender({}, {});
	// The weapon is drag-sorted on the character sheet while its damage is being typed.
	const damage = field("system.damage", "1d6");
	damage.value = "2d6+1"; dom.activeElement = damage;
	listeners.input({ target: damage });
	const prior = part(), state = {};
	sheet._preSyncPartState("attributes", null, prior, state);
	fields = {};
	dom.activeElement = field("system.damage", "1d6");
	sheet._syncPartState("attributes", part(), prior, state);
	await sheet._onRender({}, {});
	assert.equal(fields["system.damage"].value, "2d6+1");
	assert.equal(sheet.submitted, undefined, "a focused field is not submitted for the user");
	listeners.focusout({ target: fields["system.damage"] });
	assert.deepEqual(sheet.submitted, ["system.damage"]);

	let open = true;
	const content = { querySelector: () => ({ hasAttribute: () => open }) };
	sheet._replaceHTML({ attributes: 1, description: 1 }, content, {});
	assert.deepEqual(sheet.replaced, ["attributes"], "the editor in use keeps its text");
	const submit = (target) => sheet._processFormData({ target }, null, { system: { damage: "2d6", notes: "older notes" } });
	assert.deepEqual(submit({ name: "system.damage" }), { system: { damage: "2d6" } }, "another field never sends the editor's text");
	assert.deepEqual(submit({ name: "system.notes" }).system.notes, "older notes");
	open = false;
	listeners.close({ target: { matches: () => true } });
	assert.deepEqual(sheet.renders, [["description"]], "the skipped notes are drawn once the editor closes");
	sheet._replaceHTML({ attributes: 1, description: 1 }, content, {});
	assert.deepEqual(sheet.replaced, ["attributes", "description"]);
	listeners.close({ target: { matches: () => true } });
	assert.equal(sheet.renders.length, 1, "nothing was skipped, so a save's own redraw is enough");
});
