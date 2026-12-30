/**
 * Import the system's entry module under minimal Foundry stubs. `node --check`
 * validates syntax only; this also catches circular-import failures such as the
 * one that stopped the published v1.0.0 from loading.
 *
 *   node scripts/check-load.mjs [system directory]
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
class Base {}
class Dialog { static DEFAULT_OPTIONS = {}; }
const hooks = new Set();
const register = (name) => hooks.add(name);
globalThis.Actor = class {};
globalThis.Item = class {};
globalThis.Hooks = { once: register, on: register, callAll() {} };
globalThis.foundry = {
	utils: { escapeHTML: String },
	abstract: { TypeDataModel: Base },
	data: { fields: {} },
	applications: {
		api: { HandlebarsApplicationMixin: (cls) => class extends cls {}, DialogV2: Dialog },
		sheets: { ActorSheetV2: Base, ItemSheetV2: Base }
	}
};

try {
	await import(pathToFileURL(resolve(root, "module/maelstrom.mjs")));
	for (const name of ["init", "ready"]) if (!hooks.has(name)) throw new Error(`The entry module registered no "${name}" hook.`);
	console.log("Entry module loads.");
} catch (error) {
	console.error("Entry module failed to load:", error);
	process.exitCode = 1;
}
