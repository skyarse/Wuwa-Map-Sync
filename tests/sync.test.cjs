const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto").webcrypto;
const ROOT = path.resolve(__dirname, "..");
const clone = (x) => structuredClone(x);
const plain = (x) => JSON.parse(JSON.stringify(x));
const source = (name) => fs.readFileSync(path.join(ROOT, name === "oauth-config.js" ? "oauth-config.example.js" : name), "utf8");
const run = (ctx, name) => vm.runInContext(source(name), ctx, { filename: name });
const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); } });

function core() {
  const ctx = vm.createContext({});
  run(ctx, "lib.js");
  run(ctx, "sync.js");
  return ctx.WuwaSync;
}

function cloud() {
  return {
    files: new Map(), calls: [], offline: false, failWrite: false, dropCreateReply: false,
    async fetch(url, options = {}) {
      this.calls.push({ url, method: options.method || "GET" });
      if (this.offline) throw new Error("offline");
      const u = new URL(url);
      if (u.hostname === "oauth2.googleapis.com") {
        return Response.json({ access_token: "refreshed", expires_in: 3600 });
      }
      if (u.pathname === "/drive/v3/files") {
        return Response.json({ files: [...this.files].map(([id, f]) => ({ id, name: f.name, appProperties: f.appProperties })) });
      }
      const id = u.pathname.split("/").at(-1);
      if (u.pathname.startsWith("/drive/v3/files/")) {
        if (!this.files.has(id)) return new Response("", { status: 404 });
        return new Response(JSON.stringify(this.files.get(id).payload));
      }
      if (this.failWrite) return new Response("", { status: 503 });
      if (options.method === "PATCH") {
        if (!this.files.has(id)) return new Response("", { status: 404 });
        this.files.get(id).payload = JSON.parse(options.body);
        return Response.json({ id });
      }
      if (options.method === "POST") {
        const blocks = options.body.split("\r\n\r\n");
        const meta = JSON.parse(blocks[1].split("\r\n--")[0]);
        const payload = JSON.parse(blocks[2].split("\r\n--")[0]);
        const created = "file-" + (this.files.size + 1);
        this.files.set(created, { ...meta, payload });
        if (this.dropCreateReply) { this.dropCreateReply = false; throw new Error("lost response"); }
        return Response.json({ id: created });
      }
      throw new Error("Unexpected URL " + url);
    },
  };
}

function device(remote, initial = {}) {
  const data = clone(initial);
  const listeners = event();
  const pages = [];
  const onInstalled = event();
  const storage = {
    failNext: false,
    async get(keys) {
      const result = {};
      for (const key of typeof keys === "string" ? [keys] : keys) {
        if (Object.hasOwn(data, key)) result[key] = clone(data[key]);
      }
      return result;
    },
    async set(values) {
      if (this.failNext) { this.failNext = false; throw new Error("disk full"); }
      Object.assign(data, clone(values));
    },
    async remove(keys) { for (const key of typeof keys === "string" ? [keys] : keys) delete data[key]; },
  };
  const browser = {
    storage: { local: storage },
    permissions: { contains: async () => true },
    runtime: { getURL: (p) => "moz-extension://test/" + p, getManifest: () => require("../manifest.json"),
      onMessage: listeners, onInstalled, onStartup: event() },
    alarms: { create: async () => {}, onAlarm: event() },
    tabs: {
      query: async () => pages.map((p, id) => ({ id, url: p.url, cookieStoreId: p.cookieStoreId })),
      sendMessage: async (id, message) => {
        for (const fn of pages[id].listeners.listeners) {
          const result = fn(clone(message));
          if (result !== undefined) return result;
        }
      },
    },
  };
  const ctx = vm.createContext({ browser, crypto, structuredClone, TextEncoder, TextDecoder, URL, URLSearchParams,
    Uint8Array, btoa, AbortSignal, fetch: remote.fetch.bind(remote) });
  for (const name of ["lib.js", "sync.js", "oauth-config.js", "google-drive.js", "webhook.js", "background.js"]) run(ctx, name);
  ctx.WUWA_OAUTH = { clientId: "123-test.apps.googleusercontent.com", clientSecret: "desktop-public-config" };
  const send = async (message, sender = { url: "moz-extension://test/popup.html" }) => {
    return plain(await listeners.listeners[0](clone(message), sender));
  };
  async function ok(message) {
    const result = await send(message);
    assert.equal(result?.error, undefined);
    return result;
  }
  function page(found, options = {}) {
    const id = pages.length;
    const values = options.values || new Map();
    if (found !== null) values.set("wuwa-map-found", JSON.stringify(found));
    const p = { url: options.url || "https://www.wuwabuild.com/map", cookieStoreId: options.cookieStoreId,
      listeners: event(), values, reloads: 0 };
    pages.push(p);
    const localStorage = {
      getItem: (k) => values.get(k) ?? null,
      setItem: (k, v) => values.set(k, v),
    };
    const cbrowser = { runtime: { onMessage: p.listeners, sendMessage: async (message) => {
      const response = await send(message, { url: p.url, tab: { id, cookieStoreId: options.cookieStoreId } });
      if (message.type === "page-sync" && p.beforeResponse) await p.beforeResponse(response);
      return response;
    } } };
    const cctx = vm.createContext({ browser: cbrowser, localStorage, setTimeout,
      setInterval: (fn) => { p.tick = fn; }, window: { addEventListener() {} },
      location: { pathname: "/map", reload: () => { p.reloads++; } } });
    run(cctx, "lib.js");
    run(cctx, "content.js");
    p.capture = () => browser.tabs.sendMessage(id, { type: "capture" });
    p.found = () => JSON.parse(values.get("wuwa-map-found") ?? "null");
    p.edit = (next) => values.set("wuwa-map-found", JSON.stringify(next));
    return p;
  }
  return { data, ctx, storage, send, ok, page,
    async enable() {
      data.driveAuth = { accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 3600000 };
      await ok({ type: "drive-sync" });
    },
    async sync() { return ok({ type: "drive-sync" }); },
  };
}

test("offline additions on separate devices converge", () => {
  const S = core();
  const a = S.create("a");
  const b = S.create("b");
  S.edit(a, [["map::1", true]]);
  S.edit(b, [["map::2", true]]);
  S.merge(a, S.payload(b));
  S.merge(b, S.payload(a));
  assert.deepEqual(plain(S.found(a)), ["map::1", "map::2"]);
  assert.deepEqual(plain(S.found(a)), plain(S.found(b)));
});

test("deletions survive stale backup and old device snapshots", () => {
  const S = core();
  const a = S.create("a", ["map::1"]);
  const stale = S.payload(a);
  S.replace(a, []);
  S.merge(a, stale);
  S.merge(a, S.payload(S.create("z", ["map::1"])));
  assert.deepEqual(plain(S.found(a)), []);
});

