// Encryption for the Inbox Manager page. Everything stored is always encrypted (lib/vault.js).
// Without a passphrase the key is stored with the data and the page opens straight away; the
// first time, this also encrypts whatever an older version stored. With a passphrase, this shows
// the lock screen when Firefox starts and after a while without use, and locks again on request.
(function (LIM) {
  "use strict";

  const V = LIM.vault;
  const { h, clear } = LIM.dom;
  const SESSION = ["vaultKey", "vaultSeen"];
  const SEEN_EVERY_MS = 20000;   // how often use of the page is noted while it is in use
  const CHECK_EVERY_MS = 15000;  // how often the page checks whether it should lock
  const DEFAULT_LOCK_MIN = 30;
  const LOCK_CHOICES = [
    { min: 5, label: "After 5 minutes unused" },
    { min: 15, label: "After 15 minutes unused" },
    { min: 30, label: "After 30 minutes unused" },
    { min: 60, label: "After 1 hour unused" },
    { min: 240, label: "After 4 hours unused" },
    { min: 0, label: "When Firefox closes" },
    { min: -1, label: "When this tab closes" },
  ];

  // env: { area: storage.local, session: storage.session (or null), onSessionChanged(fn),
  //        background(): the background page (or null), reload() }
  function createLock(env, store) {
    let meta = null;        // the vault record
    let raw = null;         // the data key, while unlocked
    let lastActive = Date.now();
    let seenAt = 0;
    let locking = false;
    let bg = null;
    let created = false;    // encryption was set up just now (this start)

    const hasPassphrase = () => V.hasPassphrase(meta);
    // Minutes unused before locking; 0 never locks on its own, -1 locks when the tab closes.
    const lockAfter = () => (!hasPassphrase() ? 0 : typeof meta.lockAfterMin === "number" ? meta.lockAfterMin : DEFAULT_LOCK_MIN);
    const fresh = (seen) => lockAfter() === 0 || (lockAfter() > 0 && Date.now() - (seen || 0) <= lockAfter() * 60000);

    // With a passphrase, keeps the key in memory for the rest of this Firefox session (never on
    // disk), so reopening the page doesn't ask again.
    async function remember() {
      if (!env.session) return;
      if (!hasPassphrase() || lockAfter() < 0) { await forget(); return; }
      seenAt = Date.now();
      await env.session.set({ vaultKey: V.toB64(raw), vaultSeen: seenAt });
    }

    async function forget() { if (env.session) await Promise.resolve(env.session.remove(SESSION)).catch(() => {}); }

    // A key kept from earlier in this Firefox session, if it is still good.
    async function kept() {
      if (!env.session) return null;
      const s = await env.session.get(SESSION);
      if (!s.vaultKey) return null;
      const k = fresh(s.vaultSeen) ? V.fromB64(s.vaultKey) : null;
      if (k && await V.matches(meta, k)) return k;
      await forget();
      return null;
    }

    // Saves go through the background page, so one started as the tab closes still finishes.
    function writerFor(key) {
      if (!bg || !bg.LIM || !bg.LIM.writer) return null;
      const b64 = V.toB64(key);
      return (name, json) => bg.LIM.writer.save(name, json, b64);
    }

    async function open(key, extra) {
      raw = key;
      store.setCipher(await V.cipher(key), writerFor(key));
      await store.load(extra);
      lastActive = Date.now();
      await remember();
    }

    // Encryption without a passphrase: a new key, stored with the data. What is already stored
    // is encrypted in the same write as the new vault record.
    async function startWithoutPassphrase() {
      const made = await V.createDevice();
      meta = made.meta;
      try { await open(made.raw, { vault: made.meta }); } catch (e) { meta = null; raw = null; throw e; }
      created = true;
    }

    // Resolves once the stored data is unlocked and loaded.
    async function gate(root) {
      bg = env.background ? await Promise.resolve(env.background()).catch(() => null) : null;
      meta = (await env.area.get("vault")).vault || null;
      if (!meta) { await startWithoutPassphrase(); return; }
      if (V.isVault(meta) && meta.mode === "device") {
        const k = await V.deviceKey(meta).catch(() => null);
        if (k) { await open(k); return; }
      } else if (hasPassphrase()) {
        const k = await kept();
        if (k) { await open(k); return; }
      }
      const box = h("div", { class: "lock" });
      root.appendChild(box);
      await new Promise((resolve) => {
        const done = () => { box.remove(); resolve(); };
        if (hasPassphrase()) unlockScreen(box, done);
        else damagedScreen(box, done);
      });
    }

    // ---- screens ----

    function card(box, title, ...body) {
      clear(box);
      box.append(h("div", { class: "lock-card" }, h("div", { class: "lock-mark", "aria-hidden": "true" }, lockIcon()), h("h1", { text: title }), body));
      const first = box.querySelector("input:not([type=checkbox])");
      if (first) first.focus();
    }

    function lockIcon() {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", "M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5Zm-3 5a3 3 0 0 1 6 0v3H9V7Zm3 6a2 2 0 0 1 1 3.7V19h-2v-2.3A2 2 0 0 1 12 13Z");
      svg.appendChild(p);
      return svg;
    }

    // A labelled passphrase (or other) box. Also used by the dialogs in app.js.
    function field(label, attrs) {
      const input = h("input", Object.assign({ class: "lock-input", type: "password", spellcheck: "false", autocomplete: "off" }, attrs));
      return { input, el: h("label", { class: "lock-field" }, h("span", { class: "lock-label", text: label }), input) };
    }

    function showToggle(inputs, label) {
      const cb = h("input", { type: "checkbox" });
      cb.addEventListener("change", () => inputs.forEach((i) => { i.type = cb.checked ? "text" : "password"; }));
      return h("label", { class: "lock-check" }, cb, label || "Show passphrase");
    }

    function errorLine() { return h("p", { class: "lock-error", role: "alert", "aria-live": "assertive" }); }

    // Runs `fn` with the button showing that work is under way; shows a failure under the form.
    async function working(btn, text, err, fn) {
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = text;
      err.textContent = "";
      try { await fn(); } catch (e) {
        err.textContent = (e && e.message) || String(e);
        btn.disabled = false;
        btn.textContent = label;
        return false;
      }
      return true;
    }

    function newPassphraseProblem(a, b) {
      if ([...a].length < V.MIN_PASSPHRASE) return "Use at least " + V.MIN_PASSPHRASE + " characters. A few random words work well.";
      if (a !== b) return "The two passphrases are different.";
      return "";
    }

    // The recovery key, with a Copy button and "I saved it". onSaved(checked) follows the box.
    function recoveryBlock(recovery, onSaved) {
      const saved = h("input", { type: "checkbox" });
      const copy = h("button", { class: "btn", type: "button", onclick: async () => {
        try { await navigator.clipboard.writeText(recovery); copy.textContent = "Copied"; } catch (e) { copy.textContent = "Select and copy it"; }
      } }, "Copy");
      saved.addEventListener("change", () => onSaved(saved.checked));
      return [
        h("p", { text: "If you forget your passphrase, this key is the only other way to open your tags, notes and drafts. Keep it somewhere safe away from this computer, such as a password manager or on paper." }),
        h("div", { class: "lock-key" }, h("code", { class: "lock-key-text", text: recovery }), copy),
        h("label", { class: "lock-check" }, saved, "I saved my recovery key"),
      ];
    }

    function unlockScreen(box, done) {
      const pass = field("Passphrase", { id: "lock-pass" });
      const err = errorLine();
      const btn = h("button", { class: "btn btn-primary lock-go", type: "submit" }, "Unlock");
      const form = h("form", { class: "lock-form", onsubmit: async (ev) => {
        ev.preventDefault();
        if (!pass.input.value) { err.textContent = "Enter your passphrase."; return; }
        const ok = await working(btn, "Unlocking", err, async () => { await open(await V.unlock(meta, pass.input.value)); });
        if (ok) done(); else pass.input.select();
      } }, pass.el, err, btn);
      card(box, "The Inbox Manager is locked",
        h("p", { text: "Enter your passphrase to open your conversations, tags and notes." }),
        form,
        h("p", { class: "lock-alt" }, h("button", { class: "linklike", type: "button", onclick: () => recoverScreen(box, done) }, "Forgot your passphrase?")));
    }

    function recoverScreen(box, done) {
      const rec = field("Recovery key", { type: "text", id: "lock-rec", class: "lock-input lock-mono", placeholder: "ABCD-EFGH-…" });
      const pass = field("New passphrase", { id: "lock-new" });
      const again = field("Type it again", { id: "lock-again" });
      const err = errorLine();
      const btn = h("button", { class: "btn btn-primary lock-go", type: "submit" }, "Unlock and save new passphrase");
      const form = h("form", { class: "lock-form", onsubmit: async (ev) => {
        ev.preventDefault();
        const problem = newPassphraseProblem(pass.input.value, again.input.value);
        if (problem) { err.textContent = problem; return; }
        const ok = await working(btn, "Unlocking", err, async () => {
          const k = await V.unlockWithRecovery(meta, rec.input.value);
          const next = await V.rewrap(meta, k, pass.input.value);
          await env.area.set({ vault: next });
          meta = next;
          await open(k);
        });
        if (ok) done();
      } }, rec.el, pass.el, again.el, showToggle([pass.input, again.input]), err, btn);
      card(box, "Use your recovery key",
        h("p", { text: "Enter the recovery key you saved when you set your passphrase, then choose a new passphrase." }),
        form,
        h("p", { class: "lock-alt" }, h("button", { class: "linklike", type: "button", onclick: () => unlockScreen(box, done) }, "Back")),
        eraseBlock(done, "Lost both?"));
    }

    function damagedScreen(box, done) {
      card(box, "Your stored data can't be opened",
        h("p", { text: "The encryption settings stored by the Inbox Manager are damaged, so your data can't be decrypted." }),
        eraseBlock(done, "Start over"));
    }

    function eraseBlock(done, title) {
      const area = h("div", { class: "lock-erase" });
      const err = errorLine();
      const ask = () => {
        clear(area);
        const go = h("button", { class: "btn btn-danger", type: "button" }, "Erase everything stored here");
        go.addEventListener("click", async () => {
          if (await working(go, "Erasing", err, async () => { await erase(); await startWithoutPassphrase(); })) done();
        });
        area.append(
          h("p", { class: "lock-warn", text: "This deletes everything the Inbox Manager stored on this computer. It can't be undone." }),
          h("div", { class: "lock-row" }, go, h("button", { class: "btn", type: "button", onclick: show }, "Cancel")),
          err);
      };
      const show = () => {
        clear(area);
        area.append(
          h("h2", { text: title }),
          h("p", { text: "You can erase what the Inbox Manager stored on this computer and start again. Conversations and connections come back with the next sync from LinkedIn. Tags, notes, drafts and the log of sent messages can't be recovered." }),
          h("button", { class: "btn", type: "button", onclick: ask }, "Erase and start over"));
      };
      show();
      return area;
    }

    async function erase() {
      const keys = LIM.store.KEYS.filter((k) => !LIM.store.PLAIN.includes(k)).concat(["vault"]);
      await env.area.remove(keys);
      await forget();
      meta = null;
      raw = null;
    }

    // ---- while open ----

    // Notes that the page is in use, so it doesn't lock.
    function touch() {
      lastActive = Date.now();
      if (raw && env.session && hasPassphrase() && lockAfter() >= 0 && lastActive - seenAt > SEEN_EVERY_MS) {
        seenAt = lastActive;
        Promise.resolve(env.session.set({ vaultSeen: seenAt })).catch(() => {});
      }
    }

    // Saves what is waiting, forgets the key and reloads the page, which then shows the lock.
    async function lockNow() {
      if (locking || !hasPassphrase()) return;
      locking = true;
      await store.flush();
      await forget();
      raw = null;
      env.reload();
    }

    // isBusy(): true while a sync or a send is running; the page doesn't lock in the middle of one.
    function watch(isBusy) {
      for (const ev of ["pointerdown", "keydown", "wheel", "input"]) document.addEventListener(ev, touch, { capture: true, passive: true });
      const timer = setInterval(() => {
        const min = lockAfter();
        if (min <= 0 || locking) return;
        if (isBusy && isBusy()) { touch(); return; }
        if (Date.now() - lastActive > min * 60000) lockNow();
      }, CHECK_EVERY_MS);
      // The background page forgot the key (unused for too long, for example while the computer slept).
      if (env.onSessionChanged) env.onSessionChanged((changes) => {
        if (changes.vaultKey && changes.vaultKey.newValue == null && hasPassphrase() && lockAfter() >= 0 && raw && !locking) lockNow();
      });
      return timer;
    }

    async function setLockAfter(min) {
      if (!hasPassphrase()) throw new Error("There is no passphrase, so nothing locks.");
      if (!LOCK_CHOICES.some((c) => c.min === min)) throw new Error("Not a lock choice: " + min);
      const next = Object.assign({}, meta, { lockAfterMin: min });
      await env.area.set({ vault: next });
      meta = next;
      lastActive = Date.now();
      await remember();
    }

    // Turning a passphrase on, step 1: checks it and makes a new data key and recovery key.
    // Nothing is stored yet. Returns { meta, raw, recovery }.
    async function preparePassphrase(passphrase) {
      return V.create(passphrase);
    }

    // Step 2, once the recovery key is saved: everything is encrypted again under the new key
    // (the old one was stored on disk), and the new vault record replaces the old one, in one write.
    async function commitPassphrase(made) {
      await store.rekey(await V.cipher(made.raw), writerFor(made.raw), { vault: made.meta });
      meta = made.meta;
      raw = made.raw;
      lastActive = Date.now();
      await remember();
    }

    // The current passphrase is asked for again, so nobody can change it at an unlocked computer.
    async function changePassphrase(current, next) {
      await V.unlock(meta, current);
      const updated = await V.rewrap(meta, raw, next);
      await env.area.set({ vault: updated });
      meta = updated;
    }

    // Keeps the data encrypted, but stores its key with it again. Asks for the passphrase first.
    async function removePassphrase(current) {
      await V.unlock(meta, current);
      const updated = await V.toDevice(meta, raw);
      await env.area.set({ vault: updated });
      meta = updated;
      await forget();
    }

    return {
      gate, watch, touch, lockNow, setLockAfter, preparePassphrase, commitPassphrase, changePassphrase, removePassphrase,
      newPassphraseProblem, field, showToggle, errorLine, recoveryBlock,
      lockAfter, hasPassphrase, LOCK_CHOICES,
      get created() { return created; },
      get unlocked() { return !!raw; },
      _idle: (ms) => { lastActive = Date.now() - ms; },
    };
  }

  LIM.lock = { createLock, LOCK_CHOICES, DEFAULT_LOCK_MIN };
})(window.LIM = window.LIM || {});
