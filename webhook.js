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
      token,
      headerName,
    };
  }

  function hostPermission(config) {
    // Firefox match patterns omit the port. Requests still use the full URL.
    return { origins: ["https://" + new URL(config.url).hostname + "/*"] };
  }

  async function request(url, options = {}) {
    try {
      return await fetch(url, {
        ...options,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new Error("Нет связи с сервером синхронизации. Проверьте конечный HTTPS-адрес без перенаправлений.");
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

    async *snapshots() {
      let after = "";
      let count = 0;
      do {
        const page = await this.pull(after);
        for (const item of page.snapshots) {
          if (++count > 1000) throw new Error("Слишком много снимков устройств на сервере");
          yield item;
        }
        if (page.next == null) return;
        if (typeof page.next !== "string" || page.next <= after || page.next !== page.snapshots.at(-1)?.device) {
          throw new Error("Повреждён указатель следующей страницы синхронизации");
        }
        after = page.next;
      } while (after);
    }

    async pull(after = "") {
      this.check();
      const target = new URL(this.config.url);
      target.searchParams.set("game", this.game);
      target.searchParams.set("after", after);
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
      const text = await root.WuwaSync.readText(res);
      let parsed;
      try {
        parsed = JSON.parse(text);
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
          const device = typeof item?.device === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(item.device) ? " устройства " + item.device : "";
          throw new Error("Повреждён снимок" + device + " на сервере. Данные не перезаписаны.");
        }
      }
      return { snapshots: validated, next: parsed.next };
    }

    async push(snapshot) {
      this.check();
      const res = await request(this.config.url, {
        method: "POST",
        headers: this.headers({ "Content-Type": "application/json", Accept: "application/json" }),
        body: root.WuwaSync.checkSize(JSON.stringify({
          game: this.game,
          device: snapshot.device,
          payload: snapshot,
        })),
      });
      this.check();
      if (res.status === 401 || res.status === 403) {
        throw new Error("Сервер отклонил ключ доступа. Проверьте настройки вебхука.");
      }
      if (!res.ok) {
        throw new Error("Ошибка сохранения на сервере: HTTP " + res.status);
      }
      const text = await root.WuwaSync.readText(res);
      let saved;
      try { saved = JSON.parse(text)?.ok; } catch {}
      if (saved !== true) throw new Error("Сервер не подтвердил сохранение отметок");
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
