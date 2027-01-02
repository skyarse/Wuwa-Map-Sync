const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

test("only main and matching release tags from main may sign", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "map-release-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: "file", HOME: cwd };
  const git = (...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.test",
    "commit", "--allow-empty", "-m", "fixture");
  const check = (ref, allowed) => {
    const result = spawnSync("bash", [path.resolve(__dirname, "../scripts/check-release-source.sh"), "1.2.3"],
      { cwd, encoding: "utf8", env: { ...env, GITHUB_REF: ref } });
    assert.equal(result.status === 0, allowed, ref + ": " + result.stderr);
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", ".");
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  check("refs/heads/main", true);
  check("refs/heads/dev", false);
  check("refs/tags/v1.2.3", false);
  git("tag", "v1.2.3");
  check("refs/tags/v1.2.3", true);
  check("refs/tags/v1.2.4", false);
  commit();
  check("refs/heads/main", false);
  git("tag", "-f", "v1.2.3");
  check("refs/tags/v1.2.3", false);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  check("refs/tags/v1.2.3", true);
  git("remote", "remove", "origin");
  check("refs/heads/main", false);
});
