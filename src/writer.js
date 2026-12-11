// Runs in the background page. Encrypts and writes values for the Inbox Manager page, so a save
// that starts as its tab closes still reaches the disk (the page's own work stops with the tab).
// Forgets the unlocked key once the Inbox Manager has not been used for the time you chose.
(function (LIM) {
  "use strict";

  const V = LIM.vault;
  const chains = {};

  // json: the value as JSON. keyB64: the data key. Writes of one key happen in the order asked.
  function save(key, json, keyB64) {
    const k = String(key), text = String(json), raw = V.fromB64(String(keyB64));
    const run = async () => {
      const c = await V.cipher(raw);
      await browser.storage.local.set({ [k]: await c.encryptText(k, text) });
    };
    chains[k] = (chains[k] || Promise.resolve()).catch(() => {}).then(run);
    return chains[k];
  }

  // The key stays in memory (storage.session) between visits; this drops it when it is stale.
  async function forgetIdleKey(now) {
    const s = await browser.storage.session.get(["vaultKey", "vaultSeen"]);
    if (!s.vaultKey) return false;
    const { vault } = await browser.storage.local.get("vault");
    const min = vault && typeof vault.lockAfterMin === "number" ? vault.lockAfterMin : 30;
    // A minute's grace: the open page locks itself first and saves what it has. Without a
    // passphrase there is nothing to keep in memory.
    const stale = !vault || vault.mode !== "passphrase" || min < 0 || (min > 0 && (now || Date.now()) - (s.vaultSeen || 0) > min * 60000 + 60000);
    if (stale) await browser.storage.session.remove(["vaultKey", "vaultSeen"]);
    return stale;
  }

  LIM.writer = { save, forgetIdleKey };
})(window.LIM = window.LIM || {});
