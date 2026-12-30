import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

test("the entry module loads", () => {
	const run = spawnSync(process.execPath, ["scripts/check-load.mjs"], { encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
});