test("concurrent changes to the same marker resolve deterministically", () => {
  const S = core();
  const a = S.create("a", ["map::1"]);
  const b = S.create("b", ["map::1"]);
  S.replace(a, []);
  S.replace(b, []);
  S.replace(b, ["map::1"]);
  const pa = S.payload(a), pb = S.payload(b);
  S.merge(a, pb);
  S.merge(b, pa);
  assert.deepEqual(plain(S.found(a)), plain(S.found(b)));
  assert.deepEqual(plain(S.found(a)), ["map::1"]);
});

test("fresh change after receiving a deletion wins over the deletion", () => {
  const S = core();
  const a = S.create("a", ["map::1"]);
  const b = S.create("b");
  S.replace(a, []);
  S.merge(b, S.payload(a));
  S.replace(b, ["map::1"]);
  S.merge(a, S.payload(b));
  assert.deepEqual(plain(S.found(a)), ["map::1"]);
});

test("missing site data and first observation do not erase cloud state", () => {
  const S = core();
  const state = S.create("a", ["map::1"]);
  S.observe(state, "origin", null);
  S.observe(state, "origin", []);
  assert.deepEqual(plain(S.found(state)), ["map::1"]);
  S.observe(state, "origin", ["map::1"]);
  S.observe(state, "origin", []);
  assert.deepEqual(plain(S.found(state)), []);
});

test("invalid cloud payloads are rejected before mutation", () => {
  const S = core();
  const state = S.create("a", ["map::1"]);
  const before = JSON.stringify(state);
  for (const record of [["x", [true, 1, "a"]], ["map::1", [true, -1, "a"]],
    ["map::1", ["false", 1, "a"]], ["map::1", [false, 2 ** 50, "a"]]]) {
    assert.throws(() => S.merge(state, { app: S.APP, version: 2, device: "b", records: [record] }));
    assert.equal(JSON.stringify(state), before);
  }
});

test("random merge orders and duplicate deliveries converge", () => {
  const S = core();
  const states = ["a", "b", "c"].map((id) => S.create(id));
  let seed = 19;
  const rand = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  for (let i = 0; i < 300; i++) {
    const target = states[rand(3)];
    if (rand(3)) S.edit(target, [["map::" + rand(20), Boolean(rand(2))]]);
    else S.merge(target, S.payload(states[rand(3)]));
  }
  const all = states.map((s) => S.payload(s));
  for (let i = 0; i < states.length; i++) for (const snapshot of [...all.slice(i), ...all.slice(0, i), ...all]) S.merge(states[i], snapshot);
  assert.deepEqual(plain(states[0].records), plain(states[1].records));
  assert.deepEqual(plain(states[0].records), plain(states[2].records));
});

test("legacy backup and pending replacement migrate without losing pending intent", async () => {
  const d = device(cloud(), { backup: { found: ["map::old"] }, pending: { found: ["map::new"] } });
  const p = d.page(["map::old"]);
  await p.capture();
  assert.deepEqual(p.found(), ["map::new"]);
  assert.deepEqual(d.data.backup.found, ["map::new"]);
  assert.equal(d.data.pending, undefined);
});

test("two devices sync additions, removals, offline changes and imported replacements", async () => {
  const remote = cloud(), a = device(remote), b = device(remote);
  const pa = a.page(["map::1"]), pb = b.page([]);
  await pa.capture(); await pb.capture();
  await a.enable(); await b.enable(); await pb.capture();
  assert.deepEqual(pb.found(), ["map::1"]);
  pa.edit(["map::1", "map::2"]);
  pb.edit([]);
  await pa.capture(); await pb.capture();
  await b.sync(); await a.sync(); await b.sync();
  await pa.capture(); await pb.capture();
  assert.deepEqual(pa.found(), ["map::2"]);
  assert.deepEqual(pb.found(), ["map::2"]);
  remote.offline = true;
  pa.edit(["map::2", "map::offline"]);
  await pa.capture();
  const failed = await a.send({ type: "drive-sync" });
  assert.match(failed.error, /Нет связи/);
  assert.deepEqual(a.data.backup.found, ["map::2", "map::offline"]);
  remote.offline = false;
  await a.sync(); await b.sync(); await pb.capture();
  assert.deepEqual(pb.found(), ["map::2", "map::offline"]);
  await a.ok({ type: "progress-apply", mode: "replace", found: ["map::imported"] });
  await a.sync(); await b.sync(); await pb.capture();
  assert.deepEqual(pb.found(), ["map::imported"]);
  assert.ok(a.data.beforeSync);
});

test("failed uploads keep local changes and retry without user intervention", async () => {
  const remote = cloud(), d = device(remote), p = d.page(["map::1"]);
  await p.capture(); await d.enable();
  p.edit(["map::2"]); await p.capture();
  remote.failWrite = true;
  assert.match((await d.send({ type: "drive-sync" })).error, /503/);
  assert.deepEqual(d.data.backup.found, ["map::2"]);
  remote.failWrite = false;
  await d.sync();
  const other = device(remote), op = other.page([]);
  await op.capture(); await other.enable(); await op.capture();
  assert.deepEqual(op.found(), ["map::2"]);
});

test("lost create response does not produce duplicate device files on retry", async () => {
  const remote = cloud(), d = device(remote), p = d.page(["map::1"]);
  await p.capture();
  remote.dropCreateReply = true;
  d.data.driveAuth = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600000 };
  assert.ok((await d.send({ type: "drive-sync" })).error);
  assert.equal(remote.files.size, 1);
  await d.sync();
  assert.equal(remote.files.size, 1);
});

test("corrupt remote JSON stops publication and preserves local backup", async () => {
  const remote = cloud(), d = device(remote), p = d.page(["map::1"]);
  await p.capture(); await d.enable();
  remote.files.set("bad", { name: "wuwa-map-progress-v2-bad.json", payload: { version: 99 } });
  const writesBefore = remote.calls.filter((c) => c.method !== "GET").length;
  const result = await d.send({ type: "drive-sync" });
  assert.match(result.error, /Повреждён/);
  assert.deepEqual(d.data.backup.found, ["map::1"]);
  assert.equal(remote.calls.filter((c) => c.method !== "GET").length, writesBefore);
});

test("disconnect stops all later cloud calls without deleting progress", async () => {
  const remote = cloud(), d = device(remote), p = d.page(["map::1"]);
  await p.capture(); await d.enable();
  await d.ok({ type: "drive-disconnect" });
  const before = remote.calls.length;
  assert.match((await d.send({ type: "drive-sync" })).error, /подключите/);
  assert.equal(remote.calls.length, before);
  assert.equal(d.data.driveAuth, undefined);
  assert.deepEqual(d.data.backup.found, ["map::1"]);
  assert.equal(remote.files.size, 1);
});

test("expired access token refreshes without opening login", async () => {
  const remote = cloud(), d = device(remote);
  await d.ok({ type: "progress-init" });
  d.data.driveAuth = { accessToken: "old", refreshToken: "keep", expiresAt: 0 };
  await d.sync();
  assert.equal(d.data.driveAuth.accessToken, "refreshed");
  assert.equal(d.data.driveAuth.refreshToken, "keep");
});

