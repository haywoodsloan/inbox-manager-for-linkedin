// Signs the extension on addons.mozilla.org as an unlisted ("On your own") version and saves the signed .xpi.
//   AMO_JWT_ISSUER=… AMO_JWT_SECRET=… node scripts/amo-sign.js dist/inbox_manager_for_linkedin-0.7.0.zip dist/signed.xpi
// The key and secret come from https://addons.mozilla.org/developers/addon/api/key/.
// If that version is already on addons.mozilla.org (uploaded by hand, or by an earlier run), it downloads
// that version's signed file instead of uploading again.
// Uses AMO's API v5: https://mozilla.github.io/addons-server/topics/api/addons.html
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { readZip } = require("./publish-update.js");

class SignError extends Error {}
const fail = (msg) => { throw new SignError(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The token AMO expects in "Authorization: JWT …": HS256, valid for 5 minutes, a new jti every time.
function jwt(issuer, secret, now = Date.now()) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const unsigned = part({ alg: "HS256", typ: "JWT" }) + "." + part({ iss: issuer, jti: crypto.randomUUID(), iat, exp: iat + 300 });
  return unsigned + "." + crypto.createHmac("sha256", secret).update(unsigned).digest("base64url");
}

function manifestOf(buf, what) {
  const files = readZip(buf);
  if (!files["manifest.json"]) fail(`${what} has no manifest.json`);
  let m;
  try { m = JSON.parse(files["manifest.json"]().toString("utf8").replace(/^﻿/, "")); } catch (e) { fail(`${what}: manifest.json is not valid JSON`); }
  const gecko = ((m.browser_specific_settings || m.applications || {}).gecko) || {};
  return { id: gecko.id, version: m.version, signed: !!(files["META-INF/cose.sig"] || files["META-INF/mozilla.rsa"]) };
}

// Validation messages from AMO, one per line, errors first.
function describeValidation(v) {
  const msgs = ((v && v.messages) || []).slice().sort((a, b) => (a.type === "error" ? 0 : 1) - (b.type === "error" ? 0 : 1));
  return msgs.map((m) => `  ${m.type || "message"}: ${String(m.message || "").replace(/<[^>]+>/g, "")}${m.file ? ` (${m.file})` : ""}`).join("\n") || "  (no messages)";
}

async function sign(zipPath, outPath, opts = {}) {
  const {
    issuer = process.env.AMO_JWT_ISSUER,
    secret = process.env.AMO_JWT_SECRET,
    base = process.env.AMO_BASE_URL || "https://addons.mozilla.org/api/v5/",
    pollMs = 5000,
    timeoutMs = 30 * 60 * 1000,
    log = (s) => console.log(s),
  } = opts;
  if (!issuer || !secret) fail("AMO_JWT_ISSUER and AMO_JWT_SECRET are not set. Create them at https://addons.mozilla.org/developers/addon/api/key/");
  const zip = fs.readFileSync(zipPath);
  const { id, version } = manifestOf(zip, zipPath);
  if (!id || !version) fail(`${zipPath}: manifest.json needs a version and browser_specific_settings.gecko.id`);

  const call = async (method, url, body) => {
    const headers = { Authorization: "JWT " + jwt(issuer, secret), Accept: "application/json" };
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    const res = await fetch(new URL(url, base), { method, headers, body });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { detail: text.slice(0, 300) }; }
    return { status: res.status, data };
  };
  const ok = (r, what) => {
    if (r.status >= 200 && r.status < 300) return r.data;
    if (r.status === 401 || r.status === 403) fail(`${what}: addons.mozilla.org refused the API key (HTTP ${r.status}): ${JSON.stringify(r.data)}`);
    return fail(`${what} failed (HTTP ${r.status}): ${JSON.stringify(r.data)}`);
  };
  // Asks again every pollMs until done() returns something. Server errors (5xx) count as "not yet".
  const poll = async (url, done, what) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const r = await call("GET", url);
      if (r.status < 500) {
        const result = done(ok(r, what));
        if (result) return result;
      }
      if (Date.now() + pollMs > end) fail(`${what}: still not done after ${Math.round(timeoutMs / 60000)} minutes`);
      await sleep(pollMs);
    }
  };

  const addon = `addons/addon/${encodeURIComponent(id)}/`;
  let found = await call("GET", `${addon}versions/v${encodeURIComponent(version)}/`);
  let v;
  if (found.status === 404) {
    log(`Uploading ${id} ${version} to addons.mozilla.org (unlisted)…`);
    const form = new FormData();
    form.set("channel", "unlisted");
    form.set("upload", new Blob([zip]), path.basename(zipPath));
    const upload = ok(await call("POST", "addons/upload/", form), "Upload");
    const checked = await poll(`addons/upload/${upload.uuid}/`, (d) => (d.processed ? d : null), "Validation");
    if (!checked.valid) fail("addons.mozilla.org's validation failed:\n" + describeValidation(checked.validation));
    v = ok(await call("POST", `${addon}versions/`, { upload: upload.uuid }), "Creating the version");
    log(`Version ${version} created. Waiting for Mozilla to sign it…`);
  } else {
    v = ok(found, "Looking up the version");
    log(`${version} is already on addons.mozilla.org. Using its signed file.`);
  }
  if (v.channel && v.channel !== "unlisted") fail(`${version} is a listed version on addons.mozilla.org. Self-hosted updates need an unlisted ("On your own") version.`);

  const file = await poll(`${addon}versions/${v.id}/`, (d) => {
    const f = d.file || {};
    if (f.status === "disabled") fail(`Mozilla did not sign ${version}: the file is disabled or rejected. See ${d.edit_url || "the version page on addons.mozilla.org"}`);
    return f.status === "public" && f.url ? f : null;
  }, "Signing");

  const res = await fetch(file.url, new URL(file.url).origin === new URL(base).origin ? { headers: { Authorization: "JWT " + jwt(issuer, secret) } } : {});
  if (!res.ok) fail(`Downloading the signed file failed (HTTP ${res.status})`);
  const xpi = Buffer.from(await res.arrayBuffer());
  const got = manifestOf(xpi, "the signed file");
  if (!got.signed) fail("the file addons.mozilla.org returned is not signed");
  if (got.id !== id || got.version !== version) fail(`the signed file is ${got.id} ${got.version}, expected ${id} ${version}`);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, xpi);
  log(`Signed file saved: ${outPath}`);
  return { id, version, file: outPath, uploaded: found.status === 404 };
}

if (require.main === module) {
  const [zipPath, outPath] = process.argv.slice(2);
  if (!zipPath || !outPath) {
    console.error("Usage: node scripts/amo-sign.js <unsigned.zip> <signed-output.xpi>   (needs AMO_JWT_ISSUER and AMO_JWT_SECRET)");
    process.exit(2);
  }
  sign(zipPath, outPath).catch((e) => {
    if (!(e instanceof SignError)) throw e;
    console.error("Not signed: " + e.message);
    process.exit(1);
  });
}

module.exports = { sign, jwt, describeValidation, SignError };
