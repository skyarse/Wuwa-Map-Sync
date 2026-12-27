const P = globalThis.WuwaProgress;
const S = globalThis.WuwaSync;
const G = globalThis.WuwaDrive;
const W = globalThis.WuwaWebhook;
const SITE = ["https://www.wuwabuild.com/*", "https://wuwabuild.com/*"];
let queue = Promise.resolve();
let cloudQueue = Promise.resolve();
let busyProvider = null;
let epoch = 0;
let pushTimer = null;

function serial(work) {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

async function load() {
  const { syncState } = await browser.storage.local.get("syncState");
  if (syncState) {
    S.validate(S.payload(syncState));
    return syncState;
  }
  const stored = await browser.storage.local.get(["backup", "pending"]);
  const initial = stored.pending?.found || stored.backup?.found || [];
  const state = S.create(crypto.randomUUID(), initial);
  state.pendingReplace = Boolean(stored.pending);
  await save(state);
  await browser.storage.local.remove("pending");
  return state;
}

const MAX_BACKUP_HISTORY = 5;

function shouldSaveHistory(oldBackup, nextFound, preserve) {
  if (!oldBackup) return false;
  if (preserve) return true;
  const prevCount = oldBackup.found.length;
  return prevCount > 0 && (nextFound.length === 0 || (prevCount >= 5 && nextFound.length <= Math.floor(prevCount / 2)));
}

async function save(state, preserve = false, extra = {}, check = () => {}) {
  const found = S.found(state);
  const old = await browser.storage.local.get(["backup", "beforeSync", "backupHistory"]);
  const changed = !old.backup || !P.sameFound(old.backup.found, found);
  const update = { syncState: state, ...extra };
  if (changed) {
    update.backup = { version: 1, found, savedAt: new Date().toISOString() };
    if (shouldSaveHistory(old.backup, found, preserve)) {
      const existing = Array.isArray(old.backupHistory) ? old.backupHistory : (old.beforeSync ? [old.beforeSync] : []);
      const history = existing[0] && P.sameFound(existing[0].found, old.backup.found)
        ? existing
        : [old.backup, ...existing].slice(0, MAX_BACKUP_HISTORY);
      update.beforeSync = old.backup;
      update.backupHistory = history;
    }
  }
  check();
  await browser.storage.local.set(update);
}

function siteOrigin(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" && ["www.wuwabuild.com", "wuwabuild.com"].includes(u.hostname)) return u.origin;
  } catch {}
  return null;
}

async function pageSync(msg, sender) {
  const origin = siteOrigin(sender.url);
  if (!origin || !sender.tab) throw new Error("Недопустимый источник отметок");
  const store = sender.tab.cookieStoreId || (sender.tab.incognito ? "firefox-private" : "firefox-default");
  // Keep the original key for existing profiles in the default container.
  const key = store === "firefox-default" ? origin : store + "|" + origin;
  const state = await load();
  const incoming = msg.found === null ? null : P.normalizeFound(msg.found);
  state.pageTokens ||= {};
  const applied = msg.applied;
  let dirty = false;
  if (applied && applied.device === state.device && typeof applied.token === "string" && applied.token.length <= 80 &&
      Array.isArray(applied.found) && state.pageTokens[key] !== applied.token) {
    state.pages[key] = P.normalizeFound(applied.found);
    state.pageTokens[key] = applied.token;
    dirty = true;
  }
  if (state.pendingLegacy || state.pendingReplace) {
    state.pages[key] = incoming;
    delete state.pendingLegacy;
    delete state.pendingReplace;
    dirty = true;
  }
  const previous = state.pages[key];
  const observed = incoming === null ? previous === null : P.sameFound(previous, incoming);
  const changed = !observed && S.observe(state, key, incoming);
  if (dirty || !observed) await save(state);
  if (changed) scheduleWebhookPush();
  return { found: S.found(state), token: crypto.randomUUID(), device: state.device };
}

async function captureTabs({ repair = false, strict = false } = {}) {
  const tabs = await browser.tabs.query({ url: SITE });
  const damaged = [];
  await Promise.all(tabs.map(async (tab) => {
    let response;
    try { response = await browser.tabs.sendMessage(tab.id, { type: "capture" }); }
    catch {
      if (strict) throw new Error("Не удалось прочитать все вкладки. Обновите открытую карту.");
      return;
    }
    if (strict && !response) throw new Error("Обновите вкладку карты и повторите экспорт");
    if (repair && response?.invalid) damaged.push(tab.id);
    else if (response?.error) throw new Error(response.error);
  }));
  return damaged;
}

async function notifyTabs() {
  const tabs = await browser.tabs.query({ url: SITE });
  await Promise.all(tabs.map((tab) => browser.tabs.sendMessage(tab.id, { type: "reconcile" }).catch(() => {})));
}

async function status(provider, patch) {
  const key = provider + "Status";
  const old = await browser.storage.local.get(key);
  await browser.storage.local.set({ [key]: { ...old[key], ...patch } });
}

