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
let alarmRetry = null;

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

function pageKey(url, tab) {
  const origin = siteOrigin(url);
  if (!origin || !tab) throw new Error("Недопустимый источник отметок");
  const store = tab.cookieStoreId || (tab.incognito ? "firefox-private" : "firefox-default");
  // Keep the original key for existing profiles in the default container.
  return store === "firefox-default" ? origin : store + "|" + origin;
}

function replacementPages(keys, captured = new Set()) {
  const pending = {};
  // Both hostnames have separate site storage in the same Firefox container.
  for (const key of keys) {
    const other = key.includes("https://www.")
      ? key.replace("https://www.", "https://")
      : key.replace("https://", "https://www.");
    for (const page of [key, other]) if (!captured.has(page)) pending[page] = true;
  }
  return pending;
}

async function pageSync(msg, sender) {
  const key = pageKey(sender.url, sender.tab);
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
    state.pendingPages = replacementPages([key]);
    delete state.pendingLegacy;
    delete state.pendingReplace;
  }
  if (state.pendingPages?.[key] === true) {
    // Ignore the old contents once. Later taps during a failed write are real edits.
    state.pages[key] = incoming;
    state.pendingPages[key] = crypto.randomUUID();
    dirty = true;
  }
  const previous = state.pages[key];
  const observed = incoming === null ? previous === null : P.sameFound(previous, incoming);
  const changed = !observed && S.observe(state, key, incoming);
  const found = S.found(state);
  if (state.pendingPages?.[key] && (state.pageTokens[key] === state.pendingPages[key] ||
      P.sameFound(incoming || [], found))) {
    delete state.pendingPages[key];
    dirty = true;
  }
  if (dirty || !observed) await save(state);
  if (changed) scheduleWebhookPush();
  return { found, token: state.pendingPages?.[key] || crypto.randomUUID(), device: state.device };
}

async function captureTabs({ repair = false, strict = false } = {}) {
  const tabs = await browser.tabs.query({ url: SITE });
  const damaged = new Set(), captured = new Set();
  await Promise.all(tabs.map(async (tab) => {
    let response;
    try { response = await browser.tabs.sendMessage(tab.id, { type: "capture" }); }
    catch {
      if (strict) throw new Error("Не удалось прочитать все вкладки. Обновите открытую карту.");
      return;
    }
    if (strict && !response) throw new Error("Обновите вкладку карты и повторите экспорт");
    if (repair && response?.invalid) damaged.add(tab.id);
    else if (response?.error) throw new Error(response.error);
    else if (response?.ok) captured.add(pageKey(tab.url, tab));
  }));
  return { damaged, captured };
}

async function notifyTabs(damaged, result) {
  try {
    const tabs = await browser.tabs.query({ url: SITE });
    const applied = await Promise.all(tabs.map(async (tab) => {
      const message = damaged?.has(tab.id)
        ? { type: "repair", ...result, token: crypto.randomUUID() }
        : { type: "reconcile" };
      return (await browser.tabs.sendMessage(tab.id, message))?.ok;
    }));
    if (applied.every(Boolean)) return "";
  } catch {
    // The local copy was already saved even if a tab closed or stopped responding.
  }
  return "Прогресс сохранён в расширении. Не все вкладки карты обновились. Проверьте свободное место и обновите карту.";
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
  const stored = await browser.storage.local.get(["syncProvider", "webhookConfig", "driveAuth", "driveStatus", "webhookStatus", "alarmWarning"]);
  const details = (provider, connected) => {
    const saved = stored[provider + "Status"] || {};
    return { ...saved, connected: Boolean(connected), syncing: busyProvider === provider && Boolean(saved.syncing) };
  };
  return {
    provider: selected(stored),
    alarmWarning: stored.alarmWarning,
    webhookUrl: stored.webhookConfig?.url || "",
    webhookStatus: details("webhook", stored.webhookConfig),
    driveStatus: { ...details("drive", stored.driveAuth), configured: G.configured(stored.driveAuth?.client) },
  };
}

async function activeProvider() {
  return selected(await browser.storage.local.get(["syncProvider", "webhookConfig", "driveAuth"]));
}

