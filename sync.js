(function (root) {
  const P = root.WuwaProgress;
  const APP = "wuwa-map-progress";
  const MAX_RECORDS = 100000;
  const MAX_BYTES = 16 * 1024 * 1024;
  const validDevice = (id) => typeof id === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(id);
  const validId = (id) => typeof id === "string" && id.length <= 512 && id.trim() === id && id.includes("::");

  function create(device, found = []) {
    if (!validDevice(device)) throw new Error("Некорректный ID устройства");
    const records = {};
    for (const id of P.normalizeFound(found)) records[id] = [true, 0, device];
    return { version: 2, device, clock: 0, records, pages: {} };
  }

  function found(state) {
    return Object.keys(state.records).filter((id) => state.records[id][0]).sort();
  }

  function checkCapacity(state, ids) {
    let count = Object.keys(state.records).length;
    for (const id of ids) if (!Object.hasOwn(state.records, id)) count++;
    if (count > MAX_RECORDS) throw new Error("Превышен лимит 100 000 точек с учётом снятых отметок");
  }

  function edit(state, changes) {
    const next = changes.filter(([id, present]) => (state.records[id]?.[0] || false) !== present);
    if (!next.length) return false;
    checkCapacity(state, next.map(([id]) => id));
    if (state.clock + 1 >= 2 ** 48) throw new Error("Счётчик изменений исчерпан");
    state.clock++;
    for (const [id, present] of next) state.records[id] = [present, state.clock, state.device];
    return true;
  }

  function observe(state, origin, incoming) {
    if (incoming === null) {
      state.pages[origin] = null;
      return false;
    }
    const current = new Set(P.normalizeFound(incoming));
    const previous = state.pages[origin];
    const changes = [];
    let changed;
    if (previous !== undefined) {
      // A new list after a known missing key represents taps, including re-checks.
      const before = new Set(previous || []);
      for (const id of current) if (!before.has(id)) changes.push([id, true]);
      for (const id of before) if (!current.has(id)) changes.push([id, false]);
      changed = edit(state, changes);
    } else {
      const seed = [...current].filter((id) => !Object.hasOwn(state.records, id));
      checkCapacity(state, seed);
      for (const id of seed) state.records[id] = [true, 0, state.device];
      changed = seed.length > 0;
    }
    state.pages[origin] = [...current];
    return changed;
  }

  function replace(state, incoming) {
    const next = new Set(P.normalizeFound(incoming));
    const ids = new Set([...Object.keys(state.records), ...next]);
    return edit(state, [...ids].map((id) => [id, next.has(id)]));
  }

  function payload(state) {
    return {
      app: APP,
      version: 2,
      device: state.device,
      records: Object.entries(state.records).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    };
  }

  function validate(data) {
    if (!data || data.app !== APP || data.version !== 2 || !validDevice(data.device) ||
        !Array.isArray(data.records) || data.records.length > MAX_RECORDS) {
      throw new Error("Неизвестный формат синхронизации или превышен лимит точек");
    }
    const seen = new Set();
    for (const row of data.records) {
      if (!Array.isArray(row) || row.length !== 2) throw new Error("Повреждена запись синхронизации");
      const [id, value] = row;
      if (!validId(id) || seen.has(id) || !Array.isArray(value) || value.length !== 3 ||
          typeof value[0] !== "boolean" || !Number.isSafeInteger(value[1]) ||
          value[1] < 0 || value[1] >= 2 ** 48 || !validDevice(value[2])) {
        throw new Error("Повреждена запись синхронизации");
      }
      seen.add(id);
    }
    return data;
  }

  function merge(state, data) {
    validate(data);
    checkCapacity(state, data.records.map(([id]) => id));
    let changed = false;
    for (const [id, next] of data.records) {
      const current = state.records[id];
      state.clock = Math.max(state.clock, next[1]);
      if (!current || next[1] > current[1] ||
          (next[1] === current[1] && next[2] > current[2]) ||
          (next[1] === current[1] && next[2] === current[2] && !next[0] && current[0])) {
        state.records[id] = [...next];
        changed = true;
      }
    }
    return changed;
  }

  function checkSize(text) {
    if (new TextEncoder().encode(text).length > MAX_BYTES) {
      throw new Error("Размер данных синхронизации превышает 16 МиБ");
    }
    return text;
  }

  async function readText(response) {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0, text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        size += value.byteLength;
        if (size > MAX_BYTES) throw new Error("Размер ответа превышает 16 МиБ");
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  root.WuwaSync = { APP, create, found, edit, observe, replace, payload, validate, merge, checkSize, readText };
})(globalThis);