function selected({ syncProvider, webhookConfig, driveAuth }) {
  if (syncProvider === "webhook") return webhookConfig ? "webhook" : null;
  if (syncProvider === "drive") return driveAuth ? "drive" : null;
  if (syncProvider) return null;
  if (webhookConfig) return "webhook";
  if (driveAuth) return "drive";
  return null;
}

async function syncInfo() {
  const stored = await browser.storage.local.get(["syncProvider", "webhookConfig", "driveAuth", "driveStatus", "webhookStatus"]);
  const details = (provider, connected) => {
    const saved = stored[provider + "Status"] || {};
    return { ...saved, connected: Boolean(connected), syncing: busyProvider === provider && Boolean(saved.syncing) };
  };
  return {
    provider: selected(stored),
    webhookUrl: stored.webhookConfig?.url || "",
    webhookStatus: details("webhook", stored.webhookConfig),
    driveStatus: details("drive", stored.driveAuth),
  };
}

async function activeProvider() {
  return selected(await browser.storage.local.get(["syncProvider", "webhookConfig", "driveAuth"]));
}

async function updateAlarm() {
  const provider = await activeProvider();
  if (!provider) return browser.alarms.clear?.("wuwa-drive-sync");
  const periodInMinutes = provider === "webhook" ? 5 : 1;
  await browser.alarms.create("wuwa-drive-sync", { periodInMinutes });
}

