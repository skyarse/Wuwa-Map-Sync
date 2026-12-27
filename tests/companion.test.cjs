const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const bridge = fs.readFileSync(path.resolve(__dirname, "../android/app/src/main/assets/map.js"), "utf8");

test("bridge checks origin and never overwrites a tap between read and reload", () => {
  const events = [];
  let markers = null;
  const origin = "https://www.wuwabuild.com";
  const page = {
    location: { origin }, addEventListener() {}, document: { addEventListener() {} }, setInterval() {},
    MapChannel: { postMessage: value => events.push(JSON.parse(value)) },
    localStorage: { getItem: () => markers, setItem: (_, value) => markers = value }
  };
  page.window = page.top = page;
  const install = vm.runInNewContext(bridge, page);
  install("wuwa-map-found", "https://invalid.example");
  assert.equal(page.companionApply, undefined);
  install("wuwa-map-found", origin);
  assert.deepEqual(events, [null]);
  markers = '["map::tap"]';
  assert.equal(page.companionApply(null, "[]"), false);
  assert.equal(markers, '["map::tap"]');
  assert.equal(page.companionApply(markers, '["map::tap","map::remote"]'), true);
  assert.deepEqual(events, [null, '["map::tap"]', markers]);
});

test("the Android contract fixture is the payload produced by Firefox", () => {
  const page = vm.createContext({});
  for (const file of ["lib.js", "sync.js"]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", file), "utf8"), page);
  }
  const engine = page.WuwaSync;
  const state = engine.create("firefox-1");
  engine.observe(state, "map", []);
  engine.observe(state, "map", ["huanglong::resonance-beacons:24", "rinascita::a"]);
  engine.observe(state, "map", ["huanglong::resonance-beacons:24"]);
  const fixture = fs.readFileSync(path.resolve(__dirname, "../android/app/src/test/resources/firefox.json"), "utf8");
  assert.equal(JSON.stringify(engine.payload(state)), fixture.trim());
});
