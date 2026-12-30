const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("distributable extensions exclude local and CI OAuth credentials", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wuwa-public-package-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(__dirname, "..");
  for (const name of ["scripts", "icons", "LICENSE", "manifest.json", "popup.html", "oauth-config.example.js",
    "lib.js", "sync.js", "content.js", "background.js", "popup.js", "google-drive.js", "webhook.js"]) {
    fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, "oauth-config.js"), "private-local-config");
  const stage = path.join(dir, "stage");
  const result = spawnSync(process.execPath, ["scripts/package.mjs", "--stage-dir", stage, "--stage-only"], {
    cwd: dir, encoding: "utf8", env: { ...process.env, WUWA_OAUTH_CLIENT_ID: "123-ci.apps.googleusercontent.com",
      WUWA_OAUTH_CLIENT_SECRET: "private-ci-value" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(stage, "oauth-config.js"), "utf8"),
    fs.readFileSync(path.join(dir, "oauth-config.example.js"), "utf8"));
});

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
