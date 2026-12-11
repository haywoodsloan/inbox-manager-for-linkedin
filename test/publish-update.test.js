// Tests for scripts/publish-update.js, the self-hosted update feed: node test/publish-update.test.js
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { readZip, compareVersions, publish, PublishError } = require("../scripts/publish-update.js");

const ID = "linkedin-inbox-manager@local";
const FEED = "https://example.github.io/lim/updates.json";

// A minimal zip writer: { name: string | Buffer }, deflated unless store is true.
function zip(files, { store = false } = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = store ? raw : zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const manifest = (version, gecko = {}) => JSON.stringify({
  manifest_version: 2, name: "Inbox Manager for LinkedIn", version,
  browser_specific_settings: { gecko: Object.assign({ id: ID, update_url: FEED, strict_min_version: "142.0" }, gecko) },
});
const signed = (version, gecko, extra = {}) => zip(Object.assign({
  "manifest.json": manifest(version, gecko),
  "background.js": "// " + version,
  "META-INF/cose.sig": "sig",
  "META-INF/mozilla.rsa": "rsa",
}, extra));

// A throwaway repo root with src/manifest.json; returns helpers to write .xpi files and read the feed.
function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lim-publish-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "manifest.json"), manifest("9.9.9"));
  const xpi = (name, buf) => { const p = path.join(root, name); fs.writeFileSync(p, buf); return p; };
  const feed = () => JSON.parse(fs.readFileSync(path.join(root, "docs", "updates.json"), "utf8"));
  const run = (p) => publish(p, { root });
  const error = (p) => { try { run(p); } catch (e) { assert.ok(e instanceof PublishError, e.stack); return e.message; } return assert.fail("published"); };
  return { root, xpi, feed, run, error, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t("readZip: stored and deflated entries, and a zip comment", () => {
  for (const store of [false, true]) {
    const z = readZip(zip({ "a.txt": "hello", "dir/b.json": "{\"x\":1}" }, { store }));
    assert.deepStrictEqual(Object.keys(z), ["a.txt", "dir/b.json"]);
    assert.strictEqual(z["a.txt"]().toString(), "hello");
    assert.strictEqual(z["dir/b.json"]().toString(), "{\"x\":1}");
  }
  const withComment = Buffer.concat([zip({ "a.txt": "hi" }), Buffer.from("comment")]);
  withComment.writeUInt16LE(7, withComment.length - 7 - 2);
  assert.strictEqual(readZip(withComment)["a.txt"]().toString(), "hi");
});
t("readZip: refuses files that are not zips or are cut short", () => {
  assert.throws(() => readZip(Buffer.from("not a zip at all, just text")), /not a zip/);
  const z = zip({ "a.txt": "hello" });
  const bad = Buffer.from(z);
  bad.writeUInt32LE(0, bad.length - 22 - 46 - 5);
  assert.throws(() => readZip(bad), /damaged/);
  const badLocal = Buffer.from(z);
  badLocal.writeUInt32LE(0, 0);
  assert.throws(() => readZip(badLocal)["a.txt"](), /damaged/);
  const odd = Buffer.from(z);
  odd.writeUInt16LE(12, odd.length - 22 - 46 - 5 + 10);
  assert.throws(() => readZip(odd)["a.txt"](), /compression method 12/);
});
t("compareVersions: numeric parts, missing parts count as 0", () => {
  assert.strictEqual(compareVersions("0.6.1", "0.6.0"), 1);
  assert.strictEqual(compareVersions("0.10.0", "0.9.9"), 1);
  assert.strictEqual(compareVersions("1.0", "1.0.0"), 0);
  assert.strictEqual(compareVersions("1.2", "1.2.1"), -1);
});
t("publish: copies the file, lists it with its hash, URL and minimum Firefox", () => {
  const s = sandbox();
  try {
    const buf = signed("0.6.1");
    const r = s.run(s.xpi("signed.xpi", buf));
    assert.strictEqual(r.unchanged, false);
    assert.strictEqual(r.file, "inbox_manager_for_linkedin-0.6.1.xpi");
    assert.ok(fs.readFileSync(path.join(s.root, "docs", r.file)).equals(buf));
    assert.deepStrictEqual(s.feed(), { addons: { [ID]: { updates: [{
      version: "0.6.1",
      update_link: "https://example.github.io/lim/inbox_manager_for_linkedin-0.6.1.xpi",
      update_hash: "sha256:" + crypto.createHash("sha256").update(buf).digest("hex"),
      applications: { gecko: { strict_min_version: "142.0" } },
    }] } } });
    assert.ok(fs.readFileSync(path.join(s.root, "docs", "updates.json"), "utf8").endsWith("}\n"));
  } finally { s.cleanup(); }
});
t("publish: later versions are added in order and earlier ones kept", () => {
  const s = sandbox();
  try {
    s.run(s.xpi("a.xpi", signed("0.6.1")));
    s.run(s.xpi("b.xpi", signed("0.10.0", { strict_min_version: undefined })));
    const updates = s.feed().addons[ID].updates;
    assert.deepStrictEqual(updates.map((u) => u.version), ["0.6.1", "0.10.0"]);
    assert.strictEqual(updates[1].applications, undefined, "no minimum Firefox when the manifest gives none");
    assert.ok(fs.existsSync(path.join(s.root, "docs", "inbox_manager_for_linkedin-0.6.1.xpi")));
  } finally { s.cleanup(); }
});
t("publish: running it again with the same file changes nothing", () => {
  const s = sandbox();
  try {
    const p = s.xpi("a.xpi", signed("0.6.1"));
    s.run(p);
    const before = fs.readFileSync(path.join(s.root, "docs", "updates.json"), "utf8");
    assert.strictEqual(s.run(p).unchanged, true);
    assert.strictEqual(fs.readFileSync(path.join(s.root, "docs", "updates.json"), "utf8"), before);
  } finally { s.cleanup(); }
});
t("publish: keeps other add-ons and fields already in the feed", () => {
  const s = sandbox();
  try {
    fs.mkdirSync(path.join(s.root, "docs"));
    fs.writeFileSync(path.join(s.root, "docs", "updates.json"), "﻿" + JSON.stringify({ addons: { "other@x": { updates: [{ version: "1" }] }, [ID]: { note: "kept" } } }));
    s.run(s.xpi("a.xpi", signed("0.6.1")));
    const feed = s.feed();
    assert.deepStrictEqual(feed.addons["other@x"], { updates: [{ version: "1" }] });
    assert.strictEqual(feed.addons[ID].note, "kept");
    assert.strictEqual(feed.addons[ID].updates.length, 1);
  } finally { s.cleanup(); }
});
t("publish: refuses files that would break updates, and leaves docs/ alone", () => {
  const s = sandbox();
  try {
    assert.match(s.error(s.xpi("unsigned.xpi", zip({ "manifest.json": manifest("0.6.1") }))), /not signed/);
    assert.match(s.error(s.xpi("nomanifest.xpi", zip({ "META-INF/cose.sig": "x" }))), /no manifest\.json/);
    assert.match(s.error(s.xpi("badjson.xpi", zip({ "manifest.json": "{", "META-INF/cose.sig": "x" }))), /not valid JSON/);
    assert.match(s.error(s.xpi("other.xpi", signed("0.6.1", { id: "someone@else" }))), /someone@else, not/);
    assert.match(s.error(s.xpi("noid.xpi", signed("0.6.1", { id: undefined }))), /\(no ID\)/);
    assert.match(s.error(s.xpi("nourl.xpi", signed("0.6.1", { update_url: undefined }))), /update_url is missing/);
    assert.match(s.error(s.xpi("moved.xpi", signed("0.6.1", { update_url: "https://elsewhere.example/u.json" }))), /stop updating/);
    assert.match(s.error(s.xpi("ver.xpi", signed("0.6.1-beta"))), /unexpected version/);
    assert.ok(!fs.existsSync(path.join(s.root, "docs")), "nothing written");

    s.run(s.xpi("ok.xpi", signed("0.7.0")));
    assert.match(s.error(s.xpi("older.xpi", signed("0.6.5"))), /older than 0\.7\.0/);
    assert.match(s.error(s.xpi("resigned.xpi", signed("0.7.0", {}, { "META-INF/cose.sig": "other" }))), /already published with a different file/);
    assert.deepStrictEqual(s.feed().addons[ID].updates.map((u) => u.version), ["0.7.0"]);

    fs.writeFileSync(path.join(s.root, "src", "manifest.json"), JSON.stringify({ version: "1" }));
    assert.match(s.error(s.xpi("x.xpi", signed("0.8.0"))), /needs browser_specific_settings\.gecko\.id and update_url/);
  } finally { s.cleanup(); }
});
t("the repository: src/manifest.json points at the feed in docs/, which lists this add-on", () => {
  const root = path.join(__dirname, "..");
  const src = JSON.parse(fs.readFileSync(path.join(root, "src", "manifest.json"), "utf8"));
  const g = src.browser_specific_settings.gecko;
  assert.match(g.update_url, /^https:\/\/[^/]+\.github\.io\/inbox-manager-for-linkedin\/updates\.json$/);
  const feed = JSON.parse(fs.readFileSync(path.join(root, "docs", "updates.json"), "utf8"));
  const updates = feed.addons[g.id].updates;
  assert.ok(Array.isArray(updates));
  for (const u of updates) {
    assert.ok(u.update_link.startsWith(new URL(".", g.update_url).href), u.update_link);
    assert.ok(fs.existsSync(path.join(root, "docs", path.basename(u.update_link))), u.update_link);
    assert.match(u.update_hash, /^sha256:[0-9a-f]{64}$/);
  }
  assert.ok(fs.existsSync(path.join(root, "docs", ".nojekyll")));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n" + e.stack); }
  }
  console.log(`${tests.length - failed}/${tests.length} publish-update tests passed`);
  process.exit(failed ? 1 : 0);
})();
