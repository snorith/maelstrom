import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { i18n, labels } from "./helpers/i18n.mjs";

const Handlebars = createRequire(join(process.env.FOUNDRY_APP_PATH, "package.json"))("handlebars").create();
Handlebars.registerHelper({ localize: i18n.localize, checked: value => value ? "checked" : "" });
const root = new URL("../", import.meta.url);
const render = (name, context) =>
	Handlebars.compile(readFileSync(new URL(`templates/actor/${name}.hbs`, root), "utf8"))(context);

test("only owners see the desk button, and attribute rolls look draggable only when editable", () => {
	const actor = { name: "Hero" };
	assert.match(render("header", { actor, system: {}, canOpenDesk: true }), /data-action="combatDesk"/);
	assert.doesNotMatch(render("header", { actor, system: {}, canOpenDesk: false }), /combatDesk/);
	const context = { system: {}, tab: {}, attributeRows: [{ key: "attack", nameLabel: "ATT" }] };
	assert.equal(render("attributes", { ...context, editable: true }).match(/data-drag-key="attack"/g).length, 2);
	assert.doesNotMatch(render("attributes", { ...context, editable: false }), /data-drag-kind/);
});

test("every literal language key exists", () => {
	const missing = [];
	for (const folder of ["module", "templates"]) {
		for (const file of readdirSync(new URL(folder, root), { recursive: true }).filter(name => /\.(mjs|hbs)$/.test(name))) {
			const source = readFileSync(new URL(`${folder}/${file}`, root), "utf8");
			for (const [, key] of source.matchAll(/["'`](MAELSTROM\.[\w.-]*\w)["'`]/g))
				if (!Object.hasOwn(labels, key)) missing.push(`${file}: ${key}`);
		}
	}
	assert.deepEqual(missing, []);
});