async function updateAlarm() {
  const provider = await activeProvider();
  if (alarmRetry !== null) clearTimeout(alarmRetry);
  alarmRetry = null;
  try {
    if (provider) {
      const periodInMinutes = provider === "webhook" ? 5 : 1;
      await browser.alarms.create("wuwa-drive-sync", { periodInMinutes });
    } else await browser.alarms.clear?.("wuwa-drive-sync");
  } catch {
    const alarmWarning = provider
      ? "Сервис подключён. Не удалось настроить расписание. Доступна ручная синхронизация."
      : "Сервис отключён. Не удалось удалить расписание.";
    if (typeof setTimeout === "function") {
      alarmRetry = setTimeout(() => updateAlarm().catch(() => {}), 15000);
    }
    await browser.storage.local.set({ alarmWarning });
    return alarmWarning;
  }
  await browser.storage.local.remove("alarmWarning");
  return "";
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

function mergeRemote(state, remote, since) {
  // Only edits advance the clock. A site first seen during the request may contain stale marks.
  const edits = [];
  if (state.clock > since) {
    for (const [id, [present, clock]] of Object.entries(state.records)) {
      if (clock > since) edits.push([id, present]);
    }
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
  if (!webhook && connecting) settings = await G.authorize(settings);
  check();
  await captureTabs();
  const before = await serial(load);
  check();
  const remote = S.create(before.device);
  const target = webhook
    ? await readWebhook(settings, remote, check)
    : await readDrive(settings, remote, check, connecting);
  check();
  const draft = await serial(load);
  const uploadClock = draft.clock;
  const snapshot = mergeRemote(draft, S.payload(remote), before.clock);
  check();
  // JSONB can reorder object keys, but preserves the order of the record arrays.
  const sent = JSON.stringify(snapshot.records);
  if (!target.own || JSON.stringify(target.own.records) !== sent) await target.write(snapshot);
  check();
  const changedDuringWrite = await serial(async () => {
    const current = await load();
    // Rebase only taps made after the upload started on the exact version the server accepted.
    const latest = mergeRemote(current, snapshot, uploadClock);
    const extra = {
      [provider + "Status"]: { connected: true, syncing: false, error: "", lastSync: new Date().toISOString() },
    };
    if (connecting) Object.assign(extra, target.credentials(), { syncProvider: provider });
    await save(current, true, extra, check);
    return JSON.stringify(latest.records) !== sent;
  });
  const alarmWarning = connecting ? await updateAlarm() : "";
  const warning = await notifyTabs();
  if (warning) await status(provider, { warning });
  if (changedDuringWrite) sync(provider, { automatic: true }).catch(() => {});
  return [alarmWarning, warning].filter(Boolean).join(" ");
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
      let settings = connect ? config : existing;
      if (provider === "webhook") settings = W.normalizeConfig(settings);
      else if (connect && !config) settings = existing?.client;
      return await exchange(provider, settings, connect, check);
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
  await status(provider, { connected: false, syncing: false, error: "", warning: "", lastSync: null });
  if (busyProvider && busyProvider !== provider) await status(busyProvider, { syncing: false });
  return updateAlarm();
}

async function applyProgress(msg) {
  const incoming = P.normalizeFound(msg.found);
  const replace = msg.mode === "replace";
  if (!replace && msg.mode !== "merge") throw new Error("Неизвестный режим импорта");
  const { damaged, captured } = await captureTabs({ repair: replace && msg.repair === true });
  const result = await serial(async () => {
    const state = await load();
    if (replace) {
      S.replace(state, incoming);
      const known = Object.keys(state.pages);
      state.pendingReplace = !known.length;
      state.pendingPages = replacementPages(known, captured);
    } else {
      S.edit(state, incoming.map((id) => [id, true]));
    }
    await save(state, true);
    return { found: S.found(state), device: state.device };
  });
  scheduleWebhookPush();
  return { found: result.found, warning: await notifyTabs(damaged, result) };
}

async function handle(msg, sender) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "page-sync") return serial(() => pageSync(msg, sender));
  if (sender.tab && siteOrigin(sender.url)) return;
  if (!sender.url?.startsWith(browser.runtime.getURL(""))) return;
  if (msg.type === "drive-connect" || msg.type === "webhook-connect") {
    const warning = await sync(msg.type === "drive-connect" ? "drive" : "webhook", { connect: true, config: msg.config });
    return { ok: true, warning };
  }
  if (msg.type === "drive-sync" || msg.type === "webhook-sync") {
    return { ok: true, warning: await sync(msg.type === "drive-sync" ? "drive" : "webhook") };
  }
  if (msg.type === "drive-disconnect" || msg.type === "webhook-disconnect") {
    return { ok: true, warning: await disconnect(msg.type === "drive-disconnect" ? "drive" : "webhook") };
  }
  if (msg.type === "sync-provider-set") {
    if (busyProvider) throw new Error("Дождитесь завершения синхронизации");
    if (msg.provider !== "webhook" && msg.provider !== "drive") throw new Error("Неизвестный способ синхронизации");
    const key = msg.provider === "webhook" ? "webhookConfig" : "driveAuth";
    if (!(await browser.storage.local.get(key))[key]) throw new Error("Сначала подключите выбранный сервис");
    await browser.storage.local.set({ syncProvider: msg.provider });
    return { ok: true, warning: await updateAlarm() };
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
