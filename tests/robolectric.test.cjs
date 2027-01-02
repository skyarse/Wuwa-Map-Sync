const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

test("Robolectric uses the mirror immediately after a rate limit and rejects an invalid JAR", async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "robolectric-test-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url.split("/")[1]);
    if (requests.length === 1) response.writeHead(429, { "Retry-After": "900" });
    response.end("invalid jar");
  });
  await new Promise(resolve => server.listen(0, "localhost", resolve));
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const script = fs.readFileSync(path.join(__dirname, "../android/ci/robolectric.sh"), "utf8")
    .replace("https://repo.maven.apache.org", base + "/central")
    .replace("https://maven-central.storage-download.googleapis.com", base + "/mirror");
  await assert.rejects(promisify(execFile)("bash", ["-c", script], {
    timeout: 5000,
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, LC_ALL: "C" },
  }), { stdout: /\.jar: FAILED/ });
  assert.deepEqual(requests, ["central", "mirror"]);
});