test("storage failure does not suppress retry for the same site changes", async () => {
  const d = device(cloud()), p = d.page(["map::1"]);
  await p.capture();
  p.edit(["map::1", "map::2"]);
  d.storage.failNext = true;
  const result = await p.capture();
  assert.ok(result.error);
  await p.capture();
  assert.deepEqual(d.data.backup.found, ["map::1", "map::2"]);
});

test("cloud serialization contains only marker records, never auth or page metadata", async () => {
  const remote = cloud(), d = device(remote), p = d.page(["map::1"]);
  await p.capture(); await d.enable();
  const payload = [...remote.files.values()][0].payload;
  assert.deepEqual(Object.keys(payload).sort(), ["app", "device", "records", "version"]);
  assert.equal(JSON.stringify(payload).includes("accessToken"), false);
});

test("legacy JSON export and import formats are still supported", () => {
  const ctx = vm.createContext({}); run(ctx, "lib.js");
  for (const text of [JSON.stringify(["map::1"]), JSON.stringify({ found: ["map::1"] }),
    JSON.stringify({ "wuwa-map-found": '["map::1"]' }), JSON.stringify(ctx.WuwaProgress.exportPayload(["map::1"]))]) {
    assert.deepEqual(plain(ctx.WuwaProgress.parseProgressFile(text)), ["map::1"]);
  }
});

test("same-counter opposite edits converge using a stable device tie break", () => {
  const S = core();
  const a = S.create("a", ["map::1"]), b = S.create("b");
  S.replace(a, []);
  S.replace(b, ["map::1"]);
  assert.equal(a.clock, b.clock);
  const pa = S.payload(a), pb = S.payload(b);
  S.merge(a, pb); S.merge(b, pa);
  assert.deepEqual(plain(a.records), plain(b.records));
  assert.deepEqual(plain(S.found(a)), ["map::1"]);
});

test("user edits while a page reply is pending are preserved", async () => {
  const d = device(cloud()), p = d.page(["map::1"]);
  await p.capture();
  let fired = false;
  p.beforeResponse = async () => {
    if (!fired) { fired = true; p.edit(["map::1", "map::new"]); }
  };
  await p.capture(); await p.capture();
  assert.deepEqual(p.found(), ["map::1", "map::new"]);
  assert.deepEqual(d.data.backup.found, ["map::1", "map::new"]);
});

test("applying an old cloud reply is not mistaken for a fresh user edit", async () => {
  const d = device(cloud()), p = d.page(["map::1"]);
  await p.capture();
  await vm.runInContext('serial(async () => { const s = await load(); S.replace(s, ["map::1", "map::2"]); await save(s); })', d.ctx);
  let fired = false;
  p.beforeResponse = async () => {
    if (!fired) {
      fired = true;
      await vm.runInContext('serial(async () => { const s = await load(); S.replace(s, ["map::1"]); await save(s); })', d.ctx);
    }
  };
  await p.capture(); await p.capture();
  assert.deepEqual(p.found(), ["map::1"]);
  assert.deepEqual(d.data.backup.found, ["map::1"]);
});

test("two tabs sharing site storage do not turn mirrored changes into user edits", async () => {
  const d = device(cloud()), values = new Map();
  const p = d.page(["map::1"], { values });
  const q = d.page(["map::1"], { values });
  await p.capture(); await q.capture();
  await d.ok({ type: "progress-apply", mode: "replace", found: ["map::2"] });
  await Promise.all([p.capture(), q.capture()]);
  assert.deepEqual(p.found(), ["map::2"]);
  assert.deepEqual(d.data.backup.found, ["map::2"]);
});

test("restart retains queued offline changes and device identity", async () => {
  const remote = cloud(), a = device(remote), p = a.page(["map::1"]);
  await p.capture(); await a.enable();
  p.edit(["map::offline"]); await p.capture();
  const b = device(remote, a.data), q = b.page(p.found(), { values: new Map(p.values) });
  await q.capture(); await b.sync();
  assert.equal(b.data.syncState.device, a.data.syncState.device);
  assert.deepEqual(b.data.backup.found, ["map::offline"]);
});

test("disconnect during an in-flight download prevents upload and late re-login", async () => {
  const remote = cloud();
  let started, release;
  const ready = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const normal = remote.fetch.bind(remote);
  remote.fetch = async (url, options) => {
    if (url.includes("/drive/v3/files?")) { started(); await gate; }
    return normal(url, options);
  };
  const d = device(remote);
  d.data.driveAuth = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600000 };
  const pending = d.send({ type: "drive-sync" });
  await ready;
  await d.ok({ type: "drive-disconnect" });
  release();
  assert.ok((await pending).error);
  assert.equal(remote.files.size, 0);
  assert.equal(d.data.driveAuth, undefined);
  assert.equal(d.data.driveStatus.connected, false);
});

function oauthHarness(mode = "ok") {
  const tokenCalls = [];
  let authURL;
  const browser = { identity: {
    getRedirectURL: () => "https://extension-id.extensions.allizom.org/",
    launchWebAuthFlow: async ({ url }) => {
      authURL = new URL(url);
      const redirect = new URL(authURL.searchParams.get("redirect_uri"));
      redirect.searchParams.set("state", mode === "bad-state" ? "wrong" : authURL.searchParams.get("state"));
      redirect.searchParams.set("code", "authorization-code");
      return redirect.href;
    },
  } };
  const ctx = vm.createContext({ browser, crypto, URL, URLSearchParams, TextEncoder, Uint8Array, btoa, AbortSignal,
    WUWA_OAUTH: { clientId: "123-test.apps.googleusercontent.com", clientSecret: "public-desktop-config" },
    fetch: async (url, options) => {
      tokenCalls.push({ url, params: new URLSearchParams(options.body) });
      return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600,
        scope: mode === "wrong-scope" ? "email" : "https://www.googleapis.com/auth/drive.appdata" });
    },
  });
  run(ctx, "google-drive.js");
  return { ctx, tokenCalls, get authURL() { return authURL; } };
}

