// Tests for scripts/amo-sign.js against a fake addons.mozilla.org API: node test/amo-sign.test.js
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { sign, jwt, describeValidation, SignError } = require("../scripts/amo-sign.js");
const { zip } = require("./zip.js");

const ID = "linkedin-inbox-manager@local";
const ISS = "user:12345:67";
const SECRET = "test-secret-not-real";
const manifest = (version, id = ID) => JSON.stringify({ manifest_version: 2, version, browser_specific_settings: { gecko: { id } } });
const unsignedZip = (version) => zip({ "manifest.json": manifest(version), "background.js": "// " + version });
const signedXpi = (version, id) => zip({ "manifest.json": manifest(version, id), "background.js": "// " + version, "META-INF/cose.sig": "sig" });

const verifyJwt = (header) => {
  const m = /^JWT ([^.]+)\.([^.]+)\.([^.]+)$/.exec(header || "");
  if (!m) return false;
  const good = crypto.createHmac("sha256", SECRET).update(m[1] + "." + m[2]).digest("base64url") === m[3];
  const p = JSON.parse(Buffer.from(m[2], "base64url"));
  return good && p.iss === ISS && p.exp - p.iat === 300 && typeof p.jti === "string" && JSON.parse(Buffer.from(m[1], "base64url")).alg === "HS256";
};

// A fake AMO. `script` decides the answers; every request is recorded.
async function fakeAmo(script) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const call = { method: req.method, path: req.url, authed: verifyJwt(req.headers.authorization), body, type: req.headers["content-type"] || "" };
      calls.push(call);
      const [status, data] = script(call, calls) || [404, { detail: "Not found." }];
      if (Buffer.isBuffer(data)) { res.writeHead(status, { "Content-Type": "application/x-xpinstall" }); return res.end(data); }
      res.writeHead(status, { "Content-Type": typeof data === "string" ? "text/html" : "application/json" });
      res.end(typeof data === "string" ? data : JSON.stringify(data));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { calls, origin, base: origin + "/api/v5/", close: () => new Promise((r) => server.close(r)) };
}

const VPATH = "/api/v5/addons/addon/" + encodeURIComponent(ID) + "/versions/";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lim-amo-"));

async function run(script, { version = "0.7.0", zipBuf, opts = {} } = {}) {
  const amo = await fakeAmo((call, calls) => script(call, calls, amo));
  const dir = tmp();
  const zipPath = path.join(dir, `inbox_manager_for_linkedin-${version}.zip`);
  fs.writeFileSync(zipPath, zipBuf || unsignedZip(version));
  const out = path.join(dir, "out", "signed.xpi");
  const logs = [];
  try {
    const result = await sign(zipPath, out, Object.assign({ issuer: ISS, secret: SECRET, base: amo.base, pollMs: 5, timeoutMs: 2000, log: (s) => logs.push(s) }, opts));
    return { result, out, calls: amo.calls, logs, zipPath, file: fs.readFileSync(out) };
  } catch (e) {
    return { error: e, calls: amo.calls, logs, out };
  } finally {
    await amo.close();
  }
}

