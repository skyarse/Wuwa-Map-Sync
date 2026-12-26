const P = globalThis.WuwaProgress;
const S = globalThis.WuwaSync;
const G = globalThis.WuwaDrive;
const W = globalThis.WuwaWebhook;
const SITE = ["https://www.wuwabuild.com/*", "https://wuwabuild.com/*"];
let queue = Promise.resolve();
let running = null;
let connecting = false;
let epoch = 0;
let pushTimer = null;

function serial(work) {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

async function load() {
  const stored = await browser.storage.local.get(["syncState", "backup", "pending"]);
  if (stored.syncState) {
    S.validate(S.payload(stored.syncState));
    return stored.syncState;
  }
  const initial = stored.pending?.found || stored.backup?.found || [];
  const state = S.create(crypto.randomUUID(), initial);
  state.pendingLegacy = Boolean(stored.pending);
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

async function save(state, preserve = false) {
  const found = S.found(state);
  const old = await browser.storage.local.get(["backup", "beforeSync", "backupHistory"]);
  const changed = !old.backup || !P.sameFound(old.backup.found, found);
  const update = { syncState: state };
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
  const state = await load();
  const incoming = msg.found === null ? null : P.normalizeFound(msg.found);
  if (state.pendingLegacy) {
    state.pages[origin] = incoming;
    state.pendingLegacy = false;
  }
  state.pageTokens ||= {};
  const applied = msg.applied;
  if (applied && applied.device === state.device && typeof applied.token === "string" && applied.token.length <= 80 &&
      Array.isArray(applied.found) && state.pageTokens[origin] !== applied.token) {
    state.pages[origin] = P.normalizeFound(applied.found);
    state.pageTokens[origin] = applied.token;
  }
  const changed = S.observe(state, origin, incoming);
  await save(state);
  if (changed) scheduleWebhookPush();
  return { found: S.found(state), token: crypto.randomUUID(), device: state.device };
}

async function captureTabs() {
  const tabs = await browser.tabs.query({ url: SITE });
  await Promise.all(tabs.map(async (tab) => {
    let response;
    try { response = await browser.tabs.sendMessage(tab.id, { type: "capture" }); }
    catch { return; }
    if (response?.error) throw new Error(response.error);
  }));
}

async function notifyTabs() {
  const tabs = await browser.tabs.query({ url: SITE });
  await Promise.all(tabs.map((tab) => browser.tabs.sendMessage(tab.id, { type: "reconcile" }).catch(() => {})));
}

async function status(patch) {
  const old = await browser.storage.local.get("driveStatus");
  await browser.storage.local.set({ driveStatus: { ...old.driveStatus, ...patch } });
}

async function webhookStatus(patch) {
  const old = await browser.storage.local.get("webhookStatus");
  await browser.storage.local.set({ webhookStatus: { ...old.webhookStatus, ...patch } });
}

async function activeProvider() {
  const { syncProvider, webhookConfig, driveAuth } = await browser.storage.local.get([
    "syncProvider",
    "webhookConfig",
    "driveAuth",
  ]);
  if (syncProvider === "webhook" && webhookConfig) return "webhook";
  if (syncProvider === "drive" && driveAuth) return "drive";
  if (webhookConfig) return "webhook";
  if (driveAuth) return "drive";
  return null;
}

async function updateAlarm() {
  const provider = await activeProvider();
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
    activeProvider().then((provider) => {
      if (provider === "webhook") return sync("webhook");
    }).catch(() => {});
  }, 3000);
}