test("Google login uses PKCE, validates state, and requests offline appdata only", async () => {
  const h = oauthHarness();
  const auth = await h.ctx.WuwaDrive.authorize();
  assert.equal(auth.refreshToken, "refresh");
  assert.equal(h.authURL.searchParams.get("access_type"), "offline");
  assert.equal(h.authURL.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.appdata");
  assert.equal(h.authURL.searchParams.get("code_challenge_method"), "S256");
  const verifier = h.tokenCalls[0].params.get("code_verifier");
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  assert.equal(h.authURL.searchParams.get("code_challenge"), hash);
  assert.equal(h.tokenCalls[0].params.get("redirect_uri"), "http://127.0.0.1/mozoauth2/extension-id");
});

test("forged OAuth state is rejected without exchanging the code", async () => {
  const h = oauthHarness("bad-state");
  await assert.rejects(h.ctx.WuwaDrive.authorize(), /проверить ответ/);
  assert.equal(h.tokenCalls.length, 0);
});

test("missing Drive permission in OAuth response is rejected", async () => {
  const h = oauthHarness("wrong-scope");
  await assert.rejects(h.ctx.WuwaDrive.authorize(), /не предоставил доступ/);
});

test("reinstall with old site metadata keeps existing site progress", async () => {
  const a = device(cloud()), p = a.page(["map::1"]);
  await p.capture();
  await a.ok({ type: "progress-apply", mode: "replace", found: ["map::2"] });
  await p.capture();
  assert.ok(p.values.get("wuwa-map-progress-applied"));
  const b = device(cloud()), q = b.page(p.found(), { values: new Map(p.values) });
  await q.capture();
  assert.deepEqual(q.found(), ["map::2"]);
  assert.deepEqual(b.data.backup.found, ["map::2"]);
  assert.notEqual(a.data.syncState.device, b.data.syncState.device);
});

async function popup(d, inTab = true) {
  const elements = new Map([...source("popup.html").matchAll(/id="([^"]+)"/g)].map((m) => ["#" + m[1], element()]));
  function element() {
    return { dataset: {}, listeners: {}, textContent: "", value: "", files: [], hidden: false,
      addEventListener(type, fn) { this.listeners[type] = fn; },
      setAttribute() {}, replaceChildren() {}, append() {}, click() {}, remove() {} };
  }
  const base = d.ctx.browser;
  const downloads = [], requestedPermissions = [], createdTabs = [];
  let closed = false;
  class TestURL extends URL {
    static createObjectURL(blob) { downloads.push(blob); return "blob:test"; }
    static revokeObjectURL() {}
  }
  const browser = { ...base, storage: { ...base.storage, onChanged: event() },
    runtime: { ...base.runtime, sendMessage: d.send },
    tabs: { ...base.tabs, create: async (opts) => { createdTabs.push(opts); } },
    permissions: { ...base.permissions, request: async (req) => {
      assert.ok(inTab, "should not prompt inside toolbar popup");
      requestedPermissions.push(req);
      return true;
    } } };
  const ctx = vm.createContext({ browser, URL: TestURL, URLSearchParams, Blob,
    location: { search: inTab ? "?tab=1" : "" }, confirm: () => true, window: { close() { closed = true; } },
    document: { querySelector(selector) {
      assert.ok(elements.has(selector), "Missing popup element " + selector);
      return elements.get(selector);
    }, createElement: element, body: element() },
  });
  for (const f of ["lib.js", "oauth-config.js", "google-drive.js", "webhook.js", "popup.js"]) {
    if (f !== "oauth-config.js" || d.ctx.WUWA_OAUTH) run(ctx, f);
  }
  await vm.runInContext("initialize()", ctx);
  return { elements, ctx, downloads, requestedPermissions, createdTabs, get closed() { return closed; } };
}

test("popup initializes and preserves file import and Drive controls", async () => {
  const d = device(cloud()), p = d.page(["map::1"]);
  d.ctx.WUWA_OAUTH = undefined;
  await p.capture();
  const { elements, requestedPermissions } = await popup(d);
  assert.equal(elements.get("#drive-line").textContent, "Не подключён");
  assert.equal(elements.get("#drive-sync").disabled, true);
  assert.equal(elements.get("#drive-connect").disabled, true);
  await elements.get("#drive-connect").listeners.click();
  assert.equal(requestedPermissions.length, 0);
  await elements.get("#replace").listeners.click();
  elements.get("#file").files = [{ text: async () => '["map::imported"]' }];
  await elements.get("#file").listeners.change();
  await p.capture();
  assert.deepEqual(d.data.backup.found, ["map::imported"]);
  await elements.get("#merge").listeners.click();
  elements.get("#file").files = [{ text: async () => '["map::extra"]' }];
  await elements.get("#file").listeners.change();
  await p.capture();
  assert.deepEqual(d.data.backup.found, ["map::extra", "map::imported"]);
});

test("Drive setup requires a Desktop client and does not expose malformed file contents", async () => {
  const d = device(cloud());
  d.ctx.WUWA_OAUTH = undefined;
  const toolbar = await popup(d, false);
  assert.equal(toolbar.elements.get("#drive-fields").hidden, true);
  await toolbar.elements.get("#drive-connect").listeners.click();
  assert.match(toolbar.createdTabs[0].url, /tab=1&provider=drive/);
  const { elements, requestedPermissions } = await popup(d);
  const input = elements.get("#drive-client");
  assert.equal(elements.get("#drive-fields").hidden, false);
  for (const text of ['{"private-data"', '{"web":{}}', '["map::1"]',
    '{"installed":{"client_id":"123-demo.apps.googleusercontent.com"}}', "x".repeat(16385)]) {
    input.files = [new Blob([text])];
    await input.listeners.change();
    assert.equal(elements.get("#drive-connect").disabled, true);
    assert.equal(elements.get("#status").dataset.kind, "bad");
    assert.doesNotMatch(elements.get("#status").textContent, /private-data/);
  }
  assert.equal(requestedPermissions.length, 0);
  assert.equal(d.data.driveAuth, undefined);
});

test("imported Drive client survives restart and refresh, stays private and is removed on disconnect", async () => {
  const remote = cloud(), calls = [];
  const normal = remote.fetch.bind(remote);
  remote.fetch = async (url, opts) => {
    if (url !== "https://oauth2.googleapis.com/token") return normal(url, opts);
    calls.push(new URLSearchParams(opts.body));
    return Response.json({ access_token: "access", expires_in: 3600,
      refresh_token: calls.length === 1 ? "refresh" : undefined });
  };
  const d = device(remote);
  d.ctx.WUWA_OAUTH = undefined;
  const h = oauthHarness();
  d.ctx.browser.identity = h.ctx.browser.identity;
  const { elements } = await popup(d);
  const input = elements.get("#drive-client");
  const installed = { client_id: "321-local.apps.googleusercontent.com", client_secret: "test-local-value",
    token_uri: "https://unused.invalid/", auth_uri: "https://unused.invalid/" };
  input.files = [new Blob([JSON.stringify({ installed })])];
  await input.listeners.change();
  assert.equal(elements.get("#drive-connect").disabled, false);
  assert.equal(d.data.driveAuth, undefined);
  await elements.get("#drive-connect").listeners.click();
  assert.equal(h.authURL.hostname, "accounts.google.com");
  assert.equal(h.authURL.searchParams.get("client_id"), installed.client_id);
  assert.equal(h.authURL.href.includes(installed.client_secret), false);
  assert.equal(d.data.driveAuth.refreshToken, "refresh");
  const b = device(remote, d.data);
  b.ctx.WUWA_OAUTH = undefined;
  b.data.driveAuth.expiresAt = 0;
  await b.sync();
  assert.deepEqual(calls.map(c => c.get("grant_type")), ["authorization_code", "refresh_token"]);
  for (const c of calls) assert.equal(c.get("client_secret"), installed.client_secret);
  const info = await b.ok({ type: "sync-info" });
  assert.equal(info.driveStatus.configured, true);
  const reopened = await popup(b);
  assert.equal(reopened.elements.get("#drive-connect").disabled, false);
  assert.equal(JSON.stringify([info, await b.ok({ type: "progress-export" }), ...remote.files.values()])
    .includes(installed.client_secret), false);
  const saved = clone(b.data.driveAuth);
  b.ctx.browser.identity = oauthHarness("bad-state").ctx.browser.identity;
  const rejected = await b.send({ type: "drive-connect", config: { ...saved.client, clientSecret: "replacement" } });
  assert.match(rejected.error, /проверить ответ/);
  assert.deepEqual(b.data.driveAuth, saved);
  await b.ok({ type: "drive-disconnect" });
  assert.equal(JSON.stringify(b.data).includes(installed.client_secret), false);
});

test("a failed first Drive upload never saves the client or replaces the active webhook", async () => {
  const remote = cloud();
  const normal = remote.fetch.bind(remote);
  remote.fetch = async (url, opts) => url === "https://oauth2.googleapis.com/token"
    ? Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 })
    : normal(url, opts);
  remote.failWrite = true;
  const d = device(remote, { webhookConfig: { url: "https://example.com/hook" }, syncProvider: "webhook" });
  d.ctx.browser.identity = oauthHarness().ctx.browser.identity;
  const result = await d.send({ type: "drive-connect", config: {
    clientId: "123-demo.apps.googleusercontent.com", clientSecret: "rejected-value",
  } });
  assert.match(result.error, /503/);
  assert.equal(d.data.driveAuth, undefined);
  assert.equal(d.data.syncProvider, "webhook");
  assert.equal(JSON.stringify(d.data).includes("rejected-value"), false);
});