function clearWebhookPush() {
  if (pushTimer !== null && typeof clearTimeout === "function") {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
}

function scheduleWebhookPush() {
  if (typeof setTimeout !== "function") return;
  clearWebhookPush();
  pushTimer = setTimeout(() => {
    pushTimer = null;
    sync("webhook", { automatic: true }).catch(() => {});
  }, 3000);
}

async function readDrive(auth, remote, check, connecting) {
  const drive = new G.Drive(auth, async (updated) => {
    check();
    if (!connecting) await browser.storage.local.set({ driveAuth: updated });
  }, check);
  let own, fileId;
  for (const file of await drive.list()) {
    const data = await drive.read(file.id);
    S.merge(remote, data);
    if (!own && data.device === remote.device && file.appProperties?.device === remote.device) {
      own = data;
      fileId = file.id;
    }
  }
  return { own, write: (snapshot) => drive.write(fileId, snapshot), credentials: () => ({ driveAuth: drive.auth }) };
}

async function readWebhook(config, remote, check) {
  const client = new W.WebhookClient(config, check);
  let own;
  for await (const data of client.snapshots()) {
    S.merge(remote, data);
    if (data.device === remote.device) own = data;
  }
  return { own, write: (snapshot) => client.push(snapshot), credentials: () => ({ webhookConfig: config }) };
}

function mergeRemote(state, remote, before) {
  // A tap made while the server was responding must survive even a higher remote clock.
  const edits = [];
  for (const [id, [present, clock]] of Object.entries(state.records)) {
    if (clock > before.clock || !Object.hasOwn(before.records, id)) edits.push([id, present]);
  }
  S.merge(state, remote);
  S.edit(state, edits);
  return S.payload(state);
}

async function exchange(provider, settings, connecting, check) {
  const webhook = provider === "webhook";
  const consent = webhook ? W.CONSENT : G.CONSENT;
  if (!await browser.permissions.contains(consent)) {
    throw new Error("Firefox запретил передачу данных. Подключите синхронизацию заново.");
  }
  if (webhook && !await browser.permissions.contains(W.hostPermission(settings))) {
    throw new Error("Нет разрешения Firefox на доступ к адресу сервера. Подключите сервер заново.");
  }
  check();
  if (!webhook && connecting) settings = await G.authorize();
  check();
  await captureTabs();
  const before = await serial(load);
  check();
  const remote = S.create(before.device);
  const target = webhook
    ? await readWebhook(settings, remote, check)
    : await readDrive(settings, remote, check, connecting);
  check();
  const updates = S.payload(remote);
  const snapshot = mergeRemote(await serial(load), updates, before);
  check();
  // JSONB can reorder object keys, but preserves the order of the record arrays.
  const sent = JSON.stringify(snapshot.records);
  if (!target.own || JSON.stringify(target.own.records) !== sent) await target.write(snapshot);
  check();
  const changedDuringWrite = await serial(async () => {
    const current = await load();
    const latest = mergeRemote(current, updates, before);
    const extra = {
      [provider + "Status"]: { connected: true, syncing: false, error: "", lastSync: new Date().toISOString() },
    };
    if (connecting) Object.assign(extra, target.credentials(), { syncProvider: provider });
    await save(current, true, extra, check);
    return JSON.stringify(latest.records) !== sent;
  });
  if (connecting) await updateAlarm();
  await notifyTabs();
  if (changedDuringWrite) sync(provider, { automatic: true }).catch(() => {});
}

function sync(requested = null, { connect = false, config, automatic = false } = {}) {
  const currentEpoch = epoch;
  const check = () => {
    if (epoch !== currentEpoch) throw new Error("Подключение изменилось, синхронизация остановлена");
  };
  // Queue before the first await. Page messages use a separate queue during network I/O.
  const task = cloudQueue.then(async () => {
    const stored = await browser.storage.local.get(["syncProvider", "webhookConfig", "driveAuth"]);
    const active = selected(stored);
    const provider = requested || active;
    if (!provider || (automatic && active !== provider)) return;
    check();
    const existing = provider === "webhook" ? stored.webhookConfig : stored.driveAuth;
    if (!connect && !existing) throw new Error("Сначала подключите выбранный сервис");
    busyProvider = provider;
    try {
      await status(provider, { connected: Boolean(existing), syncing: true, error: "" });
      const settings = provider === "webhook" ? W.normalizeConfig(connect ? config : existing) : existing;
      await exchange(provider, settings, connect, check);
    } catch (error) {
      if (epoch === currentEpoch) {
        await status(provider, { syncing: false, error: error.message || "Ошибка синхронизации" });
      }
      throw error;
    } finally {
      busyProvider = null;
    }
  });
  cloudQueue = task.catch(() => {});
  return task;
}

async function disconnect(provider) {
  ++epoch;
  if (provider === "webhook") clearWebhookPush();
  const active = await activeProvider();
  if (active === provider) await browser.storage.local.set({ syncProvider: "off" });
  await browser.storage.local.remove(provider === "drive" ? "driveAuth" : "webhookConfig");
  await status(provider, { connected: false, syncing: false, error: "", lastSync: null });
  if (busyProvider && busyProvider !== provider) await status(busyProvider, { syncing: false });
  await updateAlarm();
}

async function applyProgress(msg) {
  const incoming = P.normalizeFound(msg.found);
  const replace = msg.mode === "replace";
  if (!replace && msg.mode !== "merge") throw new Error("Неизвестный режим импорта");
  const damaged = await captureTabs({ repair: replace && msg.repair === true });
  const result = await serial(async () => {
    const state = await load();
    if (replace) {
      S.replace(state, incoming);
      // Suppress seeding on first contact only. Later containers may have their own progress.
      if (!Object.keys(state.pages).length) state.pendingReplace = true;
    } else {
      S.edit(state, incoming.map((id) => [id, true]));
    }
    await save(state, true);
    return { found: S.found(state), device: state.device };
  });
  scheduleWebhookPush();
  for (const id of damaged) {
    const response = await browser.tabs.sendMessage(id, { type: "repair", ...result, token: crypto.randomUUID() });
    if (response?.error) throw new Error(response.error);
  }
  await notifyTabs();
  return { found: result.found };
}

async function handle(msg, sender) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "page-sync") return serial(() => pageSync(msg, sender));
  if (sender.tab && siteOrigin(sender.url)) return;
  if (!sender.url?.startsWith(browser.runtime.getURL(""))) return;
  if (msg.type === "drive-connect" || msg.type === "webhook-connect") {
    await sync(msg.type === "drive-connect" ? "drive" : "webhook", { connect: true, config: msg.config });
    return { ok: true };
  }
  if (msg.type === "drive-sync" || msg.type === "webhook-sync") {
    await sync(msg.type === "drive-sync" ? "drive" : "webhook");
    return { ok: true };
  }
  if (msg.type === "drive-disconnect" || msg.type === "webhook-disconnect") {
    await disconnect(msg.type === "drive-disconnect" ? "drive" : "webhook");
    return { ok: true };
  }
  if (msg.type === "sync-provider-set") {
    if (busyProvider) throw new Error("Дождитесь завершения синхронизации");
    if (msg.provider !== "webhook" && msg.provider !== "drive") throw new Error("Неизвестный способ синхронизации");
    const key = msg.provider === "webhook" ? "webhookConfig" : "driveAuth";
    if (!(await browser.storage.local.get(key))[key]) throw new Error("Сначала подключите выбранный сервис");
    await browser.storage.local.set({ syncProvider: msg.provider });
    await updateAlarm();
    return { ok: true };
  }
  if (msg.type === "progress-apply") return applyProgress(msg);
  if (msg.type === "sync-info") return syncInfo();
  if (msg.type === "progress-export") {
    await captureTabs({ strict: true });
    return { found: S.found(await serial(load)) };
  }
  if (msg.type === "progress-init") {
    let warning = "";
    try {
      await serial(load);
      await captureTabs();
    } catch (error) {
      warning = error.message || "Не удалось прочитать карту";
    }
    return { provider: await activeProvider(), warning };
  }
}

browser.runtime.onMessage.addListener((msg, sender) => handle(msg, sender).catch((error) => ({ error: error.message || "Ошибка расширения" })));
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "wuwa-drive-sync") sync().catch(() => {});
});

async function start() {
  await serial(load);
  await updateAlarm();
  sync().catch(() => {});
}

browser.runtime.onStartup.addListener(() => start().catch(() => {}));
browser.runtime.onInstalled.addListener(() => start().catch(() => {}));