async function syncDrive(currentEpoch, check) {
  const { driveAuth } = await browser.storage.local.get("driveAuth");
  if (!driveAuth) return;
  if (!await browser.permissions.contains(G.CONSENT)) {
    throw new Error("Firefox запретил передачу данных. Подключите Google Drive заново.");
  }
  await status({ connected: true, syncing: true, error: "" });
  const drive = new G.Drive(driveAuth, async (auth) => {
    check();
    await browser.storage.local.set({ driveAuth: auth });
  }, check);
  await captureTabs();
  check();
  const files = await drive.list();
  const remote = [];
  for (const file of files) remote.push(await drive.read(file.id));
  check();
  const snapshot = await serial(async () => {
    check();
    const state = await load();
    for (const data of remote) S.merge(state, data);
    await save(state, true);
    return S.payload(state);
  });
  check();
  const ownIndex = files.findIndex((file, i) => remote[i].device === snapshot.device &&
    file.appProperties?.device === snapshot.device);
  const own = ownIndex < 0 ? null : files[ownIndex];
  if (!own || JSON.stringify(remote[ownIndex]) !== JSON.stringify(snapshot)) {
    await drive.write(own?.id, snapshot);
  }
  check();
  await status({ connected: true, syncing: false, error: "", lastSync: new Date().toISOString() });
  await notifyTabs();
}

async function syncWebhook(currentEpoch, check) {
  const { webhookConfig } = await browser.storage.local.get("webhookConfig");
  if (!webhookConfig) return;
  const config = W.normalizeConfig(webhookConfig);
  if (!await browser.permissions.contains(W.CONSENT)) {
    throw new Error("Firefox запретил передачу данных. Подключите сервер заново.");
  }
  if (!await browser.permissions.contains(W.hostPermission(config))) {
    throw new Error("Нет разрешения Firefox на доступ к адресу сервера. Подключите сервер заново.");
  }
  await webhookStatus({ connected: true, syncing: true, error: "" });
  const client = new W.WebhookClient(config, check);
  await captureTabs();
  check();
  const remote = await client.pull();
  check();
  const snapshot = await serial(async () => {
    check();
    const state = await load();
    for (const data of remote) S.merge(state, data);
    await save(state, true);
    return S.payload(state);
  });
  check();
  const own = remote.find((item) => item.device === snapshot.device);
  if (!own || JSON.stringify(own) !== JSON.stringify(snapshot)) {
    await client.push(snapshot);
  }
  check();
  await webhookStatus({ connected: true, syncing: false, error: "", lastSync: new Date().toISOString() });
  await notifyTabs();
}

async function sync(providerOverride = null) {
  if (running) return running;
  if (connecting) return;
  const provider = providerOverride || await activeProvider();
  if (!provider) return;
  const currentEpoch = epoch;
  const check = () => { if (epoch !== currentEpoch) throw new Error("Подключение изменилось; синхронизация остановлена"); };
  running = (async () => {
    if (provider === "webhook") await syncWebhook(currentEpoch, check);
    else if (provider === "drive") await syncDrive(currentEpoch, check);
  })().catch(async (error) => {
    if (epoch === currentEpoch) {
      const patch = { syncing: false, error: error.message || "Ошибка синхронизации" };
      if (provider === "webhook") await webhookStatus(patch);
      else await status(patch);
    }
    throw error;
  }).finally(() => { running = null; });
  return running;
}

async function connect() {
  if (connecting || running) throw new Error("Дождитесь завершения текущего подключения или синхронизации");
  if (!await browser.permissions.contains(G.CONSENT)) throw new Error("Разрешите Firefox передачу данных для синхронизации");
  connecting = true;
  const currentEpoch = ++epoch;
  try {
    const auth = await G.authorize();
    if (epoch !== currentEpoch) throw new Error("Подключение отменено");
    await browser.storage.local.set({ driveAuth: auth, syncProvider: "drive" });
    await status({ connected: true, syncing: false, error: "", lastSync: null });
    await updateAlarm();
  } finally {
    connecting = false;
  }
  await sync("drive");
  return { ok: true };
}

