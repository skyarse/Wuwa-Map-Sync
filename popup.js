const P = globalThis.WuwaProgress;
const SITE = ["https://www.wuwabuild.com/*", "https://wuwabuild.com/*"];
const VERSION = browser.runtime.getManifest?.().version || "1.1.1";

const els = {
  pageLine: document.querySelector("#page-line"),
  backupLine: document.querySelector("#backup-line"),
  regions: document.querySelector("#regions"),
  status: document.querySelector("#status"),
  exportBtn: document.querySelector("#export"),
  mergeBtn: document.querySelector("#merge"),
  replaceBtn: document.querySelector("#replace"),
  restoreBtn: document.querySelector("#restore"),
  file: document.querySelector("#file"),
};

let importMode = "merge";
let view = { page: null, backup: null, tab: null };

function setStatus(text, kind) {
  els.status.textContent = text || "";
  els.status.dataset.kind = kind || "";
}

function formatWhen(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isSite(url) {
  return typeof url === "string" && /^https:\/\/(www\.)?wuwabuild\.com\//.test(url);
}

async function findTab() {
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  if (active && isSite(active.url)) return active;
  const tabs = await browser.tabs.query({ url: SITE });
  return tabs.find((tab) => isSite(tab.url)) || null;
}

async function readFromTab(tab) {
  if (!tab) return null;
  const res = await browser.tabs.sendMessage(tab.id, { type: "read" });
  if (res?.error) throw new Error(res.error);
  if (res?.version !== VERSION) throw new Error("Обновите вкладку карты после установки новой версии расширения");
  return res.found;
}

function renderRegions(found) {
  const rows = found && found.length ? P.summarize(found) : [];
  els.regions.replaceChildren();
  if (!rows.length) {
    els.regions.hidden = true;
    return;
  }
  els.regions.hidden = false;
  for (const row of rows) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = row.name;
    const count = document.createElement("span");
    count.textContent = String(row.count);
    li.append(name, count);
    els.regions.append(li);
  }
}

function render() {
  const { page, backup, tab, readError } = view;
  if (!tab) {
    els.pageLine.textContent = "Сайт не открыт. Копия ниже останется в расширении.";
  } else if (readError) {
    els.pageLine.textContent = "Не удалось прочитать карту. Доступны сохранённые копии.";
  } else if (page == null) {
    els.pageLine.textContent = "На сайте отметок ещё нет.";
  } else {
    els.pageLine.textContent = "На сайте: " + page.length + " " + marks(page.length);
  }

  if (!backup) {
    els.backupLine.textContent = "Копии в расширении пока нет. Откройте карту и отметьте точку.";
  } else {
    const when = formatWhen(backup.savedAt);
    els.backupLine.textContent =
      "Копия в расширении: " +
      backup.found.length +
      " " +
      marks(backup.found.length) +
      (when ? " · " + when : "");
  }

  const shown = backup?.found || page || [];
  renderRegions(shown);
  els.exportBtn.disabled = shown.length === 0;
  els.restoreBtn.disabled = !backup || backup.found.length === 0;
}

function marks(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "отметка";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "отметки";
  return "отметок";
}

async function refresh() {
  const [tab, stored] = await Promise.all([
    findTab(),
    browser.storage.local.get("backup"),
  ]);
  let page = null;
  let readError = false;
  if (tab) {
    try {
      page = await readFromTab(tab);
    } catch (error) {
      readError = true;
      setStatus(error.message || "Не удалось прочитать карту", "bad");
    }
  }
  view = { page, backup: stored.backup || null, tab, readError };
  render();
}

