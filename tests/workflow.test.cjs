const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const workflow = require("../docs/n8n/workflow.json");

function evaluate(id, ...rows) {
  const { jsCode } = workflow.nodes.find((node) => node.id === id).parameters;
  const items = rows.map((json) => ({ json }));
  const $input = { first: () => items[0], all: () => items };
  return vm.runInNewContext(`(() => { ${jsCode} })()`, { $input, Buffer })[0].json;
}

test("n8n and Firefox reject the same malformed marker records", () => {
  const ctx = vm.createContext({});
  for (const file of ["lib.js", "sync.js"]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", file), "utf8"), ctx);
  }
  const engine = ctx.WuwaSync;
  const good = ["region::1", [true, 1, "other"]];
  for (const records of [
    [], [good], [good, good], [[42, [true, 1, "a"]]], [["no separator", [true, 1, "a"]]],
    [["m::1", ["true", 1, "a"]]], [["m::1", [true, 2 ** 48, "a"]]], [["m::1", [true, -1, "a"]]],
    [["m::1", [true, 0.1, "a"]]], [["m::1", [true, 1, "bad id"]]], [["m::1", [true, 1]]],
  ]) {
    const payload = { app: engine.APP, version: 2, device: "a", records };
    const accepted = evaluate("validate-post", { body: { game: "wuwa", device: "a", payload } });
    if (records.length === 0 || (records.length === 1 && records[0] === good)) {
      engine.validate(payload);
      assert.equal(accepted.valid, true);
      assert.deepEqual(JSON.parse(accepted.serialized), payload);
    } else {
      assert.throws(() => engine.validate(payload));
      assert.equal(accepted.valid, false);
    }
  }
});

test("n8n keeps legacy GET responses and validates optional cursors without retaining execution data", () => {
  const query = (params) => evaluate("validate-get", { query: params });
  assert.equal(query({ game: "wuwa" }).paged, false);
  assert.equal(query({ after: "" }).paged, true);
  assert.equal(query({ after: "android-123" }).valid, true);
  assert.equal(query({ after: "a/b" }).valid, false);
  assert.equal(query({ game: "bad game" }).valid, false);
  assert.equal(evaluate("format-snapshots", {}).snapshots.length, 0);
  const a = { device: "a" }, b = { device: "b" };
  assert.equal(evaluate("format-snapshots", { payload: a }, { payload: b }).snapshots.length, 2);
  assert.equal(evaluate("format-snapshots", { payload: a, cursor: "a" }).next, "a");
  assert.equal(workflow.settings.saveDataErrorExecution, "none");
  assert.equal(workflow.settings.saveDataSuccessExecution, "none");
  assert.equal(workflow.settings.saveManualExecutions, false);
});
