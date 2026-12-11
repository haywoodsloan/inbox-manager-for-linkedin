// Encryption for everything the Inbox Manager stores. Nothing readable is written to disk:
//
// - A random 256-bit data key encrypts each stored value with AES-GCM. Each value is bound to
//   its name, so one stored value cannot be swapped in for another.
// - Without a passphrase ("device" mode) the data key is stored next to the data. That keeps the
//   data from being read as plain text, but not from someone who copies the whole profile.
// - With a passphrase ("passphrase" mode) the data key is kept on disk only in wrapped
//   (encrypted) form, twice: once under a key made from your passphrase with Argon2id
//   (RFC 9106's recommended settings: 64 MiB, 3 passes, 4 lanes), and once under your recovery
//   key (160 random bits). While unlocked, the data key lives in memory only (the page, and
//   storage.session, which Firefox never writes to disk and empties when it closes).
//
// Argon2id comes from hash-wasm (vendor/argon2.umd.min.js, MIT); everything else is the
// browser's own Web Crypto.
(function (LIM) {
  "use strict";

  const VERSION = 1;
  const PREFIX = "lim1:";                  // marks an encrypted stored value
  const KDF = { name: "argon2id", t: 3, p: 4, m: 65536 }; // m in KiB
  const MIN_PASSPHRASE = 12;
  const RECOVERY_BYTES = 20;               // 32 base32 characters
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const subtle = () => globalThis.crypto.subtle;
  const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

  class VaultError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  // ---- encodings ----

  function toB64(bytes) {
    if (bytes.toBase64) return bytes.toBase64();
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function fromB64(text) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
    const s = atob(text);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function toBase32(bytes) {
    let bits = 0, value = 0, out = "";
    for (const b of bytes) {
      value = (value << 8) | b;
      bits += 8;
      while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += B32[(value << (5 - bits)) & 31];
    return out;
  }

  function fromBase32(text) {
    const out = [];
    let bits = 0, value = 0;
    for (const ch of text) {
      const i = B32.indexOf(ch);
      if (i < 0) return null;
      value = (value << 5) | i;
      bits += 5;
      if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return new Uint8Array(out);
  }

  // "ABCD-EFGH-..." for showing; spaces, dashes, case and easily confused characters are forgiven.
  function formatRecovery(bytes) { return toBase32(bytes).match(/.{1,4}/g).join("-"); }
  function parseRecovery(text) {
    const clean = String(text || "").toUpperCase().replace(/[\s-]/g, "").replace(/0/g, "O").replace(/1/g, "I").replace(/8/g, "B");
    if (clean.length !== Math.ceil(RECOVERY_BYTES * 8 / 5)) return null;
    const bytes = fromBase32(clean);
    return bytes && bytes.length === RECOVERY_BYTES ? bytes : null;
  }

  // ---- keys ----

  function hashwasm() {
    const hw = globalThis.hashwasm || (typeof window !== "undefined" && window.hashwasm);
    if (!hw || !hw.argon2id) throw new VaultError("no-kdf", "The encryption library did not load.");
    return hw;
  }

  async function aesKey(raw, usages) {
    return subtle().importKey("raw", raw, { name: "AES-GCM" }, false, usages || ["encrypt", "decrypt"]);
  }

  // The key that wraps the data key, from a passphrase.
  async function passphraseKey(passphrase, kdf) {
    if (!kdf || kdf.name !== "argon2id") throw new VaultError("bad-vault", "The stored encryption settings are not recognised.");
    const raw = await hashwasm().argon2id({
      password: String(passphrase).normalize("NFC"),
      salt: fromB64(kdf.salt),
      iterations: kdf.t,
      parallelism: kdf.p,
      memorySize: kdf.m,
      hashLength: 32,
      outputType: "binary",
    });
    return aesKey(raw);
  }

  // The key that wraps the data key, from the recovery key. It is random, so HKDF is enough.
  async function recoveryKey(bytes, salt) {
    const base = await subtle().importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
    return subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: fromB64(salt), info: enc.encode("lim-recovery") },
      base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  async function seal(key, bytes, label) {
    const iv = random(12);
    const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(label) }, key, bytes));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return toB64(out);
  }

  async function open(key, text, label) {
    const all = fromB64(text);
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: all.subarray(0, 12), additionalData: enc.encode(label) }, key, all.subarray(12)));
  }

  function checkPassphrase(passphrase) {
    if (typeof passphrase !== "string" || [...passphrase].length < MIN_PASSPHRASE) {
      throw new VaultError("short-passphrase", "Use at least " + MIN_PASSPHRASE + " characters.");
    }
  }

  // ---- the vault record (stored as "vault"; holds no secrets) ----

  function isVault(meta) {
    if (!meta || meta.v !== VERSION || typeof meta.check !== "string") return false;
    if (meta.mode === "device") return typeof meta.key === "string";
    return meta.mode === "passphrase" && !!meta.kdf && typeof meta.kdf.salt === "string" && typeof meta.pass === "string" &&
      typeof meta.rec === "string" && typeof meta.recSalt === "string";
  }

  const hasPassphrase = (meta) => isVault(meta) && meta.mode === "passphrase";

  const checkValue = async (raw) => seal(await aesKey(raw), enc.encode("lim-check"), "lim-check");

  // A new data key, wrapped under the passphrase and a new recovery key.
  // Returns { meta, raw (the data key), recovery (to show once) }.
  async function create(passphrase, opts) {
    checkPassphrase(passphrase);
    const kdf = Object.assign({}, (opts && opts.kdf) || KDF, { salt: toB64(random(16)) });
    const raw = random(32);
    const rec = random(RECOVERY_BYTES);
    const meta = { v: VERSION, mode: "passphrase", kdf, recSalt: toB64(random(16)), createdAt: Date.now(), lockAfterMin: (opts && opts.lockAfterMin) != null ? opts.lockAfterMin : 30 };
    meta.pass = await seal(await passphraseKey(passphrase, kdf), raw, "lim-dek-pass");
    meta.rec = await seal(await recoveryKey(rec, meta.recSalt), raw, "lim-dek-recovery");
    meta.check = await checkValue(raw);
    return { meta, raw, recovery: formatRecovery(rec) };
  }

  // A new data key stored with the data, for use without a passphrase. Returns { meta, raw }.
  async function createDevice() {
    const raw = random(32);
    return { meta: await toDevice(null, raw), raw };
  }

  // The same data key, stored with the data (the passphrase is turned off).
  async function toDevice(meta, raw) {
    return { v: VERSION, mode: "device", key: toB64(raw), check: await checkValue(raw), createdAt: (meta && meta.createdAt) || Date.now() };
  }

  // The data key of a vault without a passphrase.
  async function deviceKey(meta) {
    if (!isVault(meta) || meta.mode !== "device") throw new VaultError("bad-vault", "The stored encryption settings are damaged.");
    const raw = fromB64(meta.key);
    if (!await matches(meta, raw)) throw new VaultError("bad-vault", "The stored encryption settings are damaged.");
    return raw;
  }

  // Whether `raw` is this vault's data key (a key kept in memory from before may belong to an
  // older vault).
  async function matches(meta, raw) {
    if (!isVault(meta) || !ArrayBuffer.isView(raw) || raw.length !== 32) return false;
    try { return dec.decode(await open(await aesKey(raw), meta.check, "lim-check")) === "lim-check"; } catch (e) { return false; }
  }

  async function unlock(meta, passphrase) {
    if (!hasPassphrase(meta)) throw new VaultError("bad-vault", "The stored encryption settings are damaged.");
    const key = await passphraseKey(passphrase, meta.kdf);
    try { return await open(key, meta.pass, "lim-dek-pass"); } catch (e) {
      throw new VaultError("wrong-passphrase", "That passphrase is not right.");
    }
  }

  async function unlockWithRecovery(meta, recovery) {
    if (!hasPassphrase(meta)) throw new VaultError("bad-vault", "The stored encryption settings are damaged.");
    const bytes = parseRecovery(recovery);
    if (!bytes) throw new VaultError("wrong-recovery", "A recovery key has 32 letters and digits, like ABCD-EFGH-...");
    try { return await open(await recoveryKey(bytes, meta.recSalt), meta.rec, "lim-dek-recovery"); } catch (e) {
      throw new VaultError("wrong-recovery", "That recovery key is not right.");
    }
  }

  // The same data key under a new passphrase (new salt, current settings). The recovery key stays.
  async function rewrap(meta, raw, passphrase) {
    if (!hasPassphrase(meta)) throw new VaultError("bad-vault", "There is no passphrase to change.");
    checkPassphrase(passphrase);
    const kdf = Object.assign({}, meta.kdf.m >= KDF.m ? meta.kdf : KDF, { salt: toB64(random(16)) });
    return Object.assign({}, meta, { kdf, pass: await seal(await passphraseKey(passphrase, kdf), raw, "lim-dek-pass") });
  }

  // ---- stored values ----

  const isSealed = (v) => typeof v === "string" && v.startsWith(PREFIX);

  // Encrypts and decrypts stored values with the data key. `name` is the storage key.
  async function cipher(raw) {
    const key = await aesKey(raw);
    return {
      isSealed,
      async encrypt(name, value) {
        return this.encryptText(name, JSON.stringify(value === undefined ? null : value));
      },
      // `json` is the value already turned into JSON.
      async encryptText(name, json) {
        return PREFIX + await seal(key, enc.encode(json), PREFIX + name);
      },
      async decrypt(name, text) {
        if (!isSealed(text)) throw new VaultError("not-sealed", "Not an encrypted value.");
        return JSON.parse(dec.decode(await open(key, text.slice(PREFIX.length), PREFIX + name)));
      },
    };
  }

  LIM.vault = {
    create, createDevice, toDevice, deviceKey, unlock, unlockWithRecovery, rewrap, matches, cipher, isVault, hasPassphrase, isSealed,
    parseRecovery, formatRecovery,
    toB64, fromB64, VaultError, KDF, MIN_PASSPHRASE, PREFIX,
  };
})(window.LIM = window.LIM || {});
