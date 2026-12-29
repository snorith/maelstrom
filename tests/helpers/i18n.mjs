import { readFileSync } from "node:fs";

export const labels = JSON.parse(readFileSync(new URL("../../lang/en.json", import.meta.url)));

/** Real English text. A missing key or placeholder value fails the test. */
export const i18n = {
	has: key => Object.hasOwn(labels, key),
	localize: key => labels[key] ?? key,
	format(key, data = {}) {
		if (!i18n.has(key)) throw new Error("Missing language key " + key);
		return labels[key].replace(/\{(\w+)\}/g, (_, name) => {
			if (data[name] === undefined) throw new Error("Missing " + name + " for " + key);
			return data[name];
		});
	}
};
