// Adds a signed .xpi to the self-hosted update feed in docs/ (served by GitHub Pages).
//   npm run publish-update -- path/to/signed.xpi
// Copies the file to docs/ and lists it in docs/updates.json with its SHA-256 hash.
// Firefox reads that file once a day and installs newer versions on its own.
// Then commit docs/ and push to main. The Release workflow (.github/workflows/release.yml) does all of this
// by itself when a new version reaches main; run it by hand only for a file signed outside the workflow.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const FILE_PREFIX = "inbox_manager_for_linkedin-";

class PublishError extends Error {}
const fail = (msg) => { throw new PublishError(msg); };

// The entries of a zip file (an .xpi is one), as { name: () => Buffer }. No Zip64: add-ons are small.
function readZip(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) fail("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) fail("damaged zip file");
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    entries[name] = () => {
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) fail("damaged zip file");
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      return fail(`${name}: unsupported compression method ${method}`);
    };
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return entries;
}

const parseJson = (buf, what) => {
  try { return JSON.parse(buf.toString("utf8").replace(/^﻿/, "")); } catch (e) { return fail(`${what} is not valid JSON: ${e.message}`); }
};

// Compares dotted version strings such as 0.6.1 and 0.10.0, part by part as numbers.
function compareVersions(a, b) {
  const pa = String(a).split("."), pb = String(b).split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = parseInt(pa[i] || "0", 10), y = parseInt(pb[i] || "0", 10);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const gecko = (manifest) => (manifest.browser_specific_settings || manifest.applications || {}).gecko || {};

// Checks the .xpi against src/manifest.json, copies it into docsDir and lists it in docsDir/updates.json.
// Returns { version, file, entry, unchanged }.
function publish(xpiPath, { root = ROOT, docsDir = path.join(root, "docs") } = {}) {
  const xpi = fs.readFileSync(xpiPath);
  const files = readZip(xpi);
  if (!files["manifest.json"]) fail("no manifest.json in the file: is it an extension package?");
  if (!files["META-INF/cose.sig"] && !files["META-INF/mozilla.rsa"]) {
    fail("the file is not signed. Use the signed .xpi from addons.mozilla.org, not the zip that npm run build makes.");
  }
  const manifest = parseJson(files["manifest.json"](), "manifest.json in the .xpi");
  const source = parseJson(fs.readFileSync(path.join(root, "src", "manifest.json")), "src/manifest.json");
  const id = gecko(source).id;
  const updateUrl = gecko(source).update_url;
  if (!id || !updateUrl) fail("src/manifest.json needs browser_specific_settings.gecko.id and update_url");
  if (gecko(manifest).id !== id) fail(`the file is add-on ${gecko(manifest).id || "(no ID)"}, not ${id}`);
  // Firefox keeps using the update_url of the version it has installed. A version without it would end auto-updates.
  if (gecko(manifest).update_url !== updateUrl) {
    fail(`the file's update_url is ${gecko(manifest).update_url || "missing"}, expected ${updateUrl}. Copies that install it would stop updating.`);
  }
  const version = manifest.version;
  if (!/^\d+(\.\d+){0,3}$/.test(version || "")) fail(`unexpected version ${version}`);

  const feedPath = path.join(docsDir, "updates.json");
  const feed = fs.existsSync(feedPath) ? parseJson(fs.readFileSync(feedPath), "docs/updates.json") : { addons: {} };
  feed.addons = feed.addons || {};
  const addon = feed.addons[id] = feed.addons[id] || {};
  const updates = addon.updates = addon.updates || [];

  const file = FILE_PREFIX + version + ".xpi";
  const hash = "sha256:" + crypto.createHash("sha256").update(xpi).digest("hex");
  const same = updates.find((u) => compareVersions(u.version, version) === 0);
  if (same) {
    if (same.update_hash === hash && fs.existsSync(path.join(docsDir, file))) return { version, file, entry: same, unchanged: true };
    fail(`version ${version} is already published with a different file. Raise the version for a new release.`);
  }
  const newest = updates.reduce((m, u) => (!m || compareVersions(u.version, m) > 0 ? u.version : m), null);
  if (newest && compareVersions(version, newest) < 0) fail(`version ${version} is older than ${newest}, the newest one published`);

  const entry = {
    version,
    update_link: new URL(file, updateUrl).href,
    update_hash: hash,
  };
  if (gecko(manifest).strict_min_version) entry.applications = { gecko: { strict_min_version: gecko(manifest).strict_min_version } };
  updates.push(entry);
  updates.sort((a, b) => compareVersions(a.version, b.version));

  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, file), xpi);
  fs.writeFileSync(feedPath, JSON.stringify(feed, null, 2) + "\n");
  return { version, file, entry, unchanged: false };
}

// The version in src/manifest.json, and whether docs/updates.json already lists it.
function status({ root = ROOT, docsDir = path.join(root, "docs") } = {}) {
  const source = parseJson(fs.readFileSync(path.join(root, "src", "manifest.json")), "src/manifest.json");
  const feedPath = path.join(docsDir, "updates.json");
  const feed = fs.existsSync(feedPath) ? parseJson(fs.readFileSync(feedPath), "docs/updates.json") : {};
  const addon = ((feed.addons || {})[gecko(source).id]) || {};
  const published = (addon.updates || []).some((u) => compareVersions(u.version, source.version) === 0);
  return { version: source.version, published };
}

if (require.main === module) {
  const arg = process.argv[2];
  if (arg === "--check") {
    // For the release workflow: prints version=… and published=true|false, also to $GITHUB_OUTPUT.
    const s = status();
    const out = `version=${s.version}\npublished=${s.published}\n`;
    process.stdout.write(out);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, out);
    process.exit(0);
  }
  if (!arg || arg.startsWith("-")) {
    console.error("Usage: npm run publish-update -- path/to/signed.xpi");
    process.exit(2);
  }
  try {
    const r = publish(path.resolve(arg));
    if (r.unchanged) {
      console.log(`${r.version} is already in docs/updates.json with this file. Nothing to do.`);
    } else {
      console.log(`Added ${r.version}: docs/${r.file}`);
      console.log(`  ${r.entry.update_link}`);
      console.log(`Next: git add docs && git commit -m "Publish ${r.version} update" && git push origin main`);
    }
  } catch (e) {
    if (!(e instanceof PublishError)) throw e;
    console.error("Not published: " + e.message);
    process.exit(1);
  }
}

module.exports = { readZip, compareVersions, publish, status, PublishError };