test("unexpected site storage format stops sync and preserves progress on all devices", async () => {
  for (const mutated of [
    [{ map: "map", id: "1" }, { map: "map", id: "2" }],
    ["map/1", "map/2"],
    ["map::1", "map/2"],
  ]) {
    const remote = cloud(), a = device(remote), b = device(remote);
    const pa = a.page(["map::1", "map::2"]), pb = b.page([]);
    await pa.capture(); await pb.capture();
    await a.enable(); await b.enable(); await pb.capture();
    assert.deepEqual(pb.found(), ["map::1", "map::2"]);
    const writesBefore = remote.calls.filter((c) => c.method !== "GET").length;
    pa.values.set("wuwa-map-found", JSON.stringify(mutated));
    const cap = await pa.capture();
    assert.match(cap.error, /Неизвестный формат/);
    const syncRes = await a.send({ type: "drive-sync" });
    assert.match(syncRes.error, /Неизвестный формат/);
    assert.equal(remote.calls.filter((c) => c.method !== "GET").length, writesBefore);
    await b.sync(); await pb.capture();
    assert.deepEqual(a.data.backup.found, ["map::1", "map::2"]);
    assert.deepEqual(b.data.backup.found, ["map::1", "map::2"]);
    assert.deepEqual(pb.found(), ["map::1", "map::2"]);
  }
});

test("backup history keeps up to 5 previous snapshots including site wipes", async () => {
  const d = device(cloud()), p = d.page(["map::1", "map::2"]);
  await p.capture();
  await p.capture();
  p.edit([]);
  await p.capture();
  await p.capture();
  assert.deepEqual(d.data.backup.found, []);
  assert.deepEqual(d.data.beforeSync.found, ["map::1", "map::2"]);
  assert.deepEqual(d.data.backupHistory.map((s) => s.found), [["map::1", "map::2"]]);

  for (let i = 1; i <= 6; i++) {
    await d.ok({ type: "progress-apply", mode: "replace", found: ["map::v" + i] });
  }
  assert.equal(d.data.backupHistory.length, 5);
  assert.deepEqual(
    d.data.backupHistory.map((s) => s.found),
    [["map::v5"], ["map::v4"], ["map::v3"], ["map::v2"], ["map::v1"]]
  );
  assert.deepEqual(d.data.beforeSync.found, ["map::v5"]);
});

function webhookServer(expectedToken = "secret-token") {
  const rows = new Map();
  return {
    rows,
    calls: [],
    offline: false,
    corruptNext: false,
    async fetch(url, options = {}) {
      const method = options.method || "GET";
      const headers = options.headers || {};
      this.calls.push({ url, method, headers });
      if (this.offline) throw new Error("offline");
      if (headers["X-Sync-Token"] !== expectedToken) return new Response("unauthorized", { status: 401 });
      const u = new URL(url);
      if (method === "GET") {
        if (this.corruptNext) { this.corruptNext = false; return new Response("not-json", { status: 200 }); }
        const game = u.searchParams.get("game") || "wuwa";
        const snapshots = [...rows.values()].filter((r) => r.game === game).map((r) => r.payload);
        return Response.json({ snapshots });
      }
      if (method === "POST") {
        const body = JSON.parse(options.body);
        rows.set(body.game + ":" + body.device, { game: body.game, payload: body.payload });
        return Response.json({ ok: true });
      }
      return new Response("", { status: 405 });
    },
  };
}

test("two devices sync additions, removals and offline changes via n8n webhook with Header Auth", async () => {
  const server = webhookServer("top-secret");
  const config = { url: "https://n8n.example.com/webhook/wuwa-map-sync", token: "top-secret" };
  const a = device(server), b = device(server);
  const pa = a.page(["map::1"]), pb = b.page([]);
  await pa.capture(); await pa.capture();
  await pb.capture(); await pb.capture();

  await a.ok({ type: "webhook-connect", config });
  await b.ok({ type: "webhook-connect", config });
  await pb.capture(); await pb.capture();
  assert.deepEqual(pb.found(), ["map::1"]);

  // Redundant sync does not POST unchanged state
  const postsBefore = server.calls.filter((c) => c.method === "POST").length;
  await a.ok({ type: "webhook-sync" });
  assert.equal(server.calls.filter((c) => c.method === "POST").length, postsBefore);

  // Concurrent addition on A and removal on B converge
  pa.edit(["map::1", "map::2"]);
  pb.edit([]);
  await pa.capture(); await pa.capture();
  await pb.capture(); await pb.capture();
  await b.ok({ type: "webhook-sync" });
  await a.ok({ type: "webhook-sync" });
  await b.ok({ type: "webhook-sync" });
  await pa.capture(); await pa.capture();
  await pb.capture(); await pb.capture();
  assert.deepEqual(pa.found(), ["map::2"]);
  assert.deepEqual(pb.found(), ["map::2"]);

  // Offline edits retry cleanly once server returns
  server.offline = true;
  pa.edit(["map::2", "map::offline"]);
  await pa.capture(); await pa.capture();
  const failed = await a.send({ type: "webhook-sync" });
  assert.match(failed.error, /Нет связи с сервером/);
  server.offline = false;
  await a.ok({ type: "webhook-sync" });
  await b.ok({ type: "webhook-sync" });
  await pb.capture(); await pb.capture();
  assert.deepEqual(pb.found(), ["map::2", "map::offline"]);
});