function download(found) {
  const payload = P.exportPayload(found);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const day = payload.exportedAt.slice(0, 10);
  link.href = url;
  link.download = "wuwa-map-progress-" + day + ".json";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function applyFound(found, label, mode = "replace") {
  const result = await browser.runtime.sendMessage({ type: "progress-apply", found, mode, repair: mode === "replace" });
  if (result?.error) throw new Error(result.error);
  await refresh();
  setStatus(result.warning || label, result.warning ? "bad" : "ok");
}

els.exportBtn.addEventListener("click", async () => {
  try {
    const result = await browser.runtime.sendMessage({ type: "progress-export" });
    let found = result?.found;
    if (result?.error) {
      const { backup } = await browser.storage.local.get("backup");
      if (!backup?.found?.length) throw new Error(result.error);
      if (!confirm(result.error + "\nСкачать последнюю сохранённую копию (" + backup.found.length + ")?")) return;
      found = backup.found;
    }
    if (!found?.length) throw new Error("Нет отметок для экспорта");
    download(found);
    setStatus("Скачивание началось.", "ok");
  } catch (error) {
    setStatus(error.message || "Не удалось экспортировать отметки", "bad");
  }
});

function pickFile(mode) {
  importMode = mode;
  els.file.value = "";
  els.file.click();
}

// Firefox closes the toolbar popup when focus leaves or a permission/file dialog opens,
// so imports and server/Drive setup run from the same page opened in a normal tab.
const IN_TAB = new URLSearchParams(location.search).has("tab");
if (IN_TAB && document.body?.dataset) document.body.dataset.tab = "1";

async function startImport(mode) {
  if (IN_TAB) {
    pickFile(mode);
    return;
  }
  await browser.tabs.create({ url: browser.runtime.getURL("popup.html?tab=1") });
  window.close();
}

els.mergeBtn.addEventListener("click", () => startImport("merge"));
els.replaceBtn.addEventListener("click", () => startImport("replace"));

els.file.addEventListener("change", async () => {
  const file = els.file.files && els.file.files[0];
  if (!file) return;
  let found;
  try {
    found = P.parseProgressFile(await file.text());
  } catch (error) {
    setStatus(error.message || "Не удалось прочитать файл", "bad");
    return;
  }
  if (importMode === "replace") {
    const ok = confirm(
      "Заменить все отметки этим файлом (" + found.length + ")? Повреждённые списки также будут заменены. Карта перезагрузится."
    );
    if (!ok) return;
    try {
      await applyFound(found, "Заменено: " + found.length + ".");
    } catch (error) {
      setStatus(error.message || "Не удалось записать", "bad");
    }
    return;
  }
  try {
    await applyFound(found, "Импортировано " + found.length + ".", "merge");
  } catch (error) {
    setStatus(error.message || "Не удалось записать", "bad");
  }
});

els.restoreBtn.addEventListener("click", async () => {
  const { backup } = await browser.storage.local.get("backup");
  if (!backup || !backup.found.length) return;
  const ok = confirm(
    "Подставить копию из расширения (" +
      backup.found.length +
      ") вместо отметок на сайте? Повреждённые списки также будут заменены. Карта перезагрузится."
  );
  if (!ok) return;
  try {
    await applyFound(backup.found, "Копия возвращена на сайт.");
  } catch (error) {
    setStatus(error.message || "Не удалось вернуть копию", "bad");
  }
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.backup) return;
  view.backup = changes.backup.newValue || null;
  render();
  refresh().catch((error) => setStatus(error.message, "bad"));
});

initialize().catch((error) => {
  setStatus(error.message || "Ошибка расширения", "bad");
});

const tabWebhookBtn = document.querySelector("#tab-webhook");
const tabDriveBtn = document.querySelector("#tab-drive");
const panelWebhook = document.querySelector("#panel-webhook");
const panelDrive = document.querySelector("#panel-drive");
const activeLine = document.querySelector("#active-provider");
const activateWebhookBtn = document.querySelector("#webhook-activate");
const activateDriveBtn = document.querySelector("#drive-activate");
const webhookLine = document.querySelector("#webhook-line");
const webhookFields = document.querySelector("#webhook-fields");
const webhookUrl = document.querySelector("#webhook-url");
const webhookToken = document.querySelector("#webhook-token");
const webhookConnectBtn = document.querySelector("#webhook-connect");
const webhookSyncBtn = document.querySelector("#webhook-sync");
const webhookDisconnectBtn = document.querySelector("#webhook-disconnect");
const driveLine = document.querySelector("#drive-line");
const driveFields = document.querySelector("#drive-fields");
const driveFile = document.querySelector("#drive-client");
const driveHelp = document.querySelector("#drive-help");
let driveClient;
const connectBtn = document.querySelector("#drive-connect");
const syncBtn = document.querySelector("#drive-sync");
const disconnectBtn = document.querySelector("#drive-disconnect");
const rescueBtn = document.querySelector("#rescue");
const historyList = document.querySelector("#history");
let syncBusy = false;
let selectedProvider = "webhook";
let savedUrl = null;

function savedSnapshots(stored) {
  if (Array.isArray(stored.backupHistory) && stored.backupHistory.length) return stored.backupHistory;
  return stored.beforeSync ? [stored.beforeSync] : [];
}

function renderProviderTabs() {
  const isWebhook = selectedProvider === "webhook";
  panelWebhook.hidden = !isWebhook;
  panelDrive.hidden = isWebhook;
  tabWebhookBtn.setAttribute?.("aria-pressed", String(isWebhook));
  tabDriveBtn.setAttribute?.("aria-pressed", String(!isWebhook));
}