async function connectWebhook(rawConfig) {
  if (connecting || running) throw new Error("Дождитесь завершения текущего подключения или синхронизации");
  const config = W.normalizeConfig(rawConfig);
  if (!await browser.permissions.contains(W.CONSENT)) {
    throw new Error("Разрешите Firefox передачу данных для синхронизации");
  }
  if (!await browser.permissions.contains(W.hostPermission(config))) {
    throw new Error("Разрешите Firefox доступ к домену сервера синхронизации");
  }
  connecting = true;
  clearWebhookPush();
  const currentEpoch = ++epoch;
  const { webhookConfig: previousConfig, syncProvider: previousProvider } = await browser.storage.local.get([
    "webhookConfig",
    "syncProvider",
  ]);
  try {
    await browser.storage.local.set({ webhookConfig: config, syncProvider: "webhook" });
    await webhookStatus({ connected: true, syncing: false, error: "", lastSync: null });
  } finally {
    connecting = false;
  }
  try {
    await sync("webhook");
    await updateAlarm();
  } catch (error) {
    if (epoch === currentEpoch && !previousConfig) {
      await browser.storage.local.remove("webhookConfig");
      if (previousProvider) await browser.storage.local.set({ syncProvider: previousProvider });
      await webhookStatus({ connected: false, syncing: false, error: error.message || "Ошибка подключения", lastSync: null });
    }
    throw error;
  }
  return { ok: true };
}

async function handle(msg, sender) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "page-sync") return serial(() => pageSync(msg, sender));
  if (sender.tab && siteOrigin(sender.url)) return;
  if (!sender.url?.startsWith(browser.runtime.getURL(""))) return;
  if (msg.type === "drive-connect") return connect();
  if (msg.type === "drive-sync") { await sync("drive"); return { ok: true }; }
  if (msg.type === "drive-disconnect") {
    ++epoch;
    await browser.storage.local.remove("driveAuth");
    const { webhookConfig } = await browser.storage.local.get("webhookConfig");
    if (webhookConfig) await browser.storage.local.set({ syncProvider: "webhook" });
    await status({ connected: false, syncing: false, error: "", lastSync: null });
    await updateAlarm();
    return { ok: true };
  }
  if (msg.type === "webhook-connect") return connectWebhook(msg.config);
  if (msg.type === "webhook-sync") { await sync("webhook"); return { ok: true }; }
  if (msg.type === "webhook-disconnect") {
    ++epoch;
    clearWebhookPush();
    await browser.storage.local.remove("webhookConfig");
    const { driveAuth } = await browser.storage.local.get("driveAuth");
    if (driveAuth) await browser.storage.local.set({ syncProvider: "drive" });
    await webhookStatus({ connected: false, syncing: false, error: "", lastSync: null });
    await updateAlarm();
    return { ok: true };
  }
  if (msg.type === "sync-provider-set") {
    if (msg.provider !== "webhook" && msg.provider !== "drive") throw new Error("Неизвестный способ синхронизации");
    await browser.storage.local.set({ syncProvider: msg.provider });
    await updateAlarm();
    return { ok: true };
  }
  if (msg.type === "progress-apply") {
    await captureTabs();
    const result = await serial(async () => {
      const state = await load();
      const incoming = P.normalizeFound(msg.found);
      if (msg.mode === "merge") S.edit(state, incoming.map((id) => [id, true]));
      else if (msg.mode === "replace") S.replace(state, incoming);
      else throw new Error("Неизвестный режим импорта");
      await save(state, true);
      return { found: S.found(state) };
    });
    await notifyTabs();
    scheduleWebhookPush();
    return result;
  }
  if (msg.type === "progress-init") {
    await serial(load);
    await captureTabs();
    const { driveAuth, webhookConfig, syncProvider } = await browser.storage.local.get([
      "driveAuth",
      "webhookConfig",
      "syncProvider",
    ]);
    await status({ connected: Boolean(driveAuth), syncing: Boolean(running) });
    await webhookStatus({ connected: Boolean(webhookConfig), syncing: Boolean(running) });
    const provider = syncProvider || (webhookConfig ? "webhook" : driveAuth ? "drive" : "webhook");
    return { configured: Boolean(globalThis.WUWA_OAUTH?.clientId), provider };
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
