(function (root) {
  const GAME = "wuwa";
  const DEFAULT_HEADER = "X-Sync-Token";
  const CONSENT = { data_collection: ["websiteActivity", "authenticationInfo"] };

  function normalizeConfig(input) {
    const rawUrl = String(input?.url || "").trim();
    const token = String(input?.token || "").trim();
    const headerName = String(input?.headerName || DEFAULT_HEADER).trim() || DEFAULT_HEADER;
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("Укажите корректный HTTPS-адрес вебхука");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Адрес вебхука должен начинаться с https://");
    }
    if (parsed.username || parsed.password) {
      throw new Error("Не указывайте логин и пароль в адресе вебхука");
    }
    if (!token || token.length > 512) {
      throw new Error("Укажите ключ доступа для заголовка авторизации");
    }
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(headerName)) {
      throw new Error("Некорректное имя заголовка авторизации");
    }
    parsed.hash = "";
    return {
      url: parsed.href,
      origin: parsed.origin,
      token,
      headerName,
    };
  }

  function hostPermission(config) {
    return { origins: [config.origin + "/*"] };
  }

  async function request(url, options = {}) {
    try {
      return await fetch(url, {
        ...options,
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new Error("Нет связи с сервером синхронизации. Локальные изменения сохранены; повтор — автоматически.");
    }
  }

  class WebhookClient {
    constructor(config, check, game = GAME) {
      this.config = normalizeConfig(config);
      this.check = check || (() => {});
      this.game = game;
    }

    headers(extra = {}) {
      return {
        ...extra,
        [this.config.headerName]: this.config.token,
      };
    }

    async pull() {
      this.check();
      const target = new URL(this.config.url);
      target.searchParams.set("game", this.game);
      const res = await request(target.href, {
        method: "GET",
        headers: this.headers({ Accept: "application/json" }),
      });
      this.check();
      if (res.status === 401 || res.status === 403) {
        throw new Error("Сервер отклонил ключ доступа. Проверьте настройки вебхука.");
      }
      if (res.status === 404) {
        throw new Error("Вебхук не найден (HTTP 404). Проверьте адрес и активность воркфлоу в n8n.");
      }
      if (!res.ok) {
        throw new Error("Ошибка сервера синхронизации: HTTP " + res.status);
      }
      const text = await res.text();
      if (text.length > 16 * 1024 * 1024) {
        throw new Error("Ответ сервера синхронизации слишком большой");
      }
      let parsed;
      try {
        parsed = text.trim() ? JSON.parse(text) : { snapshots: [] };
      } catch {
        throw new Error("Сервер вернул повреждённый JSON. Данные не перезаписаны.");
      }
      const list = Array.isArray(parsed) ? parsed : parsed?.snapshots;
      if (!Array.isArray(list)) {
        throw new Error("Неизвестный формат ответа сервера синхронизации");
      }
      if (list.length > 1000) {
        throw new Error("Слишком много снимков устройств на сервере");
      }
      const validated = [];
      for (const item of list) {
        try {
          validated.push(root.WuwaSync.validate(item));
        } catch {
          throw new Error("Повреждён снимок синхронизации на сервере. Данные не перезаписаны.");
        }
      }
      return validated;
    }

    async push(snapshot) {
      this.check();
      const res = await request(this.config.url, {
        method: "POST",
        headers: this.headers({ "Content-Type": "application/json", Accept: "application/json" }),
        body: JSON.stringify({
          game: this.game,
          device: snapshot.device,
          payload: snapshot,
        }),
      });
      this.check();
      if (res.status === 401 || res.status === 403) {
        throw new Error("Сервер отклонил ключ доступа. Проверьте настройки вебхука.");
      }
      if (!res.ok) {
        throw new Error("Ошибка сохранения на сервере: HTTP " + res.status);
      }
    }
  }

  root.WuwaWebhook = {
    GAME,
    DEFAULT_HEADER,
    CONSENT,
    normalizeConfig,
    hostPermission,
    WebhookClient,
  };
})(globalThis);