const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t("jwt: HS256 token AMO accepts, five minutes long, new jti each time", () => {
  const a = jwt(ISS, SECRET, 1_700_000_000_000), b = jwt(ISS, SECRET, 1_700_000_000_000);
  assert.ok(verifyJwt("JWT " + a));
  assert.deepStrictEqual(JSON.parse(Buffer.from(a.split(".")[1], "base64url")).iat, 1_700_000_000);
  assert.notStrictEqual(a, b);
  assert.ok(!verifyJwt("JWT " + jwt(ISS, "other secret")));
});
t("a new version: upload, wait for validation, create, wait for signing, download", async () => {
  const signed = signedXpi("0.7.0");
  let uploadPolls = 0, versionPolls = 0;
  const r = await run((c, calls, amo) => {
    if (c.method === "GET" && c.path === VPATH + "v0.7.0/") return [404, { detail: "Not found." }];
    if (c.method === "POST" && c.path === "/api/v5/addons/upload/") return [201, { uuid: "u-1", processed: false }];
    if (c.method === "GET" && c.path === "/api/v5/addons/upload/u-1/") return ++uploadPolls < 3 ? [200, { processed: false }] : [200, { processed: true, valid: true }];
    if (c.method === "POST" && c.path === VPATH) return [201, { id: 42, channel: "unlisted", file: { status: "unreviewed" } }];
    if (c.method === "GET" && c.path === VPATH + "42/") {
      versionPolls++;
      if (versionPolls === 1) return [503, "<html>busy</html>"];
      return versionPolls < 4 ? [200, { id: 42, file: { status: "unreviewed" } }] : [200, { id: 42, file: { status: "public", url: amo.origin + "/firefox/downloads/file/9/x-0.7.0.xpi" } }];
    }
    if (c.method === "GET" && c.path === "/firefox/downloads/file/9/x-0.7.0.xpi") return c.authed ? [200, signed] : [401, { detail: "auth" }];
  });
  assert.ifError(r.error);
  assert.ok(r.file.equals(signed));
  assert.deepStrictEqual(r.result, { id: ID, version: "0.7.0", file: r.out, uploaded: true });
  assert.ok(r.calls.every((c) => c.authed), "every request carries a valid token");
  const up = r.calls.find((c) => c.path === "/api/v5/addons/upload/");
  assert.match(up.type, /^multipart\/form-data/);
  assert.ok(/name="channel"\r\n\r\nunlisted\r\n/.test(up.body.toString("latin1")), "channel=unlisted");
  assert.ok(up.body.includes(fs.readFileSync(r.zipPath)), "the zip is uploaded as is");
  assert.match(up.body.toString("latin1"), /name="upload"; filename="inbox_manager_for_linkedin-0\.7\.0\.zip"/);
  const create = r.calls.find((c) => c.method === "POST" && c.path === VPATH);
  assert.deepStrictEqual(JSON.parse(create.body), { upload: "u-1" });
  assert.match(create.type, /application\/json/);
  assert.strictEqual(uploadPolls, 3);
  assert.strictEqual(versionPolls, 4, "a server error while waiting is retried");
});
t("a version already on AMO: no upload, its signed file is downloaded", async () => {
  const signed = signedXpi("0.7.0");
  const r = await run((c, calls, amo) => {
    if (c.method === "GET" && c.path === VPATH + "v0.7.0/") return [200, { id: 7, channel: "unlisted", file: { status: "unreviewed" } }];
    if (c.method === "GET" && c.path === VPATH + "7/") return [200, { id: 7, file: { status: "public", url: amo.origin + "/f/7.xpi" } }];
    if (c.path === "/f/7.xpi") return [200, signed];
  });
  assert.ifError(r.error);
  assert.ok(r.file.equals(signed));
  assert.strictEqual(r.result.uploaded, false);
  assert.ok(!r.calls.some((c) => c.method === "POST"), "nothing uploaded");
  assert.match(r.logs.join("\n"), /already on addons\.mozilla\.org/);
});
t("files on another host are downloaded without the API token", async () => {
  const signed = signedXpi("0.7.0");
  const cdn = await fakeAmo((c) => (c.path === "/f.xpi" ? (c.authed ? [400, { detail: "unexpected token" }] : [200, signed]) : null));
  try {
    const r = await run((c) => (c.path === VPATH + "v0.7.0/" ? [200, { id: 7, channel: "unlisted", file: { status: "public", url: cdn.origin + "/f.xpi" } }] : c.path === VPATH + "7/" ? [200, { id: 7, file: { status: "public", url: cdn.origin + "/f.xpi" } }] : null));
    assert.ifError(r.error);
    assert.ok(r.file.equals(signed));
  } finally { await cdn.close(); }
});
t("refusals: validation errors, rejected files, listed versions, bad keys", async () => {
  const errorOf = async (script, opts) => { const r = await run(script, opts); assert.ok(r.error instanceof SignError, r.error && r.error.stack); assert.ok(!fs.existsSync(r.out), "nothing saved"); return r.error.message; };
  const toUpload = (extra) => (c, calls, amo) => {
    if (c.path === VPATH + "v0.7.0/") return [404, {}];
    if (c.path === "/api/v5/addons/upload/") return [201, { uuid: "u" }];
    return extra(c, amo);
  };
  assert.match(await errorOf(toUpload((c) => c.path === "/api/v5/addons/upload/u/" && [200, { processed: true, valid: false, validation: { messages: [
    { type: "warning", message: "A <b>warning</b>" }, { type: "error", message: "Duplicate version", file: "manifest.json" }] } }])),
  /validation failed:\n  error: Duplicate version \(manifest\.json\)\n  warning: A warning/);
  assert.match(await errorOf(toUpload((c) => {
    if (c.path === "/api/v5/addons/upload/u/") return [200, { processed: true, valid: true }];
    if (c.method === "POST") return [400, { version: ["Version 0.7.0 already exists."] }];
  })), /Creating the version failed \(HTTP 400\).*already exists/);
  assert.match(await errorOf((c) => c.path === VPATH + "v0.7.0/" ? [200, { id: 7, channel: "unlisted", edit_url: "https://amo/edit/7" }] : [200, { id: 7, file: { status: "disabled" } }]), /did not sign 0\.7\.0.*the version page/);
  assert.match(await errorOf((c) => [200, { id: 7, channel: "listed", file: { status: "public", url: "x" } }]), /listed version/);
  assert.match(await errorOf(() => [401, { detail: "Incorrect authentication credentials." }]), /refused the API key \(HTTP 401\)/);
  assert.match(await errorOf(() => [403, "<html>Forbidden</html>"]), /refused the API key \(HTTP 403\).*Forbidden/);
  assert.match(await errorOf(toUpload((c) => c.path === "/api/v5/addons/upload/u/" && [200, { processed: false }]), { opts: { timeoutMs: 50 } }), /Validation: still not done/);
  assert.match(await errorOf(() => null, { opts: { issuer: "" } }), /AMO_JWT_ISSUER and AMO_JWT_SECRET are not set/);
  assert.match(await errorOf(() => null, { zipBuf: zip({ "a.txt": "x" }) }), /has no manifest\.json/);
  assert.match(await errorOf(() => null, { zipBuf: zip({ "manifest.json": "{" }) }), /not valid JSON/);
  assert.match(await errorOf(() => null, { zipBuf: zip({ "manifest.json": JSON.stringify({ version: "1" }) }) }), /needs a version and browser_specific_settings/);
  const giving = (file) => (c, calls, amo) => c.path.startsWith("/f") ? [200, file] : [200, { id: 7, channel: "unlisted", file: { status: "public", url: amo.origin + "/f.xpi" } }];
  assert.match(await errorOf(giving(unsignedZip("0.7.0"))), /not signed/);
  assert.match(await errorOf(giving(signedXpi("0.6.9"))), /is linkedin-inbox-manager@local 0\.6\.9, expected .* 0\.7\.0/);
  assert.match(await errorOf(giving(signedXpi("0.7.0", "other@x"))), /is other@x 0\.7\.0/);
  assert.match(await errorOf((c, calls, amo) => c.path.startsWith("/f") ? [500, "oops"] : [200, { id: 7, channel: "unlisted", file: { status: "public", url: amo.origin + "/f.xpi" } }]), /Downloading the signed file failed \(HTTP 500\)/);
});
t("describeValidation: empty results", () => {
  assert.strictEqual(describeValidation(undefined), "  (no messages)");
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n" + e.stack); }
  }
  console.log(`${tests.length - failed}/${tests.length} amo-sign tests passed`);
  process.exit(failed ? 1 : 0);
})();