test("webhook rejects non-HTTPS URLs, wrong token, corrupt JSON and missing host permission", async () => {
  const server = webhookServer("good-token");
  const d = device(server), p = d.page(["map::1"]);
  await p.capture(); await p.capture();

  const httpRes = await d.send({ type: "webhook-connect", config: { url: "http://n8n.example.com/webhook", token: "good-token" } });
  assert.match(httpRes.error, /https:\/\//);

  const badAuth = await d.send({ type: "webhook-connect", config: { url: "https://n8n.example.com/webhook/wuwa-map-sync", token: "wrong" } });
  assert.match(badAuth.error, /ключ доступа/);
  assert.equal(d.data.webhookConfig, undefined);
  assert.equal(d.data.webhookStatus.connected, false);

  await d.ok({ type: "webhook-connect", config: { url: "https://n8n.example.com/webhook/wuwa-map-sync", token: "good-token" } });
  server.corruptNext = true;
  const postsBefore = server.calls.filter((c) => c.method === "POST").length;
  const corruptRes = await d.send({ type: "webhook-sync" });
  assert.match(corruptRes.error, /повреждённый JSON/);
  assert.equal(server.calls.filter((c) => c.method === "POST").length, postsBefore);
  assert.deepEqual(d.data.backup.found, ["map::1"]);

  d.ctx.browser.permissions.contains = async (req) => !req.origins;
  const noPerm = await d.send({ type: "webhook-sync" });
  assert.match(noPerm.error, /разрешения Firefox/);
});

test("webhook disconnect keeps progress and requires explicit activation of Google Drive", async () => {
  const remote = cloud();
  const server = webhookServer("tok");
  const hybrid = {
    async fetch(url, options) {
      if (new URL(url).hostname === "n8n.example.com") return server.fetch(url, options);
      return remote.fetch(url, options);
    },
  };
  const d = device(hybrid), p = d.page(["map::1"]);
  await p.capture(); await p.capture();
  await d.enable();
  await d.ok({ type: "webhook-connect", config: { url: "https://n8n.example.com/webhook/wuwa-map-sync", token: "tok" } });
  assert.equal(d.data.syncProvider, "webhook");
  await d.ok({ type: "webhook-disconnect" });
  assert.equal(d.data.webhookConfig, undefined);
  assert.equal(d.data.syncProvider, "off");
  const driveCalls = remote.calls.length;
  await vm.runInContext("sync()", d.ctx);
  assert.equal(remote.calls.length, driveCalls);
  await d.ok({ type: "sync-provider-set", provider: "drive" });
  assert.equal(d.data.syncProvider, "drive");
  assert.deepEqual(d.data.backup.found, ["map::1"]);
  const webhookCallsBefore = server.calls.length;
  await d.sync();
  assert.equal(server.calls.length, webhookCallsBefore);
  assert.equal(remote.files.size, 1);
});

test("popup handles missing WUWA_OAUTH and connects webhook with dynamic host permission", async () => {
  const server = webhookServer("popup-token");
  const d = device(server), p = d.page(["map::1"]);
  await p.capture(); await p.capture();
  d.ctx.WUWA_OAUTH = undefined;
  const { elements, requestedPermissions } = await popup(d);
  elements.get("#webhook-url").value = "https://n8n.example.com/webhook/wuwa-map-sync";
  elements.get("#webhook-token").value = "popup-token";
  await elements.get("#webhook-connect").listeners.click();
  assert.equal(requestedPermissions.length, 1);
  assert.deepEqual(plain(requestedPermissions[0].origins), ["https://n8n.example.com/*"]);
  assert.equal(d.data.webhookStatus.connected, true);
  assert.equal(server.rows.size, 1);
});

test("toolbar popup opens full tab for webhook setup instead of losing input on close", async () => {
  const d = device(webhookServer("tok")), p = d.page(["map::1"]);
  await p.capture(); await p.capture();
  const ui = await popup(d, false);
  const { elements, createdTabs } = ui;
  assert.equal(elements.get("#webhook-fields").hidden, true);
  await elements.get("#webhook-connect").listeners.click();
  assert.equal(createdTabs.length, 1);
  assert.equal(createdTabs[0].url, "moz-extension://test/popup.html?tab=1&provider=webhook");
  assert.equal(ui.closed, true);
});

const config = { url: "https://n8n.example.com:8443/webhook/wuwa-map-sync", token: "secret-token" };
const connectServer = { type: "webhook-connect", config };
const replace = (...found) => ({ type: "progress-apply", mode: "replace", found });
const autoSync = (d) => vm.runInContext("sync()", d.ctx);
const hybrid = (drive, server) => ({
  fetch(url, opts) {
    return (new URL(url).hostname === "n8n.example.com" ? server : drive).fetch(url, opts);
  },
});

test("failed connection cannot transfer remote deletions to another service or replace working settings", async () => {
  const drive = cloud(), server = webhookServer(), d = device(hybrid(drive, server));
  const p = d.page(["map::keep"]);
  await p.capture();
  await d.enable();
  const S = core(), other = S.create("other", ["map::keep"]);
  S.replace(other, []);
  server.rows.set("wuwa:other", { game: "wuwa", payload: S.payload(other) });
  const fetch = server.fetch.bind(server);
  server.fetch = (url, opts) => opts.method === "POST" ? new Response("", { status: 500 }) : fetch(url, opts);
  assert.match((await d.send(connectServer)).error, /500/);
  assert.equal(d.data.webhookConfig, undefined);
  await autoSync(d);
  assert.deepEqual(d.data.backup.found, ["map::keep"]);
  assert.equal([...drive.files.values()][0].payload.records[0][1][0], true);

  server.fetch = fetch;
  await d.ok(connectServer);
  const previous = clone(d.data.webhookConfig);
  const wrong = { ...config, token: "wrong" };
  assert.match((await d.send({ ...connectServer, config: wrong })).error, /ключ доступа/);
  assert.deepEqual(d.data.webhookConfig, previous);
  await autoSync(d);
  assert.equal(d.data.webhookStatus.error, "");
});

test("fresh export reads taps and removals from the page even with the same popup open", async () => {
  const d = device(cloud()), p = d.page(["map::1"]);
  const { elements, downloads } = await popup(d);
  for (const found of [["map::1", "map::2"], ["map::2"]]) {
    p.edit(found);
    await elements.get("#export").listeners.click();
    assert.deepEqual(JSON.parse(await downloads.at(-1).text()).found, found);
  }
});

test("a missing key does not erase progress and a later tap rechecks a deleted marker", async () => {
  const d = device(webhookServer());
  await d.ok(connectServer);
  let scheduled = 0;
  d.ctx.setTimeout = (_, ms) => { assert.equal(ms, 3000); return ++scheduled; };
  d.ctx.clearTimeout = () => {};
  const p = d.page(null);
  await p.capture();
  p.edit(["map::1"]);
  await p.capture();
  assert.equal(scheduled, 1);
  p.edit([]);
  await p.capture();
  p.values.clear();
  await p.capture();
  p.edit(["map::1"]);
  await p.capture();
  assert.deepEqual(p.found(), ["map::1"]);
  assert.equal(scheduled, 3);
});

test("replacement before first visit survives restart, including an empty replacement", async () => {
  for (const found of [[], ["map::new"]]) {
    const d = device(cloud());
    await d.ok(replace(...found));
    const rebooted = device(cloud(), d.data), p = rebooted.page(["map::old"]);
    await p.capture();
    assert.deepEqual(p.found(), found);
    p.edit([...found, "map::tap"]);
    await p.capture();
    assert.ok(rebooted.data.backup.found.includes("map::tap"));
    const later = rebooted.page(["map::another"], { cookieStoreId: "firefox-container-1" });
    await later.capture();
    assert.ok(rebooted.data.backup.found.includes("map::another"));
  }
});

test("container and default pages converge without rewriting unchanged storage", async () => {
  const d = device(cloud()), a = d.page(["a::1"], { cookieStoreId: "firefox-default" });
  await a.capture();
  const b = d.page(["b::1"], { cookieStoreId: "firefox-container-1" });
  await b.capture();
  await a.capture();
  await b.capture();
  assert.deepEqual(a.found(), ["a::1", "b::1"]);
  assert.deepEqual(b.found(), a.found());
  assert.ok(d.data.syncState.pages["https://www.wuwabuild.com"]);
  let writes = 0;
  const set = d.storage.set.bind(d.storage);
  d.storage.set = (patch) => { writes++; return set(patch); };
  for (let i = 0; i < 15; i++) await Promise.all([a.capture(), b.capture()]);
  assert.equal(writes, 0);
});

test("replacement supersedes unobserved edits in each closed store, then accepts fresh taps", async () => {
  for (const found of [["map::c"], []]) {
    const d = device(cloud());
    const container = { cookieStoreId: "firefox-container-1" };
    const a = d.page(["map::a"]), b = d.page(["map::a"], container);
    await a.capture(); await b.capture();
    a.edit(["map::a", "map::b"]);
    b.edit(["map::a", "map::other"]);
    const closed = device(cloud(), d.data);
    await closed.ok(replace(...found));
    const restarted = device(cloud(), closed.data);
    const q = restarted.page(null, { ...container, values: b.values });
    await q.capture();
    assert.deepEqual(q.found(), found);
    q.edit([...found, "map::tap"]);
    await q.capture();
    const p = restarted.page(null, { values: a.values });
    await p.capture();
    assert.deepEqual(p.found(), [...found, "map::tap"]);
    assert.deepEqual(restarted.data.backup.found, p.found());
  }
});

test("opening the bare domain does not consume a pending replacement for www", async () => {
  const d = device(cloud());
  await d.ok(replace("map::new"));
  const bare = d.page(null, { url: "https://wuwabuild.com/" });
  await bare.capture();
  const p = d.page(["map::old"]);
  await p.capture();
  assert.deepEqual(p.found(), ["map::new"]);
  p.edit(["map::new", "map::tap"]);
  await p.capture();
  await bare.capture();
  assert.deepEqual(bare.found(), ["map::new", "map::tap"]);
});

test("a failed page write reports partial import and retries the saved replacement", async () => {
  const d = device(cloud()), p = d.page(["map::old"]);
  const ui = await popup(d);
  const set = p.values.set.bind(p.values);
  p.values.set = (key, value) => {
    if (key === "wuwa-map-found") throw new Error("QuotaExceededError");
    return set(key, value);
  };
  await vm.runInContext('applyFound(["map::new"], "Заменено.")', ui.ctx);
  assert.equal(ui.elements.get("#status").dataset.kind, "bad");
  assert.match(ui.elements.get("#status").textContent, /сохранён.*карт/i);
  assert.deepEqual(p.found(), ["map::old"]);
  assert.deepEqual(d.data.backup.found, ["map::new"]);
  p.values.set = set;
  await p.capture();
  assert.deepEqual(p.found(), ["map::new"]);
});

test("provider tabs are only views, credentials are cleared and ports stay in request URLs", async () => {
  const drive = cloud(), server = webhookServer(), d = device(hybrid(drive, server));
  await d.enable();
  await d.ok(connectServer);
  const { elements, ctx } = await popup(d);
  const token = elements.get("#webhook-token");
  assert.equal(token.value, "");
  token.value = "typed";
  elements.get("#webhook-url").listeners.input();
  assert.equal(token.value, "");
  await elements.get("#tab-drive").listeners.click();
  const before = drive.calls.length;
  await autoSync(d);
  assert.equal(d.data.syncProvider, "webhook");
  assert.equal(drive.calls.length, before);
  assert.equal(new URL(server.calls.at(-1).url).port, "8443");
  assert.deepEqual(plain(ctx.WuwaWebhook.hostPermission(config).origins), ["https://n8n.example.com/*"]);
  await elements.get("#drive-activate").listeners.click();
  assert.equal(d.data.syncProvider, "drive");
  await elements.get("#drive-disconnect").listeners.click();
  assert.equal(d.data.syncProvider, "off");
  token.value = "typed";
  await elements.get("#webhook-disconnect").listeners.click();
  assert.equal(token.value, "");
});

test("webhook rejects missing lists and unconfirmed writes and forbids redirects", async () => {
  for (const response of [null, "<html>login</html>", '{"ok":false}', "{}"]) {
    const calls = [];
    const d = device({ async fetch(url, opts) {
      calls.push(opts);
      if (response === null) return new Response(null, { status: 204 });
      return opts.method === "GET" ? Response.json({ snapshots: [] }) : new Response(response);
    } });
    assert.ok((await d.send(connectServer)).error);
    assert.equal(calls.length, response === null ? 1 : 2);
    assert.ok(calls.every((o) => o.redirect === "error"));
    assert.equal(d.data.webhookStatus.lastSync, undefined);
    assert.equal(d.data.webhookConfig, undefined);
  }
});

test("record limit counts historical removals and rejects the edit before mutation", async () => {
  const S = core(), state = S.create("local", Array.from({ length: 100000 }, (_, i) => "map::" + i));
  assert.throws(() => S.replace(state, ["map::extra"]), /100 000/);
  assert.equal(state.clock, 0);
  assert.equal(state.records["map::0"][0], true);
  assert.throws(() => S.observe(state, "new", ["other::1"]), /100 000/);
  assert.equal(state.pages.new, undefined);
  assert.throws(() => S.merge(state, S.payload(S.create("other", ["other::1"]))), /100 000/);
  S.validate(S.payload(state));
});

test("corrupt site still allows backup download and explicit repair only", async () => {
  const d = device(cloud()), p = d.page(["map::a"]);
  await p.capture();
  p.values.set("wuwa-map-found", "broken");
  const { elements, downloads } = await popup(d);
  assert.equal(elements.get("#restore").disabled, false);
  await elements.get("#export").listeners.click();
  assert.deepEqual(JSON.parse(await downloads[0].text()).found, ["map::a"]);
  assert.ok((await d.send(replace("map::b"))).error);
  assert.equal(p.values.get("wuwa-map-found"), "broken");
  await elements.get("#restore").listeners.click();
  await p.capture();
  assert.deepEqual(p.found(), ["map::a"]);
});

test("simultaneous initial manual and scheduled sync create one Drive file", async () => {
  const remote = cloud(), d = device(remote);
  d.data.driveAuth = { accessToken: "access", expiresAt: Date.now() + 3600000 };
  await Promise.all([autoSync(d), d.sync()]);
  assert.equal(remote.files.size, 1);
});

for (const provider of ["drive", "webhook"]) {
  test(provider + " preserves the last tap across both download and upload", async () => {
    const remote = provider === "drive" ? cloud() : webhookServer();
    const payload = { app: core().APP, version: 2, device: "other", records: [["map::x", [false, 10, "other"]]] };
    if (remote.rows) remote.rows.set("wuwa:other", { game: "wuwa", payload });
    else remote.files.set("other", { appProperties: { device: "other" }, payload });
    const connect = (d) => remote.rows ? d.ok(connectServer) : d.enable();
    const d = device(remote), p = d.page([]);
    await p.capture();
    const fetch = d.ctx.fetch;
    let tapped = false, removed = false;
    d.ctx.fetch = async (url, opts = {}) => {
      if (!tapped) {
        tapped = true;
        p.edit(["map::x"]);
        await p.capture();
      } else if (!removed && opts.method === "POST") {
        removed = true;
        p.edit([]);
        await p.capture();
      }
      return fetch(url, opts);
    };
    await connect(d);
    assert.ok(removed);
    await vm.runInContext("cloudQueue", d.ctx);
    await p.capture();
    assert.deepEqual(p.found(), []);
    assert.ok(d.data.syncState.records["map::x"][1] > 11);
    const second = device(remote), q = second.page([]);
    await q.capture();
    await connect(second);
    await q.capture();
    assert.deepEqual(q.found(), []);
  });
}

test("a stale page first seen during download cannot overrule an older deletion", async () => {
  const server = webhookServer(), d = device(server);
  const S = core(), other = S.create("other", ["map::stale"]);
  S.replace(other, []);
  server.rows.set("wuwa:other", { game: "wuwa", payload: S.payload(other) });
  let page;
  const fetch = d.ctx.fetch;
  d.ctx.fetch = async (url, opts) => {
    if (!page) {
      page = d.page(["map::stale", "map::unrelated"]);
      await page.capture();
    }
    return fetch(url, opts);
  };
  await d.ok(connectServer);
  assert.deepEqual(page.found(), ["map::unrelated"]);
});

test("a scheduler failure keeps a successful connection visible and retries scheduling", async () => {
  const d = device(webhookServer());
  let retry, calls = 0;
  d.ctx.setTimeout = (fn) => { retry = fn; return 1; };
  d.ctx.clearTimeout = () => {};
  d.ctx.browser.alarms.create = async () => { if (!calls++) throw new Error("alarm failure"); };
  const result = await d.ok(connectServer);
  assert.match(result.warning, /расписани/i);
  assert.equal(d.data.syncProvider, "webhook");
  assert.equal(d.data.webhookStatus.error, "");
  const ui = await popup(d);
  assert.match(ui.elements.get("#active-provider").textContent, /расписани/i);
  await retry();
  assert.equal(calls, 2);
  await vm.runInContext("renderDrive()", ui.ctx);
  assert.doesNotMatch(ui.elements.get("#active-provider").textContent, /расписани/i);
});

test("edits during upload and another provider's manual request each get a real pass", async () => {
  const drive = cloud(), server = webhookServer(), d = device(hybrid(drive, server));
  await d.enable();
  await d.ok(connectServer);
  const fetch = server.fetch.bind(server);
  let started, release;
  const ready = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  server.fetch = async (url, opts) => {
    if (opts.method === "POST") { started(); await gate; }
    return fetch(url, opts);
  };
  await d.ok(replace("map::1"));
  const writing = autoSync(d);
  await ready;
  await d.ok({ type: "progress-init" });
  assert.equal(d.data.driveStatus.syncing, false);
  assert.equal(d.data.webhookStatus.syncing, true);
  await d.ok(replace("map::1", "map::2"));
  const manual = d.sync();
  release();
  await Promise.all([writing, manual]);
  await vm.runInContext("cloudQueue", d.ctx);
  assert.equal([...drive.files.values()][0].payload.records.length, 2);
  assert.equal([...server.rows.values()][0].payload.records.length, 2);
});

test("jsonb key order does not trigger a write", async () => {
  const server = webhookServer(), d = device(server);
  await d.ok(connectServer);
  const row = [...server.rows.values()][0];
  const { app, device: id, records, version } = row.payload;
  row.payload = { app, device: id, records, version };
  for (let i = 0; i < 3; i++) await autoSync(d);
  assert.equal(server.calls.filter((c) => c.method === "POST").length, 1);
});

test("webhook pages are combined only after the final valid response", async () => {
  const S = core(), a = S.payload(S.create("a", ["map::1"])), b = S.payload(S.create("b", ["map::2"]));
  let broken = true;
  const d = device({ async fetch(url, opts) {
    if (opts.method === "POST") return Response.json({ ok: true });
    const after = new URL(url).searchParams.get("after");
    if (after === "") return Response.json({ snapshots: [a], next: "a" });
    assert.equal(after, "a");
    return Response.json(broken ? { snapshots: [a], next: "a" } : { snapshots: [b] });
  } });
  assert.match((await d.send(connectServer)).error, /страницы/);
  assert.deepEqual(d.data.backup.found, []);
  broken = false;
  await d.ok(connectServer);
  assert.deepEqual(d.data.backup.found, ["map::1", "map::2"]);
});

test("UTF-8 size limit stops downloads and both upload methods before sending oversized data", async () => {
  const server = webhookServer(), d = device(server), large = "я".repeat(8 * 1024 * 1024 + 1);
  const snapshot = { device: "a", records: [large] };
  await assert.rejects(d.ctx.WuwaSync.readText(new Response(large)), /16 МиБ/);
  await assert.rejects(new d.ctx.WuwaWebhook.WebhookClient(config).push(snapshot), /16 МиБ/);
  await assert.rejects(new d.ctx.WuwaDrive.Drive({}).write(null, snapshot), /16 МиБ/);
  assert.equal(server.calls.length, 0);
});

test("inherited object keys can be region names", () => {
  const d = device(cloud());
  const rows = d.ctx.WuwaProgress.summarize(["map::1", "constructor::2"]);
  assert.ok(rows.some((r) => r.name === "constructor"));
});
