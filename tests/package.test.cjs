const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("staging refuses non-empty directories without touching existing files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wuwa-stage-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stage = () => spawnSync(process.execPath, [
    path.join(__dirname, "../scripts/package.mjs"), "--stage-dir", dir, "--stage-only",
  ], { encoding: "utf8" });
  const control = path.join(dir, "keep.txt");
  fs.writeFileSync(control, "keep");
  const failed = stage();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /empty --stage-dir/);
  assert.equal(fs.readFileSync(control, "utf8"), "keep");
  fs.unlinkSync(control);
  assert.equal(stage().status, 0);
  assert.ok(fs.existsSync(path.join(dir, "manifest.json")));
});