function renderHistory(history) {
  historyList.replaceChildren();
  if (history.length <= 1) {
    historyList.hidden = true;
    return;
  }
  historyList.hidden = false;
  for (const snapshot of history) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    const when = formatWhen(snapshot.savedAt);
    btn.type = "button";
    btn.textContent = "Копия: " + snapshot.found.length + " " + marks(snapshot.found.length) + (when ? " · " + when : "");
    btn.addEventListener("click", () => download(snapshot.found));
    li.append(btn);
    historyList.append(li);
  }
}

async function renderDrive() {
  const [info, stored] = await Promise.all([
    browser.runtime.sendMessage({ type: "sync-info" }),
    browser.storage.local.get(["beforeSync", "backupHistory"]),
  ]);
  if (info?.error) throw new Error(info.error);
  renderProviderTabs();

  const { driveStatus: status, webhookStatus: wStatus, provider: active } = info;
  activeLine.textContent = info.alarmWarning || (active ? "Автосинхронизация через " + (active === "drive" ? "Google Drive" : "n8n") :
    "Автосинхронизация выключена");
  activeLine.dataset.kind = info.alarmWarning ? "bad" : "";
  activateWebhookBtn.hidden = !wStatus.connected || active === "webhook";
  activateDriveBtn.hidden = !status.connected || active === "drive";
  activateWebhookBtn.disabled = activateDriveBtn.disabled = syncBusy || status.syncing || wStatus.syncing;
  driveLine.textContent = status.error || status.warning || (status.syncing ? "Синхронизация…" : status.connected ?
    "Подключено" + (status.lastSync ? " · " + formatWhen(status.lastSync) : " · ещё не синхронизировано") : "Не подключён");
  driveLine.dataset.kind = status.error || status.warning ? "bad" : "";
  driveFields.hidden = !IN_TAB;
  driveFile.disabled = syncBusy || status.syncing;
  if (driveClient) driveHelp.textContent = "После первого обмена настройки сохранятся в этом профиле Firefox.";
  else if (status.configured) driveHelp.textContent = "Клиент настроен. Новый файл нужен только для смены клиента.";
  else driveHelp.textContent = "Выберите файл клиента из Google Cloud. JSON с отметками карты сюда не подходит.";
  connectBtn.textContent = !IN_TAB ? "Настроить Google Drive во вкладке" :
    status.connected ? "Войти в Google повторно" : "Подключить Google Drive";
  const canSignIn = driveFile.files[0] ? Boolean(driveClient) : status.configured;
  connectBtn.disabled = syncBusy || status.syncing || (IN_TAB && !canSignIn);
  syncBtn.disabled = syncBusy || !status.connected || status.syncing;
  disconnectBtn.disabled = !status.connected;

  webhookFields.hidden = !IN_TAB;
  const url = info.webhookUrl;
  if (savedUrl !== url) {
    savedUrl = url;
    webhookUrl.value = url;
    webhookToken.value = "";
  }
  webhookLine.textContent = wStatus.error || wStatus.warning || (wStatus.syncing ? "Синхронизация…" : wStatus.connected ?
    "Подключено" + (wStatus.lastSync ? " · " + formatWhen(wStatus.lastSync) : " · ещё не синхронизировано") : "Не подключён");
  webhookLine.dataset.kind = wStatus.error || wStatus.warning ? "bad" : "";
  webhookConnectBtn.textContent = IN_TAB
    ? (wStatus.connected ? "Сохранить и проверить" : "Подключить сервер")
    : (wStatus.connected ? "Изменить сервер во вкладке" : "Настроить сервер во вкладке");
  webhookConnectBtn.disabled = syncBusy || wStatus.syncing;
  webhookSyncBtn.disabled = syncBusy || !wStatus.connected || wStatus.syncing;
  webhookDisconnectBtn.disabled = !wStatus.connected;

  const history = savedSnapshots(stored);
  rescueBtn.hidden = history.length === 0;
  renderHistory(history);
}

async function syncAction(message, fallbackError) {
  syncBusy = true;
  try {
    await renderDrive();
    const result = await browser.runtime.sendMessage(message);
    if (result?.error) throw new Error(result.error);
    if (message.type === "webhook-disconnect") webhookToken.value = "";
    if (message.type === "drive-connect" || message.type === "drive-disconnect") {
      driveClient = undefined;
      driveFile.value = "";
    }
    await refresh();
    const success = message.type.endsWith("-disconnect") ? "Сервис отключён. Копии сохранены." : "Готово.";
    setStatus(result.warning || success, result.warning ? "bad" : "ok");
  } catch (error) {
    setStatus(error.message || fallbackError, "bad");
  } finally {
    syncBusy = false;
    await renderDrive();
  }
}

