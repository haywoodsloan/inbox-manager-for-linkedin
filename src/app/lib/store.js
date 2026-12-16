// Local storage for everything the Inbox Manager keeps: synced conversations and connections,
// downloaded threads, your tags, notes and drafts, a log of messages sent from here, and preferences.
// With a cipher (see vault.js) every value is encrypted before it is written, except LinkedIn's
// query versions, which bridge.js also writes and which say nothing about you.
(function (LIM) {
  "use strict";

  const KEYS = ["me", "conversations", "connections", "threads", "tags", "notes", "drafts", "sendLog", "sync", "prefs", "queryIds"];
  const PLAIN = ["queryIds"];
  const DEFAULT_PREFS = {
    sort: "activity-desc",
    syncFolders: ["focused", "other", "archived", "requests"],
    query: "",
    syncOnOpen: true,   // sync each time the Inbox Manager opens
    checkMinutes: 1,    // look for new messages this often while it stays open (0 = never; see live.js)
    taskNotify: false,  // a Firefox notification when a background task stops or finishes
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
  // options.cipher: encrypts values before they are written (can also be set later with setCipher).
  // options.writer(key, json): optional; encrypts and writes one value outside this page (in the
  // background page), so a write started as the tab closes still finishes. Called synchronously.
  function createStore(area, options) {
    const opts = options || {};
    const data = blank();
    const timers = {};
    const chains = {};
    let cipher = opts.cipher || null;
    let writer = opts.writer || null;
    let holding = null;  // keys saved while the data key is being changed; written after
    const sealed = (k) => cipher && !PLAIN.includes(k);

    // What is written for a key: the value itself, or an encrypted copy of it.
    async function stored(k, v) { return sealed(k) ? cipher.encrypt(k, v) : v; }

    // A stored value as the page uses it. Encrypted values need the cipher; a value that cannot
    // be decrypted is reported in `unreadable` and treated as missing.
    async function readable(k, v, unreadable) {
      if (v == null || !cipher || !cipher.isSealed(v)) return v;
      try { return await cipher.decrypt(k, v); } catch (e) { if (unreadable) unreadable.push(k); return null; }
    }

    // extra: more values to write in the same step as encrypting what was stored unencrypted (the
    // vault record, when encryption is first turned on). One write, so it all happens or none of it.
    async function load(extra) {
      const got = await area.get(KEYS);
      const fresh = blank();
      const unreadable = [];
      const plain = {};
      for (const k of KEYS) {
        const raw = got[k];
        if (raw == null) continue;
        if (sealed(k) && !cipher.isSealed(raw)) plain[k] = raw;
        const v = await readable(k, raw, unreadable);
        if (v == null) continue;
        // Ignore a stored value of the wrong shape instead of failing on it later.
        if (Array.isArray(fresh[k]) ? Array.isArray(v) : isPlain(v)) data[k] = v;
      }
      if (cipher && (Object.keys(plain).length || extra)) await encryptStored(plain, extra);
      store.unreadable = unreadable;
      // Your account is only known by its LinkedIn ID.
      if (data.me && (typeof data.me.urn !== "string" || !data.me.urn)) data.me = null;
      data.prefs = Object.assign({}, DEFAULT_PREFS, data.prefs);
      if (!Array.isArray(data.prefs.syncFolders)) data.prefs.syncFolders = DEFAULT_PREFS.syncFolders.slice();
      if (!isPlain(data.sync.folders)) data.sync.folders = {};
      if (data.sync.connections != null && !isPlain(data.sync.connections)) delete data.sync.connections;
      return data;
    }

    // Replaces values that were stored unencrypted (by an older version) with encrypted copies.
    // Each copy is decrypted again and compared before anything is written, and everything is
    // written in one step, so a failure leaves the old values as they were.
    async function encryptStored(plain, extra) {
      const out = Object.assign({}, extra || {});
      for (const k of Object.keys(plain)) {
        const text = await cipher.encrypt(k, plain[k]);
        if (JSON.stringify(await cipher.decrypt(k, text)) !== JSON.stringify(plain[k])) throw new Error("Encrypting your " + k + " did not check out, so nothing was changed.");
        out[k] = text;
      }
      await area.set(out);
    }

    // Writes one key. Writes of the same key run in order, so an older copy never lands last.
    function write(key) {
      delete timers[key];
      let done;
      if (writer && sealed(key)) {
        // Handed over right now (the writer keeps its own order), even if the page is closing.
        try { done = Promise.resolve(writer(key, JSON.stringify(data[key] === undefined ? null : data[key]))); } catch (e) { done = Promise.reject(e); }
      } else {
        done = (chains[key] || Promise.resolve()).then(() => stored(key, data[key])).then((v) => area.set({ [key]: v }));
      }
      chains[key] = done.catch((e) => { if (opts.onError) opts.onError(e, key); });
      return chains[key];
    }

    // Saves one key now, or within `delayMs` if more changes are likely to follow. A waiting
    // save is not pushed back by later changes, so steady activity still reaches the disk.
    function save(key, delayMs) {
      if (holding) { holding.add(key); return Promise.resolve(); }
      if (delayMs) {
        if (!timers[key]) timers[key] = setTimeout(() => write(key), delayMs);
        return Promise.resolve();
      }
      clearTimeout(timers[key]);
      return write(key);
    }

    // Writes everything that is still waiting on a timer, and waits for writes under way.
    // Called when the page is closing or locking.
    function flush() {
      const pending = Object.keys(timers);
      pending.forEach((k) => clearTimeout(timers[k]));
      pending.forEach(write);
      return Promise.all(Object.values(chains));
    }

    async function reloadKey(key) {
      const got = await area.get(key);
      const v = await readable(key, got[key]);
      if (isPlain(v)) data[key] = v;
      return data[key];
    }

    function setCipher(c, w) { cipher = c || null; writer = w || null; }

    // Encrypts everything again under a new key (when a passphrase is turned on) and writes it,
    // with `extra` (the new vault record), in one step. If that fails, the old key stays in use.
    // Changes made meanwhile are held back, then written under whichever key is in use.
    async function rekey(nextCipher, nextWriter, extra) {
      await flush();
      holding = new Set();
      try {
        const out = Object.assign({}, extra || {});
        for (const k of KEYS) {
          if (PLAIN.includes(k)) continue;
          const json = JSON.stringify(data[k] === undefined ? null : data[k]);
          const text = await nextCipher.encryptText(k, json);
          if (JSON.stringify(await nextCipher.decrypt(k, text)) !== json) throw new Error("Encrypting your " + k + " did not check out, so nothing was changed.");
          out[k] = text;
        }
        await area.set(out);
        cipher = nextCipher;
        writer = nextWriter || null;
      } finally {
        const held = holding;
        holding = null;
        held.forEach((k) => write(k));
      }
    }

    const store = { data, load, save, flush, reloadKey, setCipher, rekey, unreadable: [] };
    return store;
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
      async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete mem[k]; },
      _mem: mem,
    };
  }

  LIM.store = { createStore, memoryArea, DEFAULT_PREFS, KEYS, PLAIN };
})(window.LIM = window.LIM || {});
