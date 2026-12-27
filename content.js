const { KEY, normalizeFound, sameFound } = globalThis.WuwaProgress;
let running = null;
let rerun = false;
const APPLIED_KEY = "wuwa-map-progress-applied";

function applied() {
  try { return JSON.parse(localStorage.getItem(APPLIED_KEY)); }
  catch { return null; }
}

function readRaw() {
  const raw = localStorage.getItem(KEY);
  if (raw == null) return null;
  try {
    return normalizeFound(JSON.parse(raw));
  } catch (error) {
    error.invalid = true;
    throw error;
  }
}

async function writePage({ found, token, device }) {
  localStorage.setItem(KEY, JSON.stringify(found));
  localStorage.setItem(APPLIED_KEY, JSON.stringify({ token, device, found }));
  const ack = await browser.runtime.sendMessage({ type: "page-sync", found, applied: applied() });
  if (ack?.error) throw new Error(ack.error);
  if (!Array.isArray(ack?.found)) throw new Error("Расширение не подтвердило запись");
  if (location.pathname === "/map" || location.pathname.startsWith("/map/")) {
    setTimeout(() => location.reload(), 0);
  }
}

async function syncFromPage() {
  if (running) { rerun = true; return running; }
  running = (async () => {
    do {
      rerun = false;
      const before = readRaw();
      const response = await browser.runtime.sendMessage({ type: "page-sync", found: before, applied: applied() });
      if (response?.error) throw new Error(response.error);
      if (!Array.isArray(response?.found)) throw new Error("Расширение не вернуло список отметок");
      const current = readRaw();
      if (before === null ? current !== null : current === null || !sameFound(before, current)) {
        rerun = true;
        continue;
      }
      if (!sameFound(current || [], response.found)) await writePage(response);
    } while (rerun);
  })().finally(() => { running = null; });
  return running;
}

const VERSION = browser.runtime.getManifest?.().version || "1.1.1";

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "read") {
    try { return Promise.resolve({ found: readRaw(), version: VERSION }); }
    catch (error) { return Promise.resolve({ error: error.message }); }
  }
  if (msg?.type === "repair") {
    try { readRaw(); }
    catch (error) {
      if (!error.invalid) return Promise.resolve({ error: error.message });
      return writePage(msg).then(() => ({ ok: true })).catch((error) => ({ error: error.message }));
    }
  }
  if (msg?.type === "capture" || msg?.type === "reconcile" || msg?.type === "repair") {
    return syncFromPage().then(() => ({ ok: true })).catch((error) => ({ error: error.message, invalid: !!error.invalid }));
  }
});

syncFromPage().catch(() => {});
setInterval(() => syncFromPage().catch(() => {}), 2000);
window.addEventListener("storage", (event) => {
  if (event.key === KEY || event.key === null) syncFromPage().catch(() => {});
});