function switchProvider(provider) {
  selectedProvider = provider;
  renderProviderTabs();
}

tabWebhookBtn.addEventListener("click", () => switchProvider("webhook"));
tabDriveBtn.addEventListener("click", () => switchProvider("drive"));
activateWebhookBtn.addEventListener("click", () => syncAction({ type: "sync-provider-set", provider: "webhook" }, "Не удалось выбрать сервер"));
activateDriveBtn.addEventListener("click", () => syncAction({ type: "sync-provider-set", provider: "drive" }, "Не удалось выбрать Drive"));
webhookUrl.addEventListener("input", () => { webhookToken.value = ""; });

webhookConnectBtn.addEventListener("click", async () => {
  if (!IN_TAB) {
    await browser.tabs.create({ url: browser.runtime.getURL("popup.html?tab=1&provider=webhook") });
    window.close();
    return;
  }
  let config;
  try {
    config = globalThis.WuwaWebhook.normalizeConfig({
      url: webhookUrl.value,
      token: webhookToken.value,
    });
  } catch (error) {
    setStatus(error.message || "Проверьте адрес и ключ вебхука", "bad");
    return;
  }
  try {
    const permission = await browser.permissions.request({
      ...globalThis.WuwaWebhook.CONSENT,
      ...globalThis.WuwaWebhook.hostPermission(config),
    });
    if (!permission) {
      setStatus("Без разрешения Firefox на доступ к домену синхронизация недоступна.", "bad");
      return;
    }
    webhookToken.value = "";
    await syncAction({ type: "webhook-connect", config }, "Не удалось подключить сервер");
  } catch (error) {
    setStatus(error.message || "Не удалось подключить сервер", "bad");
  }
});
webhookSyncBtn.addEventListener("click", () => syncAction({ type: "webhook-sync" }, "Ошибка синхронизации с сервером"));
webhookDisconnectBtn.addEventListener("click", () => syncAction({ type: "webhook-disconnect" }, "Не удалось отключить сервер"));

driveFile.addEventListener("change", async () => {
  const file = driveFile.files[0];
  driveClient = undefined;
  connectBtn.disabled = true;
  try {
    const client = file && await globalThis.WuwaDrive.readClient(file);
    if (driveFile.files[0] !== file) return;
    driveClient = client;
    setStatus(client ? "Файл проверен. Теперь войдите в Google." : "", "ok");
  } catch (error) {
    if (driveFile.files[0] !== file) return;
    setStatus(error.message, "bad");
  }
  await renderDrive();
});

connectBtn.addEventListener("click", async () => {
  if (!IN_TAB) {
    await browser.tabs.create({ url: browser.runtime.getURL("popup.html?tab=1&provider=drive") });
    window.close();
    return;
  }
  if (connectBtn.disabled) return;
  try {
    const permission = await browser.permissions.request(globalThis.WuwaDrive.CONSENT);
    if (!permission) { setStatus("Без разрешения Firefox синхронизация недоступна.", "bad"); return; }
    await syncAction({ type: "drive-connect", config: driveClient }, "Ошибка Google Drive");
  } catch (error) { setStatus(error.message || "Не удалось подключить Google Drive", "bad"); }
});
syncBtn.addEventListener("click", () => syncAction({ type: "drive-sync" }, "Ошибка Google Drive"));
disconnectBtn.addEventListener("click", () => syncAction({ type: "drive-disconnect" }, "Ошибка Google Drive"));
rescueBtn.addEventListener("click", async () => {
  const history = savedSnapshots(await browser.storage.local.get(["beforeSync", "backupHistory"]));
  if (history[0]) download(history[0].found);
});
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.webhookConfig) webhookToken.value = "";
  if (area === "local" && (changes.driveStatus || changes.webhookStatus || changes.webhookConfig ||
      changes.syncProvider || changes.alarmWarning || changes.beforeSync || changes.backupHistory)) {
    renderDrive().catch(() => {});
  }
});

async function initialize() {
  const result = await browser.runtime.sendMessage({ type: "progress-init" });
  const provider = new URLSearchParams(location.search).get("provider") || result?.provider;
  if (provider === "webhook" || provider === "drive") selectedProvider = provider;
  await refresh();
  await renderDrive();
  if (result?.warning || result?.error) setStatus(result.warning || result.error, "bad");
}
