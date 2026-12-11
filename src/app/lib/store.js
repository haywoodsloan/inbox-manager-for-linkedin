// Local storage for everything the Inbox Manager keeps: synced conversations and connections,
// downloaded threads, your tags, notes and drafts, a log of messages sent from here, and preferences.
(function (LIM) {
  "use strict";

  const KEYS = ["me", "conversations", "connections", "threads", "tags", "notes", "drafts", "sendLog", "sync", "prefs", "queryIds"];
  const DEFAULT_PREFS = {
    sort: "activity-desc",
    syncFolders: ["focused", "other", "archived", "requests"],
    query: "",
  };

  function blank() {
    return {
      me: null,
      conversations: {},
      connections: {},
      threads: {},
      tags: {},
      notes: {},
      drafts: {},
      sendLog: [],
      sync: { lastSyncAt: 0, folders: {} },
      prefs: Object.assign({}, DEFAULT_PREFS),
      queryIds: {},
    };
  }

  const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v);

  // options.onError(error, key): called when Firefox cannot write to storage.
  function createStore(area, options) {
    const opts = options || {};
    const data = blank();
    const timers = {};

    async function load() {
      const got = await area.get(KEYS);
      const fresh = blank();
      for (const k of KEYS) {
        const v = got[k];
        if (v == null) continue;
        // Ignore a stored value of the wrong shape instead of failing on it later.
        if (Array.isArray(fresh[k]) ? Array.isArray(v) : isPlain(v)) data[k] = v;
      }
      // Your account is only known by its LinkedIn ID.
      if (data.me && (typeof data.me.urn !== "string" || !data.me.urn)) data.me = null;
      data.prefs = Object.assign({}, DEFAULT_PREFS, data.prefs);
      if (!Array.isArray(data.prefs.syncFolders)) data.prefs.syncFolders = DEFAULT_PREFS.syncFolders.slice();
      if (!isPlain(data.sync.folders)) data.sync.folders = {};
      if (data.sync.connections != null && !isPlain(data.sync.connections)) delete data.sync.connections;
      return data;
    }

    function write(key) {
      delete timers[key];
      return Promise.resolve()
        .then(() => area.set({ [key]: data[key] }))
        .catch((e) => { if (opts.onError) opts.onError(e, key); });
    }

    // Saves one key now, or within `delayMs` if more changes are likely to follow. A waiting
    // save is not pushed back by later changes, so steady activity still reaches the disk.
    function save(key, delayMs) {
      if (delayMs) {
        if (!timers[key]) timers[key] = setTimeout(() => write(key), delayMs);
        return Promise.resolve();
      }
      clearTimeout(timers[key]);
      return write(key);
    }

    // Writes everything that is still waiting on a timer. Called when the page is closing.
    function flush() {
      const pending = Object.keys(timers);
      pending.forEach((k) => clearTimeout(timers[k]));
      return Promise.all(pending.map(write));
    }

    async function reloadKey(key) {
      const got = await area.get(key);
      if (got[key] != null) data[key] = got[key];
      return data[key];
    }

    return { data, load, save, flush, reloadKey };
  }

  // In-memory stand-in for browser.storage.local (used by tests).
  function memoryArea(seed) {
    const mem = Object.assign({}, seed || {});
    return {
      async get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in mem) out[k] = JSON.parse(JSON.stringify(mem[k]));
        return out;
      },
      async set(obj) { for (const k of Object.keys(obj)) mem[k] = JSON.parse(JSON.stringify(obj[k])); },
    };
  }

  LIM.store = { createStore, memoryArea, DEFAULT_PREFS, KEYS };
})(window.LIM = window.LIM || {});
