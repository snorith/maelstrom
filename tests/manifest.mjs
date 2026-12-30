import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(resolve(root, "system.json"), "utf8"));

test("system.json uses Foundry v10+ manifest fields without deprecated compatibility or media.link keys", () => {
	assert.equal(typeof manifest.id, "string");
	assert.ok(manifest.id.length > 0);
	assert.equal("name" in manifest, false);

	assert.equal(typeof manifest.compatibility, "object");
	assert.ok(manifest.compatibility !== null);
	assert.equal(typeof manifest.compatibility.minimum, "string");
	assert.equal(typeof manifest.compatibility.verified, "string");
	assert.equal("minimumCoreVersion" in manifest, false);
	assert.equal("compatibleCoreVersion" in manifest, false);

	assert.ok(Array.isArray(manifest.media));
	assert.ok(manifest.media.length > 0);
	for (const entry of manifest.media) {
		assert.equal("link" in entry, false, `media entry "${entry.type}" must not use unsupported "link"`);
		assert.equal(typeof entry.url, "string", `media entry "${entry.type}" must declare "url"`);
		assert.ok(entry.url.length > 0, `media entry "${entry.type}" url must be non-empty`);
	}
});
