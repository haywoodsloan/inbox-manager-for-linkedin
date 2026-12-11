// Unit tests for the extension's logic (no browser needed): node unit.js
const assert = require("assert");
const vm = require("vm");
const fs = require("fs");
const BASE = require("path").join(__dirname, "..", "src") + "/";
global.window = {};
for (const f of ["query", "linkedin", "send", "store"]) require(BASE + "app/lib/" + f + ".js");
const { query: Q, linkedin: L, send: SEND, store: STORE } = window.LIM;

const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const ME = "urn:li:fsd_profile:ME000";
const CONV = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-abc==)";
// Objects made inside the bridge's sandbox have their own Object prototype: compare by content.
const same = (a, b, msg) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg);
const codeOf = async (p) => { try { await p; return "ok"; } catch (e) { return e.code || "threw:" + e.message; } };

// ---------------------------------------------------------------- filter language
t("query: names inherited from Object are not filters or values", () => {
  assert.deepStrictEqual([Q.parse("__proto__:x").errors.length, Q.parse("__proto__:x").clauses[0].kind], [0, "text"], "not a filter name, so a plain search word");
  for (const q of ["constructor:x", "toString:x", "hasOwnProperty:1", "valueOf:"]) {
    const p = Q.parse(q);
    assert.strictEqual(p.errors.length, 1, q);
    assert.strictEqual(p.clauses.length, 0, q);
    assert.ok(Q.describe(q, 2, {}), q);
  }
  for (const q of ["is:toString", "has:constructor", "from:valueOf", "degree:hasOwnProperty", "folder:__proto__", "is:constructor"]) {
    const p = Q.parse(q);
    assert.strictEqual(p.errors.length, 1, q);
    assert.strictEqual(p.clauses.length, 0, q);
    assert.strictEqual(Q.describe(q, q.length, {}).level, "error", q);
  }
});
t("query: a lone dash, odd dates and broken quotes", () => {
  assert.strictEqual(Q.parse("-").clauses.length, 0);
  assert.strictEqual(Q.parse("hello - world").clauses.length, 2);
  assert.strictEqual(Q.parseDate("99999999999d", Date.now()), null);
  assert.strictEqual(Q.parseDate("0001-01-01", Date.now()), null);
  assert.strictEqual(Q.parseDate("2026-02-30", Date.now()), null);
  assert.ok(Q.parseDate("2024-02-29", Date.now()));
  assert.strictEqual(Q.parse("since:99999999999d").errors.length, 1);
  assert.strictEqual(Q.parse('tag:"unfinished').errors.length, 1);
  assert.strictEqual(Q.parse('"unfinished').errors.length, 1);
  assert.strictEqual(Q.parse('tag:""').errors.length, 1);
});
t("query: random input never throws and stays fast", () => {
  const alphabet = ['f', 'r', 'o', 'm', ':', '"', '-', ' ', 'é', '😀', 'tag', 'is:', 'since:', '7d', '\t', '(', ')', '\\', "'", '́', '​', 'constructor'];
  let seed = 42;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const view = () => ({ blob: "x", names: "x", status: "you", tags: [], hasNote: false, hasThread: false, degree: 1 });
  for (let i = 0; i < 4000; i++) {
    let q = "";
    const n = Math.floor(rnd() * 12);
    for (let k = 0; k < n; k++) q += alphabet[Math.floor(rnd() * alphabet.length)];
    const caret = Math.floor(rnd() * (q.length + 1));
    const ctx = { tags: ["weekly", "design review"], now: Date.now() };
    const p = Q.parse(q, ctx);
    Q.suggest(q, caret, ctx);
    Q.describe(q, caret, ctx);
    Q.highlightTerms(p);
    Q.compile(p, view)({ urn: "a", folder: "focused", unread: 0, read: true, group: false, lastActivityAt: 1, inmail: false });
    // every character of the input is covered by exactly one token
    assert.strictEqual(p.tokens.map((x) => x.raw).join(""), q, JSON.stringify(q));
  }
  const long = ("from:them tag:weekly \"budget review\" hello ").repeat(400);
  const t0 = Date.now();
  Q.parse(long, {});
  assert.ok(Date.now() - t0 < 300, "long query parsed in " + (Date.now() - t0) + "ms");
});

// ---------------------------------------------------------------- reading LinkedIn's data
t("normalize: missing and malformed fields do not throw", () => {
  assert.strictEqual(L.normConversation(null, ME), null);
  assert.strictEqual(L.normConversation({}, ME), null);
  assert.strictEqual(L.normConversation({ entityUrn: 5 }, ME), null);
  const c = L.normConversation({ entityUrn: CONV, categories: "INBOX", conversationParticipants: null, messages: { elements: "x" }, title: 7, disabledFeatures: [null, {}] }, ME);
  assert.deepStrictEqual([c.urn, c.title, c.participants.length, c.last, c.folder, c.unread, c.read, c.lastActivityAt], [CONV, "", 0, null, "focused", 0, true, 0]);
  const odd = L.normConversation({ entityUrn: CONV, conversationParticipants: [null, {}, { hostIdentityUrn: "u1", participantType: {} }, { hostIdentityUrn: "u2", participantType: { organization: { name: { text: "Contoso" }, pageUrl: "https://www.linkedin.com/company/contoso/" } } }, { hostIdentityUrn: ME, participantType: { member: {} } }] }, ME);
  assert.deepStrictEqual(odd.participants.map((p) => p.name), ["LinkedIn member", "LinkedIn member", "LinkedIn member", "Contoso"]);
  assert.strictEqual(odd.participants[3].profileUrl, "https://www.linkedin.com/company/contoso/");
  const m = L.normMessage(undefined, ME);
  assert.deepStrictEqual([m.text, m.at, m.fromMe, m.system], ["", 0, false, false]);
});
t("normalize: only https LinkedIn links and pictures are kept", () => {
  const member = (profileUrl, rootUrl) => ({ hostIdentityUrn: "u", participantType: { member: { firstName: { text: "A" }, lastName: { text: "B" }, profileUrl, profilePicture: rootUrl ? { rootUrl, artifacts: [{ width: 100, fileIdentifyingUrlPathSegment: "100_100/x" }] } : null } } });
  const bad = ["javascript:alert(1)", "http://www.linkedin.com/in/x", "https://www.linkedin.com.evil.com/in/x", "https://evil.com/?u=linkedin.com", "https://user:pw@www.linkedin.com/in/x", "//www.linkedin.com/in/x", "data:text/html,x", " https://evil.com", 42, null, "", "https://linkedin.com@evil.com/"];
  for (const u of bad) assert.strictEqual(L.normParticipant(member(u)).profileUrl, null, String(u));
  assert.strictEqual(L.normParticipant(member("https://www.linkedin.com/in/ana-ruiz")).profileUrl, "https://www.linkedin.com/in/ana-ruiz");
  assert.strictEqual(L.normParticipant(member(null, "https://media.licdn.com/dms/image/")).photo, "https://media.licdn.com/dms/image/100_100/x");
  for (const r of ["https://evil.example/", "http://media.licdn.com/", "javascript:", "https://media.licdn.com.evil.io/"]) assert.strictEqual(L.normParticipant(member(null, r)).photo, null, r);
  const c = L.normConversation({ entityUrn: CONV, conversationUrl: "javascript:alert(1)" }, ME);
  assert.strictEqual(c.url, null);
});
t("normalize: message kinds, folders, reply switch", () => {
  const msg = (o) => L.normMessage(Object.assign({ entityUrn: "m", deliveredAt: 5, body: { text: "hi" }, sender: { hostIdentityUrn: ME } }, o), ME);
  assert.strictEqual(msg({}).fromMe, true);
  assert.strictEqual(msg({ messageBodyRenderFormat: "SYSTEM" }).system, true);
  assert.strictEqual(msg({ messageBodyRenderFormat: "RECALLED", body: { text: "" } }).recalled, true);
  assert.strictEqual(msg({ messageBodyRenderFormat: "EDITED" }).edited, true);
  assert.strictEqual(msg({ body: null, renderContentFallbackText: "fallback" }).text, "fallback");
  assert.strictEqual(msg({ renderContent: [{ file: {} }, { file: {} }] }).attachments, 2);
  const folder = (cats) => L.normConversation({ entityUrn: CONV, categories: cats }, ME).folder;
  assert.deepStrictEqual([folder(["INBOX", "PRIMARY_INBOX"]), folder(["ARCHIVE", "PRIMARY_INBOX"]), folder(["SECONDARY_INBOX"]), folder(["MESSAGE_REQUEST_PENDING", "INBOX"]), folder(["SPAM"]), folder([])], ["focused", "archived", "other", "requests", "spam", "focused"]);
  const seen = ["UPDATE_MESSAGE_REQUEST_STATE", "ADD_PARTICIPANT", "CREATE_NEW_GROUP_CHAT", "RENAMED_CONVERSATION", "CREATE_LINKEDIN_VIRTUAL_MEETING", "REMOVE_PARTICIPANT", "CREATE_GROUP_CHAT_LINK"].map((f) => ({ disabledFeature: f }));
  assert.strictEqual(L.normConversation({ entityUrn: CONV, disabledFeatures: seen }, ME).noReply, undefined);
  assert.strictEqual(L.normConversation({ entityUrn: CONV, disabledFeatures: seen.concat([{ disabledFeature: "REPLY" }]) }, ME).noReply, true);
});

// ---------------------------------------------------------------- requests
function clientWith(handler, options) {
  const calls = [];
  const c = L.createClient(async (req) => { calls.push(req); return handler(req, calls.length); }, options);
  c.setMe(ME);
  return { c, calls };
}
const page = (ids, next) => ({ status: 200, text: JSON.stringify({ data: { messengerConversationsByCategoryQuery: { elements: ids.map((i) => ({ entityUrn: "c" + i, lastActivityAt: 1000 - i })), metadata: { nextCursor: next || null } } } }) });

t("requests: LinkedIn's answers map to the right problem", async () => {
  const run = (res) => codeOf(clientWith(() => res).c.listConversationsPage("focused"));
  assert.strictEqual(await run({ status: 401, text: "" }), "signed-out");
  assert.strictEqual(await run({ status: 200, redirected: true, text: "<html>" }), "signed-out");
  assert.strictEqual(await run({ status: 403, text: "" }), "signed-out");
  assert.strictEqual(await run({ status: 429, text: "" }), "rate-limited");
  assert.strictEqual(await run({ status: 999, text: "" }), "rate-limited");
  assert.strictEqual(await run({ status: 0, error: "NetworkError" }), "network");
  assert.strictEqual(await run({ status: 400, text: "{}" }), "api-changed");
  assert.strictEqual(await run({ status: 404, text: "{}" }), "api-changed");
  assert.strictEqual(await run({ status: 503, text: "" }), "http");
  assert.strictEqual(await run({ status: 200, text: "<!DOCTYPE html><html>", contentType: "text/html" }), "signed-out");
  assert.strictEqual(await run({ status: 200, text: "not json" }), "parse");
  assert.strictEqual(await run({ status: 200, text: '{"data":{}}' }), "api-changed");
  assert.strictEqual(await run({ status: 200, text: '{"errors":[{"message":"x"}]}' }), "api-changed");
  assert.strictEqual(await run(undefined), "no-tab");
  assert.strictEqual(await run({}), "no-tab");
  assert.strictEqual(await codeOf(L.createClient(async () => { throw new Error("tab closed"); }).getMe()), "no-tab");
  assert.strictEqual(await codeOf(L.createClient(async () => page([1])).listConversationsPage("focused")), "no-me");
  assert.strictEqual(await codeOf(clientWith(() => page([1])).c.listConversationsPage("nope")), "bad-folder");
});
t("requests: the conversation query is spelled the way LinkedIn expects", async () => {
  const { c, calls } = clientWith(() => page([1], "cur(1),x=="));
  await c.listConversationsPage("archived", { before: 123 });
  assert.strictEqual(calls[0].path, "/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.cee0648f17e09c88a360194008a806c5&variables=(query:(predicateUnions:List((conversationCategoryPredicate:(category:ARCHIVE)))),count:20,mailboxUrn:urn%3Ali%3Afsd_profile%3AME000,lastUpdatedBefore:123)");
  await c.listConversationsPage("focused", { cursor: "cur(1),x==" });
  assert.ok(calls[1].path.endsWith(",nextCursor:cur%281%29%2Cx%3D%3D)"), calls[1].path);
  await c.getMessages(CONV);
  assert.ok(calls[2].path.endsWith("&variables=(conversationUrn:urn%3Ali%3Amsg_conversation%3A%28urn%3Ali%3Afsd_profile%3AME000%2C2-abc%3D%3D%29)"), calls[2].path);
  assert.strictEqual(calls[2].method, undefined);
});
t("requests: an outdated query is looked up once and retried", async () => {
  const NEW = "messengerConversations." + "a".repeat(32);
  let refreshes = 0;
  const handler = (req) => (req.path.includes(NEW) ? page([1, 2]) : { status: 400, text: "{}" });
  let x = clientWith(handler, { refreshQueryIds: async () => { refreshes++; return { conversationsByCategory: NEW }; } });
  const p = await x.c.listConversationsPage("focused");
  assert.strictEqual(p.conversations.length, 2);
  assert.deepStrictEqual([x.calls.length, refreshes], [2, 1]);
  await x.c.listConversationsPage("focused");
  assert.deepStrictEqual([x.calls.length, refreshes], [3, 1], "the new ID is remembered");
  // lookup finds nothing new: one request, the error is reported
  refreshes = 0;
  x = clientWith(() => ({ status: 400, text: "{}" }), { refreshQueryIds: async () => { refreshes++; return { conversationsByCategory: L.DEFAULT_QUERY_IDS.conversationsByCategory }; } });
  assert.strictEqual(await codeOf(x.c.listConversationsPage("focused")), "api-changed");
  assert.deepStrictEqual([x.calls.length, refreshes], [1, 1]);
  // lookup returns junk or fails: ignored
  for (const bad of [async () => ({ conversationsByCategory: "x; drop" }), async () => null, async () => { throw new Error("no tab"); }]) {
    x = clientWith(() => ({ status: 500, text: "" }), { refreshQueryIds: bad });
    assert.strictEqual(await codeOf(x.c.listConversationsPage("focused")), "http");
    assert.strictEqual(x.calls.length, 1);
  }
  // sign-in and rate-limit problems never trigger a lookup
  refreshes = 0;
  x = clientWith(() => ({ status: 429, text: "" }), { refreshQueryIds: async () => { refreshes++; return {}; } });
  assert.strictEqual(await codeOf(x.c.listConversationsPage("focused")), "rate-limited");
  assert.strictEqual(refreshes, 0);
});
t("requests: walking a folder stops where it should", async () => {
  // three pages, then the end
  let x = clientWith((req, n) => page([n * 10, n * 10 + 1], n < 3 ? "cur" + n : null));
  let pages = [];
  let r = await x.c.walkFolder("focused", { delayMs: 0, onPage: (c) => pages.push(c.length) });
  assert.deepStrictEqual([r.pages, r.total, r.ended, r.stopped, r.oldest, pages], [3, 6, true, false, 1000 - 31, [2, 2, 2]]);
  // stops after the page that reaches older conversations
  x = clientWith((req, n) => page([n * 10], "cur" + n));
  r = await x.c.walkFolder("focused", { delayMs: 0, stopBefore: 1000 - 25 });
  assert.deepStrictEqual([r.pages, r.ended], [3, false]);
  // LinkedIn keeps handing back the same cursor: no endless loop
  x = clientWith(() => page([1], "same"));
  r = await x.c.walkFolder("focused", { delayMs: 0 });
  assert.deepStrictEqual([r.pages, r.ended], [2, true]);
  // a page cap always applies
  x = clientWith((req, n) => page([n], "cur" + n));
  r = await x.c.walkFolder("focused", { delayMs: 0, maxPages: 5 });
  assert.deepStrictEqual([r.pages, r.ended], [5, false]);
  // an empty page ends the walk; a stop request is honored between pages
  x = clientWith(() => page([], "more"));
  assert.strictEqual((await x.c.walkFolder("focused", { delayMs: 0 })).ended, true);
  let stop = false;
  x = clientWith((req, n) => page([n], "cur" + n));
  r = await x.c.walkFolder("focused", { delayMs: 0, shouldStop: () => stop, onPage: () => { stop = true; } });
  assert.deepStrictEqual([r.pages, r.stopped, r.ended], [1, true, false]);
  // an element without an ID is skipped, not fatal
  x = clientWith(() => ({ status: 200, text: JSON.stringify({ data: { q: { elements: [{ entityUrn: "ok", lastActivityAt: 1 }, { nope: 1 }, null], metadata: {} } } }) }));
  r = await x.c.walkFolder("focused", { delayMs: 0 });
  assert.deepStrictEqual([r.total, r.ended], [1, true]);
});
t("requests: profile lookup", async () => {
  const me = (j) => clientWith(() => ({ status: 200, text: JSON.stringify(j) })).c.getMe();
  assert.strictEqual((await me({ included: [{ $type: "x.MiniProfile", dashEntityUrn: ME, firstName: "Sloan", lastName: "H" }] })).urn, ME);
  assert.strictEqual((await me({ data: { "*miniProfile": "urn:li:fs_miniProfile:ABC" }, included: [] })).urn, "urn:li:fsd_profile:ABC");
  assert.strictEqual(await codeOf(me({ included: [{ $type: "x.MiniProfile" }] })), "parse");
  assert.strictEqual(await codeOf(me({})), "parse");
  assert.strictEqual(await codeOf(me(null)), "parse");
});

// ---------------------------------------------------------------- sending
t("send: the request body matches what the LinkedIn website sends", () => {
  const token = "00010203-0405-4607-8809-0a0b0c0d0eff";
  const tracking = L.trackingIdFor(token);
  assert.strictEqual(tracking.length, 16);
  assert.deepStrictEqual(Array.from(tracking, (ch) => ch.charCodeAt(0)), [0, 1, 2, 3, 4, 5, 0x46, 7, 0x88, 9, 10, 11, 12, 13, 14, 255]);
  const body = L.buildSendBody({ text: "Hello\nthere \"you\"", conversationUrn: CONV, originToken: token, mailboxUrn: ME, dedupe: false });
  // Same construction as LinkedIn's messaging script: JSON.stringify of this exact shape and key order.
  const expected = JSON.stringify({ message: { body: { text: "Hello\nthere \"you\"", attributes: [] }, renderContentUnions: [], conversationUrn: CONV, originToken: token }, mailboxUrn: ME, trackingId: tracking, dedupeByClientGeneratedToken: false });
  assert.strictEqual(body, expected);
  assert.strictEqual(JSON.parse(body).trackingId, tracking, "tracking ID survives JSON");
  assert.strictEqual(JSON.parse(L.buildSendBody({ text: "x", conversationUrn: CONV, originToken: token, mailboxUrn: ME, dedupe: true })).dedupeByClientGeneratedToken, true);
  const ids = new Set(Array.from({ length: 200 }, () => L.newOriginToken()));
  assert.strictEqual(ids.size, 200);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
t("send: one request per message, whatever LinkedIn answers", async () => {
  const ok = { status: 200, text: JSON.stringify({ value: { entityUrn: "urn:li:msg_message:1", deliveredAt: 777 } }) };
  let x = clientWith(() => ok);
  const sent = await x.c.sendMessage(CONV, "  Hello  ");
  assert.deepStrictEqual([sent.text, sent.urn, sent.at, x.calls.length], ["Hello", "urn:li:msg_message:1", 777, 1]);
  const req = x.calls[0];
  assert.deepStrictEqual([req.method, req.path, req.accept, req.contentType], ["POST", "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage", "application/json", "text/plain;charset=UTF-8"]);
  const b = JSON.parse(req.body);
  assert.deepStrictEqual([b.message.body.text, b.message.conversationUrn, b.mailboxUrn, b.dedupeByClientGeneratedToken, b.message.originToken], ["Hello", CONV, ME, false, sent.originToken]);
  // caller-supplied ID and duplicate guard are passed through
  x = clientWith(() => ok);
  await x.c.sendMessage(CONV, "again", { originToken: "11111111-2222-4333-8444-555555555555", dedupe: true });
  assert.deepStrictEqual([JSON.parse(x.calls[0].body).message.originToken, JSON.parse(x.calls[0].body).dedupeByClientGeneratedToken], ["11111111-2222-4333-8444-555555555555", true]);
  const cases = [
    [{ status: 200, text: "not json" }, "ok"],
    [{ status: 201, text: "" }, "ok"],
    [{ status: 403, text: "" }, "refused"],
    [{ status: 400, text: "" }, "rejected"],
    [{ status: 422, text: "" }, "rejected"],
    [{ status: 500, text: "" }, "unconfirmed"],
    [{ status: 502, text: "" }, "unconfirmed"],
    [{ status: 0, sent: "unknown", error: "NetworkError" }, "unconfirmed"],
    [{ status: 0, sent: false, error: "blocked" }, "network"],
    [{ status: 429, text: "" }, "rate-limited"],
    [{ status: 999, text: "" }, "rate-limited"],
    [{ status: 401, text: "" }, "signed-out"],
    [{ status: 200, redirected: true, text: "<html>" }, "signed-out"],
    [undefined, "unconfirmed"],
  ];
  for (const [res, want] of cases) {
    x = clientWith(() => res);
    assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "hi")), want, JSON.stringify(res));
    assert.strictEqual(x.calls.length, 1, "exactly one request for " + JSON.stringify(res));
  }
  // the hand-over to the LinkedIn tab fails
  let n = 0;
  let c = L.createClient(async () => { n++; throw new Error("channel closed"); }); c.setMe(ME);
  assert.strictEqual(await codeOf(c.sendMessage(CONV, "hi")), "unconfirmed");
  assert.strictEqual(n, 1);
  n = 0;
  c = L.createClient(async () => { n++; const e = new Error("no tab"); e.notDelivered = true; throw e; }); c.setMe(ME);
  assert.strictEqual(await codeOf(c.sendMessage(CONV, "hi")), "no-tab");
  assert.strictEqual(n, 1);
  // a query-version lookup must never repeat a send
  let refreshes = 0;
  x = clientWith(() => ({ status: 400, text: "" }), { refreshQueryIds: async () => { refreshes++; return {}; } });
  assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "hi")), "rejected");
  assert.deepStrictEqual([x.calls.length, refreshes], [1, 0]);
});
t("send: nothing leaves for an empty, oversized or misaddressed message", async () => {
  const x = clientWith(() => ({ status: 200, text: "{}" }));
  for (const [urn, text] of [[CONV, ""], [CONV, "   \n "], [CONV, "x".repeat(8001)], [CONV, null], ["urn:li:fsd_profile:someone", "hi"], ["", "hi"], [null, "hi"], [CONV + "\n", 5]]) {
    assert.strictEqual(await codeOf(x.c.sendMessage(urn, text)), "rejected", JSON.stringify([urn, String(text).slice(0, 10)]));
  }
  assert.strictEqual(x.calls.length, 0);
  await x.c.sendMessage(CONV, "x".repeat(8000));
  assert.strictEqual(x.calls.length, 1);
  const fresh = L.createClient(async () => ({ status: 200, text: "{}" }));
  assert.strictEqual(await codeOf(fresh.sendMessage(CONV, "hi")), "no-me");
});

// ---------------------------------------------------------------- batches
function batch(n) {
  let k = 0;
  return SEND.createItems(Array.from({ length: n }, (_, i) => ({ urn: "c" + i, name: "P" + i })), () => "tok" + k++);
}
const err = (code) => Object.assign(new Error(code), { code });
t("batch: sends in order, once each, with a pause between", async () => {
  const items = batch(4);
  const calls = [];
  let slept = 0;
  const r = await SEND.runBatch(items, "hi", { gapMs: 1000, sleep: async (ms) => { slept += ms; }, send: async (it, text, o) => { calls.push([it.urn, text, o.originToken, o.dedupe]); return { at: 5 }; } });
  assert.deepStrictEqual(calls, [["c0", "hi", "tok0", false], ["c1", "hi", "tok1", false], ["c2", "hi", "tok2", false], ["c3", "hi", "tok3", false]]);
  assert.strictEqual(slept, 3000, "pause after every send except the last");
  assert.deepStrictEqual([r.sent, r.failed, r.unknown, r.notSent, r.halted], [4, 0, 0, 0, ""]);
  // running it again sends nothing
  await SEND.runBatch(items, "hi", { gapMs: 0, send: async () => { throw new Error("must not be called"); } });
});
t("batch: a refusal for one conversation does not stop the rest", async () => {
  const items = batch(3);
  let n = 0;
  const r = await SEND.runBatch(items, "hi", { gapMs: 0, send: async (it) => { n++; if (it.urn === "c1") throw err("refused"); return { at: 1 }; } });
  assert.deepStrictEqual([items.map((i) => i.state), n, r.halted], [["sent", "failed", "sent"], 3, ""]);
});
t("batch: account-wide problems stop the batch", async () => {
  for (const code of SEND.STOPS_BATCH) {
    const items = batch(4);
    let n = 0;
    const r = await SEND.runBatch(items, "hi", { gapMs: 0, send: async () => { n++; if (n === 2) throw err(code); return { at: 1 }; } });
    assert.strictEqual(n, 2, code);
    assert.deepStrictEqual(items.map((i) => i.state), ["sent", code === "unconfirmed" ? "unknown" : "failed", "not-sent", "not-sent"], code);
    assert.strictEqual(r.halted, code);
  }
});
t("batch: Stop takes effect during the pause", async () => {
  const items = batch(5);
  let n = 0, stop = false, slept = 0;
  const r = await SEND.runBatch(items, "hi", { gapMs: 10000, shouldStop: () => stop, sleep: async (ms) => { slept += ms; if (slept >= 500) stop = true; }, send: async () => { n++; return { at: 1 }; } });
  assert.strictEqual(n, 1);
  assert.ok(slept <= 750, "stopped waiting after " + slept + "ms");
  assert.deepStrictEqual([items.map((i) => i.state), r.stopped], [["sent", "not-sent", "not-sent", "not-sent", "not-sent"], true]);
});
t("batch: sending the rest reuses each message's ID and never touches sent or unconfirmed ones", async () => {
  const items = batch(5);
  let n = 0;
  await SEND.runBatch(items, "hi", { gapMs: 0, send: async (it) => { n++; if (it.urn === "c1") throw err("refused"); if (it.urn === "c2") throw err("unconfirmed"); return { at: 1 }; } });
  assert.deepStrictEqual(items.map((i) => i.state), ["sent", "failed", "unknown", "not-sent", "not-sent"]);
  assert.strictEqual(SEND.requeue(items), 3);
  assert.deepStrictEqual(items.map((i) => i.state), ["sent", "waiting", "unknown", "waiting", "waiting"]);
  const calls = [];
  await SEND.runBatch(items, "hi", { gapMs: 0, send: async (it, text, o) => { calls.push([it.urn, o.originToken, o.dedupe]); return { at: 2 }; } });
  assert.deepStrictEqual(calls, [["c1", "tok1", true], ["c3", "tok3", false], ["c4", "tok4", false]]);
  assert.deepStrictEqual(items.map((i) => i.state), ["sent", "sent", "unknown", "sent", "sent"]);
});
t("batch: which conversations can be messaged", () => {
  const base = { folder: "focused", participants: [{}] };
  assert.strictEqual(SEND.eligibility(base).ok, true);
  assert.strictEqual(SEND.eligibility(Object.assign({}, base, { folder: "archived" })).ok, true);
  for (const c of [null, Object.assign({}, base, { folder: "requests" }), Object.assign({}, base, { folder: "spam" }), Object.assign({}, base, { participants: [] }), Object.assign({}, base, { noReply: true })]) {
    const e = SEND.eligibility(c);
    assert.strictEqual(e.ok, false);
    assert.ok(e.reason.length > 5);
  }
  assert.ok(SEND.MAX_BATCH <= 10 && SEND.GAP_MS >= 10000);
});


// ---------------------------------------------------------------- people without a conversation yet
t("links: profile links are picked out of pasted text", () => {
  const ids = (text) => L.parseProfileLinks(text).ids;
  assert.deepStrictEqual(ids("https://www.linkedin.com/in/ana-ruiz/"), ["ana-ruiz"]);
  assert.deepStrictEqual(ids("https://www.linkedin.com/in/ana-ruiz?miniProfileUrn=urn%3Ali%3Afs_miniProfile%3AX&lipi=y#top"), ["ana-ruiz"]);
  assert.deepStrictEqual(ids("linkedin.com/in/bo-chen-12345/ https://uk.linkedin.com/in/priya\nhttp://www.linkedin.com/in/ACoAABJmZzsB_x-9 , www.linkedin.com/mwlite/in/lena"), ["bo-chen-12345", "priya", "ACoAABJmZzsB_x-9", "lena"]);
  assert.deepStrictEqual(ids("See <https://www.linkedin.com/in/ana-ruiz>, (https://www.linkedin.com/in/bo-chen). And \"https://www.linkedin.com/in/mei\"; done"), ["ana-ruiz", "bo-chen", "mei"]);
  assert.deepStrictEqual(ids("https://www.linkedin.com/in/jos%C3%A9-garc%C3%ADa/ https://www.linkedin.com/in/josé-garcía"), ["josé-garcía"], "decoded and de-duplicated");
  assert.deepStrictEqual(ids("https://www.linkedin.com/in/ana-ruiz https://www.linkedin.com/in/ana-ruiz/detail/recent-activity/"), ["ana-ruiz"]);
  for (const no of ["Ana Ruiz", "", "https://www.linkedin.com/company/contoso/", "https://www.linkedin.com/in/", "https://evil.com/in/ana", "https://linkedin.com.evil.com/in/ana", "notlinkedin.com/in/ana", "evil-linkedin.com/in/ana", "https://www.linkedin.com/sales/lead/ACwAAA,NAME", "https://www.linkedin.com/in/%E0%A4%A", null, undefined, 7]) {
    assert.deepStrictEqual(ids(no), [], String(no));
  }
  assert.strictEqual(L.parseProfileLinks("ana ruiz").other, "ana ruiz");
  assert.strictEqual(L.parseProfileLinks("https://www.linkedin.com/in/ana-ruiz/ ").other, "");
  assert.strictEqual(ids(Array.from({ length: 300 }, (_, i) => "https://www.linkedin.com/in/p" + i).join("\n")).length, 300);
});
t("people: LinkedIn's own messaging option decides what can be sent", () => {
  const kind = (o) => L.composeKind(o, ME);
  assert.deepStrictEqual(kind({ composeOptionType: "REPLY", composeNavigationContext: { existingConversationUrn: "urn:li:fsd_conversation:2-abc==" } }), { kind: "conversation", conversationUrn: "urn:li:msg_conversation:(" + ME + ",2-abc==)", reason: "" });
  assert.deepStrictEqual(kind({ composeOptionType: "CONNECTION_MESSAGE", composeNavigationContext: { existingConversationUrn: null, paidInMail: false } }), { kind: "new", conversationUrn: null, reason: "" });
  // a connection whose old conversation LinkedIn still lists: write into that conversation
  assert.strictEqual(kind({ composeOptionType: "CONNECTION_MESSAGE", composeNavigationContext: { existingConversationUrn: "urn:li:fsd_conversation:2-old" } }).kind, "conversation");
  for (const type of ["UPSELL", "FREE_INMAIL", "RECRUITER_INMAIL", "HIGH_INTENT", "SOMETHING_NEW", "", undefined]) {
    const k = kind({ composeOptionType: type, composeNavigationContext: { paidInMail: false } });
    assert.strictEqual(k.kind, "blocked", String(type));
    assert.ok(/connection/i.test(k.reason) && /from LinkedIn/.test(k.reason), k.reason);
  }
  assert.strictEqual(kind(null).kind, "blocked");
  assert.strictEqual(kind({ composeOptionType: "REPLY", composeNavigationContext: {} }).kind, "blocked", "a reply needs a conversation to reply in");
  assert.strictEqual(kind({ composeOptionType: "REPLY", composeNavigationContext: { existingConversationUrn: "javascript:alert(1)" } }).kind, "blocked");
});
const PROFILE = (id) => "/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=" + id + "&decorationId=com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-93";
const COMPOSE = (id) => "/voyager/api/voyagerMessagingDashComposeOptions/urn%3Ali%3Afsd_composeOption%3A(" + id + "%2CNON_SELF_PROFILE_VIEW%2CEMPTY_CONTEXT_ENTITY_URN)";
const profileRes = (urn, first, last) => ({ status: 200, text: JSON.stringify({ data: { "*elements": urn ? [urn] : [] }, included: urn ? [{ $type: "com.linkedin.voyager.dash.identity.profile.Position", entityUrn: "x" }, { $type: "com.linkedin.voyager.dash.identity.profile.Profile", entityUrn: "urn:li:fsd_profile:SOMEONE_ELSE", firstName: "Wrong", lastName: "Person" }, { $type: "com.linkedin.voyager.dash.identity.profile.Profile", entityUrn: urn, firstName: first, lastName: last, headline: "Technical Writer", publicIdentifier: "dana-w" }] : [] }) });
const composeRes = (type, existing) => ({ status: 200, text: JSON.stringify({ data: { composeOptionType: type, composeNavigationContext: { existingConversationUrn: existing || null, paidInMail: false } } }) });
t("people: a pasted link is looked up and classified", async () => {
  const DANA = "urn:li:fsd_profile:ACoAADANA_1-x";
  let x = clientWith((req) => (req.path.includes("/identity/") ? profileRes(DANA, "Dana", "Whitfield") : composeRes("CONNECTION_MESSAGE")));
  let r = await x.c.resolveRecipient("dana-w");
  assert.deepStrictEqual([r.urn, r.name, r.headline, r.kind, r.conversationUrn, r.profileUrl], [DANA, "Dana Whitfield", "Technical Writer", "new", null, "https://www.linkedin.com/in/dana-w"]);
  assert.deepStrictEqual(x.calls.map((c) => [c.path, c.method, c.accept]), [[PROFILE("dana-w"), undefined, "application/vnd.linkedin.normalized+json+2.1"], [COMPOSE("ACoAADANA_1-x"), undefined, "application/vnd.linkedin.normalized+json+2.1"]]);
  // a name with accents is encoded in the request
  x = clientWith((req) => (req.path.includes("/identity/") ? profileRes(DANA, "José", "García") : composeRes("REPLY", "urn:li:fsd_conversation:2-zz")));
  r = await x.c.resolveRecipient("josé-garcía");
  assert.strictEqual(x.calls[0].path, PROFILE("jos%C3%A9-garc%C3%ADa"));
  assert.deepStrictEqual([r.kind, r.conversationUrn], ["conversation", "urn:li:msg_conversation:(" + ME + ",2-zz)"]);
  // not a connection, and the account cannot send InMail
  x = clientWith((req) => (req.path.includes("/identity/") ? profileRes(DANA, "Dana", "Whitfield") : composeRes("UPSELL")));
  r = await x.c.resolveRecipient("dana-w");
  assert.deepStrictEqual([r.kind, /connection/i.test(r.reason), /InMail/.test(r.reason)], ["blocked", true, true]);
  // not a connection, InMail offered (free here: paidInMail is false)
  x = clientWith((req) => (req.path.includes("/identity/") ? profileRes(DANA, "Dana", "Whitfield") : composeRes("PREMIUM_INMAIL")));
  r = await x.c.resolveRecipient("dana-w");
  assert.deepStrictEqual([r.kind, r.free, r.conversationUrn, x.calls.length], ["inmail", true, null, 2]);
  // your own profile: no second request
  x = clientWith(() => profileRes(ME, "Sloan", "Haywood"));
  r = await x.c.resolveRecipient("sloan");
  assert.deepStrictEqual([r.kind, x.calls.length], ["blocked", 1]);
  // no such profile: one request, a clear error
  for (const res of [profileRes(null), { status: 404, text: "{}" }, { status: 400, text: "{}" }, { status: 200, text: JSON.stringify({ data: { "*elements": ["not-a-profile-urn"] }, included: [] }) }]) {
    x = clientWith(() => res);
    assert.strictEqual(await codeOf(x.c.resolveRecipient("nobody")), "not-found", JSON.stringify(res).slice(0, 60));
    assert.strictEqual(x.calls.length, 1);
  }
  // account-wide problems keep their meaning
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 429, text: "" })).c.resolveRecipient("dana-w")), "rate-limited");
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 401, text: "" })).c.resolveRecipient("dana-w")), "signed-out");
  assert.strictEqual(await codeOf(clientWith((req) => (req.path.includes("/identity/") ? profileRes(DANA, "Dana", "W") : { status: 429, text: "" })).c.resolveRecipient("dana-w")), "rate-limited");
  // odd input never reaches LinkedIn
  x = clientWith(() => profileRes(DANA, "Dana", "W"));
  for (const bad of ["", "  ", null, "a/b", "x?y=1", "a b", "x".repeat(201)]) assert.strictEqual(await codeOf(x.c.resolveRecipient(bad)), "not-found", String(bad).slice(0, 12));
  assert.strictEqual(x.calls.length, 0);
});
t("send: a first message to a connection matches the LinkedIn website's request", async () => {
  const DANA = "urn:li:fsd_profile:ACoAADANA_1-x";
  const token = "00010203-0405-4607-8809-0a0b0c0d0eff";
  const ok = { status: 200, text: JSON.stringify({ value: { entityUrn: "urn:li:msg_message:9", deliveredAt: 888, conversationUrn: "urn:li:msg_conversation:(" + ME + ",2-new==)" } }) };
  let x = clientWith(() => ok);
  const sent = await x.c.sendToMember(DANA, " Hi Dana ", { originToken: token });
  assert.deepStrictEqual([sent.text, sent.at, sent.conversationUrn, x.calls.length], ["Hi Dana", 888, "urn:li:msg_conversation:(" + ME + ",2-new==)", 1]);
  const req = x.calls[0];
  assert.deepStrictEqual([req.method, req.path, req.accept, req.contentType], ["POST", "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage", "application/json", "text/plain;charset=UTF-8"]);
  // Same construction as LinkedIn's messaging script for a new conversation: this shape and key order.
  assert.strictEqual(req.body, JSON.stringify({ message: { body: { text: "Hi Dana", attributes: [] }, originToken: token, renderContentUnions: [] }, mailboxUrn: ME, trackingId: L.trackingIdFor(token), dedupeByClientGeneratedToken: false, hostRecipientUrns: [DANA] }));
  // LinkedIn's answer names no conversation, or one of an unexpected form: still sent, conversation unknown
  for (const value of [{}, { conversationUrn: "javascript:1" }, { conversationUrn: 5 }]) {
    x = clientWith(() => ({ status: 200, text: JSON.stringify({ value }) }));
    assert.strictEqual((await x.c.sendToMember(DANA, "hi")).conversationUrn, null);
  }
  // only a member ID is accepted, and never your own
  x = clientWith(() => ok);
  for (const bad of [CONV, "urn:li:fsd_company:1", "ACoAADANA", "", null, DANA + ",urn:li:fsd_profile:B", "urn:li:fsd_profile:A B", ME]) assert.strictEqual(await codeOf(x.c.sendToMember(bad, "hi")), "rejected", String(bad));
  assert.strictEqual(await codeOf(x.c.sendToMember(DANA, "  ")), "rejected");
  assert.strictEqual(x.calls.length, 0);
  // one request whatever happens
  for (const [res, want] of [[{ status: 403, text: "" }, "refused"], [{ status: 500, text: "" }, "unconfirmed"], [{ status: 0, sent: "unknown" }, "unconfirmed"], [{ status: 429, text: "" }, "rate-limited"]]) {
    x = clientWith(() => res);
    assert.strictEqual(await codeOf(x.c.sendToMember(DANA, "hi")), want);
    assert.strictEqual(x.calls.length, 1);
  }
});
t("batch: entries for new conversations keep the person's ID", async () => {
  let k = 0;
  const items = SEND.createItems([{ urn: "c0", name: "Ana" }, { urn: null, recipientUrn: "urn:li:fsd_profile:D", name: "Dana", person: { name: "Dana" } }], () => "tok" + k++);
  assert.deepStrictEqual(items.map((i) => [i.urn, i.recipientUrn, i.isNew]), [["c0", null, false], [null, "urn:li:fsd_profile:D", true]]);
  const seen = [];
  await SEND.runBatch(items, "hi", { gapMs: 0, send: async (it) => { seen.push(it.isNew ? it.recipientUrn : it.urn); return { at: 1 }; } });
  assert.deepStrictEqual(seen, ["c0", "urn:li:fsd_profile:D"]);
});


// ---------------------------------------------------------------- message requests: people who are not connections
t("requests: LinkedIn's message-request option is accepted with the shared company or group", () => {
  const kind = (o) => L.composeKind(o, ME);
  const req = (ctx) => kind({ composeOptionType: "MESSAGE_REQUEST", composeNavigationContext: { messageRequestContextUrn: ctx, existingConversationUrn: null } });
  assert.deepStrictEqual(req("urn:li:fsd_company:1035"), { kind: "request", conversationUrn: null, contextUrn: "urn:li:fsd_company:1035", reason: "" });
  assert.strictEqual(req("urn:li:fs_company:1035").contextUrn, "urn:li:fsd_company:1035", "the website sends the fsd_ form");
  assert.strictEqual(req("urn:li:fsd_group:9806731").contextUrn, "urn:li:fsd_group:9806731");
  // LinkedIn names the context in a second field on some answers
  assert.strictEqual(kind({ composeOptionType: "MESSAGE_REQUEST", composeNavigationContext: { contextEntityUrn: "urn:li:fsd_company:1035" } }).kind, "request");
  for (const bad of [null, "", "javascript:alert(1)", "urn:li:fsd_company:", "urn:li:fsd_company:1 2", "urn:li:fsd_company:1)", 5]) {
    const k = req(bad);
    assert.strictEqual(k.kind, "blocked", String(bad));
    assert.ok(/from LinkedIn/.test(k.reason), k.reason);
  }
  // a request already sent: there is a conversation to write into
  assert.deepStrictEqual(kind({ composeOptionType: "MESSAGE_REQUEST", composeNavigationContext: { messageRequestContextUrn: "urn:li:fsd_company:1035", existingConversationUrn: "urn:li:fsd_conversation:2-mr==" } }).conversationUrn, "urn:li:msg_conversation:(" + ME + ",2-mr==)");
});
t("requests: a looked-up non-connection comes back as a message request", async () => {
  const ROSA = "urn:li:fsd_profile:ACoAAROSA-5";
  const x = clientWith((req) => (req.path.includes("/identity/") ? profileRes(ROSA, "Rosa", "Lind") : { status: 200, text: JSON.stringify({ data: { composeOptionType: "MESSAGE_REQUEST", composeNavigationContext: { existingConversationUrn: null, messageRequestContextUrn: "urn:li:fsd_company:1035", paidInMail: false } } }) }));
  const r = await x.c.resolveRecipient("rosa-lind");
  assert.deepStrictEqual([r.urn, r.name, r.kind, r.contextUrn, r.conversationUrn], [ROSA, "Rosa Lind", "request", "urn:li:fsd_company:1035", null]);
  assert.strictEqual(x.calls.length, 2);
});
t("requests: the request matches what the LinkedIn website sends for a message request", async () => {
  const ROSA = "urn:li:fsd_profile:ACoAAROSA-5";
  const token = "00010203-0405-4607-8809-0a0b0c0d0eff";
  const ok = { status: 200, text: JSON.stringify({ value: { entityUrn: "urn:li:msg_message:7", deliveredAt: 999, conversationUrn: "urn:li:msg_conversation:(" + ME + ",2-req==)" } }) };
  let x = clientWith(() => ok);
  const sent = await x.c.sendToMember(ROSA, "Hello Rosa", { originToken: token, requestContextUrn: "urn:li:fsd_company:1035" });
  assert.deepStrictEqual([sent.conversationUrn, x.calls.length, x.calls[0].method, x.calls[0].path], ["urn:li:msg_conversation:(" + ME + ",2-req==)", 1, "POST", L.SEND_PATH]);
  // LinkedIn's script: the first-message body, plus messageRequestContextByRecipient after hostRecipientUrns.
  assert.strictEqual(x.calls[0].body, JSON.stringify({
    message: { body: { text: "Hello Rosa", attributes: [] }, originToken: token, renderContentUnions: [] },
    mailboxUrn: ME, trackingId: L.trackingIdFor(token), dedupeByClientGeneratedToken: false, hostRecipientUrns: [ROSA],
    messageRequestContextByRecipient: [{ contextEntityUrn: "urn:li:fsd_company:1035", hostRecipientUrn: ROSA }],
  }));
  // a connection's first message carries no request context
  x = clientWith(() => ok);
  await x.c.sendToMember(ROSA, "hi");
  assert.ok(!("messageRequestContextByRecipient" in JSON.parse(x.calls[0].body)));
  // a malformed context never leaves
  x = clientWith(() => ok);
  for (const bad of ["javascript:x", "urn:li:fsd_company:1,urn:li:fsd_profile:B", "", 5, {}]) assert.strictEqual(await codeOf(x.c.sendToMember(ROSA, "hi", { requestContextUrn: bad })), "rejected", String(bad));
  assert.strictEqual(x.calls.length, 0);
});
t("requests: message requests go in a batch with anyone else, each sent on its own", async () => {
  let k = 0;
  const make = (list) => SEND.createItems(list, () => "tok" + k++);
  const ana = { urn: "c0", name: "Ana" };
  const rosa = { recipientUrn: "urn:li:fsd_profile:R", requestContextUrn: "urn:li:fsd_company:1035", name: "Rosa Lind" };
  const tess = { recipientUrn: "urn:li:fsd_profile:T", requestContextUrn: "urn:li:fsd_group:9806731", name: "Tess Moreno" };
  const dana = { recipientUrn: "urn:li:fsd_profile:D", name: "Dana" };
  const [r] = make([rosa]);
  const [d] = make([dana]);
  assert.deepStrictEqual([r.isNew, r.isRequest, r.requestContextUrn, d.isRequest, d.requestContextUrn], [true, true, "urn:li:fsd_company:1035", false, null]);
  // a context on an existing conversation is dropped: it is not a request
  assert.deepStrictEqual(make([{ urn: "c1", requestContextUrn: "urn:li:fsd_company:1", name: "X" }]).map((i) => [i.isRequest, i.requestContextUrn]), [[false, null]]);
  // two requests, a conversation and a connection: one send each, in order, each with its own context and ID
  const items = make([rosa, ana, tess, dana]);
  const seen = [];
  const res = await SEND.runBatch(items, "hi", { gapMs: 0, send: async (it, text, o) => { seen.push([it.urn || it.recipientUrn, it.requestContextUrn, o.originToken, o.dedupe]); return { at: 1 }; } });
  assert.deepStrictEqual(seen, [
    ["urn:li:fsd_profile:R", "urn:li:fsd_company:1035", items[0].originToken, false],
    ["c0", null, items[1].originToken, false],
    ["urn:li:fsd_profile:T", "urn:li:fsd_group:9806731", items[2].originToken, false],
    ["urn:li:fsd_profile:D", null, items[3].originToken, false],
  ]);
  assert.strictEqual(new Set(items.map((i) => i.originToken)).size, 4);
  assert.deepStrictEqual([res.sent, res.halted, items.map((i) => i.state)], [4, "", ["sent", "sent", "sent", "sent"]]);
  // LinkedIn turning down one request does not stop the others
  const again = make([rosa, tess, ana]);
  const res2 = await SEND.runBatch(again, "hi", { gapMs: 0, send: async (it) => {
    if (it.recipientUrn === "urn:li:fsd_profile:R") { const e = new Error("LinkedIn refused this message."); e.code = "refused"; throw e; }
    return { at: 1 };
  } });
  assert.deepStrictEqual([again.map((i) => i.state), res2.halted], [["failed", "sent", "sent"], ""]);
});


// ---------------------------------------------------------------- InMail: people LinkedIn offers InMail for
t("inmail: LinkedIn's InMail option is accepted; free only when LinkedIn says so", () => {
  const kind = (nav) => L.composeKind({ composeOptionType: "PREMIUM_INMAIL", composeNavigationContext: nav }, ME);
  assert.deepStrictEqual(kind({ existingConversationUrn: null, paidInMail: true, recipientUrns: ["urn:li:fsd_profile:V"] }), { kind: "inmail", conversationUrn: null, free: false, reason: "" });
  assert.strictEqual(kind({ paidInMail: false }).free, true, "Open Profile");
  for (const unclear of [{}, { paidInMail: null }, { paidInMail: "false" }, { paidInMail: 0 }, undefined]) assert.strictEqual(kind(unclear).free, false, JSON.stringify(unclear));
  // an account without InMail: left to LinkedIn, and the reason says why
  const up = L.composeKind({ composeOptionType: "UPSELL", composeNavigationContext: {} }, ME);
  assert.ok(up.kind === "blocked" && /InMail/.test(up.reason) && /from LinkedIn/.test(up.reason), up.reason);
});
t("inmail: the request matches what the LinkedIn website's InMail form sends", async () => {
  const VIC = "urn:li:fsd_profile:ACoAAVICT_4";
  const token = "00010203-0405-4607-8809-0a0b0c0d0eff";
  const ok = { status: 200, text: JSON.stringify({ value: { entityUrn: "urn:li:msg_message:5", deliveredAt: 777, conversationUrn: "urn:li:msg_conversation:(" + ME + ",2-in==)" } }) };
  const CONTENT = { "com.linkedin.voyager.dash.messaging.MessageCreateContent": { messageCreateContentUnion: { premiumInMail: {} } } };
  let x = clientWith(() => ok);
  const sent = await x.c.sendToMember(VIC, " Hello Victor ", { originToken: token, inmail: true, subject: "  Docs\r\ntooling  " });
  assert.deepStrictEqual([sent.text, sent.subject, sent.at, sent.conversationUrn, x.calls.length], ["Hello Victor", "Docs tooling", 777, "urn:li:msg_conversation:(" + ME + ",2-in==)", 1]);
  assert.deepStrictEqual([x.calls[0].method, x.calls[0].path, x.calls[0].accept, x.calls[0].contentType], ["POST", L.SEND_PATH, "application/json", "text/plain;charset=UTF-8"]);
  // LinkedIn's script: the subject inside the message, then the InMail content after hostRecipientUrns.
  assert.strictEqual(x.calls[0].body, JSON.stringify({
    message: { body: { text: "Hello Victor", attributes: [] }, subject: "Docs tooling", originToken: token, renderContentUnions: [] },
    mailboxUrn: ME, trackingId: L.trackingIdFor(token), dedupeByClientGeneratedToken: false, hostRecipientUrns: [VIC],
    hostMessageCreateContent: CONTENT,
  }));
  // no subject: the key is left out, as the website does
  for (const subject of [undefined, "", "   ", "\n"]) {
    x = clientWith(() => ok);
    await x.c.sendToMember(VIC, "hi", { originToken: token, inmail: true, subject });
    assert.strictEqual(x.calls[0].body, JSON.stringify({ message: { body: { text: "hi", attributes: [] }, originToken: token, renderContentUnions: [] }, mailboxUrn: ME, trackingId: L.trackingIdFor(token), dedupeByClientGeneratedToken: false, hostRecipientUrns: [VIC], hostMessageCreateContent: CONTENT }), JSON.stringify(subject));
    assert.strictEqual((await x.c.sendToMember(VIC, "hi", { inmail: true, subject })).subject, "");
  }
  // a repeat after an unknown result asks LinkedIn to drop the duplicate
  x = clientWith(() => ok);
  await x.c.sendToMember(VIC, "hi", { originToken: token, inmail: true, dedupe: true });
  assert.strictEqual(JSON.parse(x.calls[0].body).dedupeByClientGeneratedToken, true);
  // a subject only goes with InMail
  x = clientWith(() => ok);
  await x.c.sendToMember(VIC, "hi", { subject: "Not InMail" });
  await x.c.sendToMember(VIC, "hi", { subject: "Not InMail", requestContextUrn: "urn:li:fsd_company:1035" });
  assert.ok(x.calls.every((c) => !("subject" in JSON.parse(c.body).message) && !("hostMessageCreateContent" in JSON.parse(c.body))));
  // limits and odd input never leave
  x = clientWith(() => ok);
  assert.strictEqual(await codeOf(x.c.sendToMember(VIC, "hi", { inmail: true, subject: "s".repeat(L.MAX_SUBJECT_LENGTH + 1) })), "rejected");
  assert.strictEqual(await codeOf(x.c.sendToMember(VIC, "x".repeat(L.MAX_MESSAGE_LENGTH + 1), { inmail: true })), "rejected");
  assert.strictEqual(await codeOf(x.c.sendToMember(VIC, "hi", { inmail: true, requestContextUrn: "urn:li:fsd_company:1035" })), "rejected", "InMail or a message request, not both");
  for (const bad of [5, {}, ["a"]]) assert.strictEqual(await codeOf(x.c.sendToMember(VIC, "hi", { inmail: true, subject: bad })), "rejected", JSON.stringify(bad));
  for (const bad of [CONV, ME, "urn:li:fsd_company:1"]) assert.strictEqual(await codeOf(x.c.sendToMember(bad, "hi", { inmail: true })), "rejected", bad);
  assert.strictEqual(x.calls.length, 0);
  // exactly 200 characters is fine
  await x.c.sendToMember(VIC, "hi", { inmail: true, subject: "s".repeat(L.MAX_SUBJECT_LENGTH) });
  assert.strictEqual(JSON.parse(x.calls[0].body).message.subject.length, 200);
  // LinkedIn refusing the InMail (for example no credits left) is one refused request
  for (const [res, want] of [[{ status: 403, text: "" }, "refused"], [{ status: 400, text: "" }, "rejected"], [{ status: 500, text: "" }, "unconfirmed"]]) {
    x = clientWith(() => res);
    assert.strictEqual(await codeOf(x.c.sendToMember(VIC, "hi", { inmail: true })), want);
    assert.strictEqual(x.calls.length, 1);
  }
});
t("inmail: the credit balance is read the way the LinkedIn website reads it", async () => {
  const credits = (inMail) => ({ status: 200, text: JSON.stringify({ data: { entityUrn: "urn:li:fsd_credits:singleton", inMail, $type: "com.linkedin.voyager.dash.messaging.Credits" }, included: [] }) });
  let x = clientWith(() => credits(4));
  assert.strictEqual(await x.c.getInMailCredits(), 4);
  assert.deepStrictEqual([x.calls[0].path, x.calls[0].method, x.calls[0].accept], ["/voyager/api/voyagerMessagingDashCredits", undefined, "application/vnd.linkedin.normalized+json+2.1"]);
  assert.strictEqual(await clientWith(() => credits(0)).c.getInMailCredits(), 0);
  // LinkedIn not saying is "unknown", not zero
  for (const res of [credits(null), credits("5"), credits(-1), { status: 200, text: "{}" }, { status: 404, text: "{}" }, { status: 403, text: "" }, { status: 500, text: "" }, { status: 200, text: "not json" }]) {
    assert.strictEqual(await clientWith(() => res).c.getInMailCredits(), null, JSON.stringify(res).slice(0, 80));
  }
  // problems with the account or the tab still stop what is going on
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 429, text: "" })).c.getInMailCredits()), "rate-limited");
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 0, error: "x" })).c.getInMailCredits()), "network");
  assert.strictEqual(await codeOf(clientWith(() => { throw new Error("no tab"); }).c.getInMailCredits()), "no-tab");
});
t("inmail: InMail goes in a batch with anyone else; only paid InMail counts against credits", async () => {
  let k = 0;
  const make = (list) => SEND.createItems(list, () => "tok" + k++);
  const vic = { recipientUrn: "urn:li:fsd_profile:V", inmail: true, name: "Victor Hale" };
  const xav = { recipientUrn: "urn:li:fsd_profile:X", inmail: true, free: true, name: "Xavier Ng" };
  const items = make([vic, { urn: "c0", name: "Ana" }, xav, { recipientUrn: "urn:li:fsd_profile:R", requestContextUrn: "urn:li:fsd_company:1", name: "Rosa" }]);
  assert.deepStrictEqual(items.map((i) => [i.isNew, i.isInmail, i.free, i.isRequest]), [[true, true, false, false], [false, false, false, false], [true, true, true, false], [true, false, false, true]]);
  // InMail cannot also be a message request or go into a conversation
  assert.deepStrictEqual(make([{ urn: "c1", inmail: true, name: "C" }, { recipientUrn: "urn:li:fsd_profile:Q", inmail: true, requestContextUrn: "urn:li:fsd_company:2", name: "Q" }]).map((i) => [i.isInmail, i.isRequest]), [[false, false], [false, true]]);
  assert.strictEqual(SEND.creditsNeeded(items), 1);
  assert.strictEqual(SEND.creditsNeeded(make([vic, vic, xav])), 2);
  const seen = [];
  await SEND.runBatch(items, "hi", { gapMs: 0, send: async (it) => {
    seen.push([it.recipientUrn || it.urn, it.isInmail]);
    if (it.recipientUrn === "urn:li:fsd_profile:V") { const e = new Error("LinkedIn refused this InMail."); e.code = "refused"; throw e; }
    return { at: 1 };
  } });
  assert.deepStrictEqual(seen, [["urn:li:fsd_profile:V", true], ["c0", false], ["urn:li:fsd_profile:X", true], ["urn:li:fsd_profile:R", false]]);
  assert.deepStrictEqual(items.map((i) => i.state), ["failed", "sent", "sent", "sent"], "a refused InMail does not stop the others");
  assert.strictEqual(SEND.creditsNeeded(items), 1, "the refused InMail would still need its credit");
  SEND.requeue(items);
  assert.strictEqual(SEND.creditsNeeded(items), 1);
  items[0].state = "sent";
  assert.strictEqual(SEND.creditsNeeded(items), 0);
});

// ---------------------------------------------------------------- storage
t("store: bad stored values fall back to defaults; pending saves can be flushed", async () => {
  const area = STORE.memoryArea({ conversations: "oops", sendLog: { a: 1 }, tags: ["x"], prefs: { query: "is:unread", syncFolders: "all" }, sync: { lastSyncAt: 5, folders: null }, notes: { c1: "n" } });
  const s = STORE.createStore(area);
  const d = await s.load();
  assert.deepStrictEqual([d.conversations, d.sendLog, d.tags, d.notes, d.prefs.query, d.prefs.sort, d.prefs.syncFolders.length, d.sync.folders], [{}, [], {}, { c1: "n" }, "is:unread", "activity-desc", 4, {}]);
  d.notes.c2 = "later";
  s.save("notes", 60000);
  assert.strictEqual((await area.get("notes")).notes.c2, undefined);
  await s.flush();
  assert.strictEqual((await area.get("notes")).notes.c2, "later");
  let reported = null;
  const failing = STORE.createStore({ get: async () => ({}), set: async () => { throw new Error("QuotaExceededError"); } }, { onError: (e, key) => { reported = key; } });
  await failing.load();
  await failing.save("tags");
  assert.strictEqual(reported, "tags");
});

// ---------------------------------------------------------------- the script that runs in LinkedIn tabs
const BRIDGE = fs.readFileSync(BASE + "bridge.js", "utf8");
const SENDP = "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage";
function bridge(opts) {
  const o = opts || {};
  const log = { fetch: [], page: [], listeners: [], stored: {} };
  const response = (r) => ({ status: r.status == null ? 200 : r.status, ok: (r.status == null ? 200 : r.status) < 400, redirected: !!r.redirected, url: r.url || "", headers: { get: (k) => (r.headers || {})[k.toLowerCase()] || null }, text: async () => r.text || "" });
  const sandbox = {
    document: { cookie: o.cookie == null ? 'bcookie="v=2"; JSESSIONID="ajax:123"; liap=true' : o.cookie },
    location: { origin: "https://www.linkedin.com", href: "https://www.linkedin.com/feed/", pathname: "/feed/" },
    performance: { getEntriesByType: () => o.entries || [] },
    URL, console, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (url, init) => { log.fetch.push([url, init]); const r = await (o.fetch || (() => ({ text: "{}" })))(url, init); return response(Object.assign({ url }, r)); },
  };
  if (o.content) {
    sandbox.content = { fetch: async (url, init) => { log.page.push([url, init]); const r = await o.content(url, init); return response(Object.assign({ url }, r)); } };
    sandbox.cloneInto = (x) => JSON.parse(JSON.stringify(x));
    sandbox.window = sandbox;
  }
  if (o.browser) {
    sandbox.browser = {
      runtime: { id: "ext@id", onMessage: { addListener: (fn) => log.listeners.push(fn) } },
      storage: { local: { get: async () => ({ queryIds: log.stored.queryIds }), set: async (x) => Object.assign(log.stored, x) } },
    };
  }
  vm.createContext(sandbox);
  for (let i = 0; i < (o.loads || 1); i++) vm.runInContext(BRIDGE, sandbox);
  return { api: sandbox.__LIM_bridge, log, sandbox };
}
t("bridge: only LinkedIn API paths on the same site are accepted", () => {
  const { api } = bridge();
  const good = "/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.cee0648f17e09c88a360194008a806c5&variables=(query:(predicateUnions:List((conversationCategoryPredicate:(category:ARCHIVE)))),count:20,mailboxUrn:urn%3Ali%3Afsd_profile%3AME000,nextCursor:cur%281%29%2Cx%3D%3D)";
  assert.strictEqual(api.apiUrl(good), "https://www.linkedin.com" + good, "the path is sent unchanged");
  assert.strictEqual(api.apiUrl("/voyager/api/me"), "https://www.linkedin.com/voyager/api/me");
  for (const bad of ["/voyager/api/../../feed/", "/voyager/api/..%2f..%2ffeed/../../../x", "/voyager/api/\\..\\..\\psettings", "//evil.com/voyager/api/me", "https://evil.com/voyager/api/me", "/voyager/apix", "voyager/api/me", "/feed/", "", null, undefined, 5, {}, "/voyager/api/../api2/x", "\t/voyager/api/me"]) {
    const u = api.apiUrl(bad);
    assert.ok(u === null || u.startsWith("https://www.linkedin.com/voyager/api/"), String(bad) + " -> " + u);
    if (typeof bad !== "string" || !bad.startsWith("/voyager/api/") || /\.\.[\\/]/.test(bad)) assert.strictEqual(u, null, String(bad));
  }
});
t("bridge: requests carry the session token; odd requests are turned away", async () => {
  let x = bridge();
  let r = await x.api.handleApi({ path: "/voyager/api/me", accept: "application/json" });
  assert.strictEqual(r.status, 200);
  const [url, init] = x.log.fetch[0];
  assert.deepStrictEqual([url, init.method, init.credentials, init.headers["csrf-token"], init.headers.accept, init.headers["x-restli-protocol-version"], init.body], ["https://www.linkedin.com/voyager/api/me", "GET", "include", "ajax:123", "application/json", "2.0.0", undefined]);
  const writes = [
    { path: SENDP, method: "POST" }, { path: SENDP, method: "POST", body: { a: 1 } },
    // sending a message is the only write: nothing else can be posted through the bridge
    { path: "/voyager/api/me", method: "POST", body: "{}" },
    { path: "/voyager/api/voyagerMessagingDashMessengerMessages?action=deleteMessage", method: "POST", body: "{}" },
    { path: "/voyager/api/voyagerMessagingDashMessengerMessages", method: "POST", body: "{}" },
    { path: "/voyager/api/voyagerMessagingDashMessengerMessages/x?action=createMessage", method: "POST", body: "{}" },
    { path: "/voyager/api/voyagerRelationshipsDashMemberRelationships?action=verifyQuotaAndCreateV2", method: "POST", body: "{}" },
    { path: "/voyager/api/x/../voyagerMessagingDashMessengerMessages/../me?action=createMessage", method: "POST", body: "{}" },
  ];
  for (const msg of [{ path: "/feed/" }, { path: "/voyager/api/me", method: "DELETE" }, { path: "/voyager/api/me", method: "PUT", body: "x" }, null, {}].concat(writes)) {
    r = await x.api.handleApi(msg);
    assert.deepStrictEqual([r.status, r.sent], [0, false], JSON.stringify(msg));
  }
  assert.strictEqual(x.log.fetch.length, 1, "nothing else was requested");
  // signed out: no token, no request
  x = bridge({ cookie: "bcookie=1; lang=en" });
  r = await x.api.handleApi({ path: "/voyager/api/me" });
  assert.deepStrictEqual([r.status, x.log.fetch.length, x.api.ping().signedIn], [401, 0, false]);
  // a cookie whose name merely ends in JSESSIONID is not the session
  assert.strictEqual(bridge({ cookie: "XJSESSIONID=nope" }).api.csrfToken(), null);
  assert.strictEqual(bridge({ cookie: "a=1; JSESSIONID=ajax:9" }).api.csrfToken(), "ajax:9");
  assert.deepStrictEqual([bridge().api.ping().looksSignedIn, bridge({ cookie: 'JSESSIONID="ajax:1"' }).api.ping().looksSignedIn], [true, false]);
});
t("bridge: a sign-in redirect is reported, a failed send is marked unknown", async () => {
  let x = bridge({ fetch: () => ({ redirected: true, url: "https://www.linkedin.com/uas/login?session_redirect=x", text: "<html>", headers: { "content-type": "text/html" } }) });
  let r = await x.api.handleApi({ path: "/voyager/api/me" });
  assert.deepStrictEqual([r.redirected, r.contentType], [true, "text/html"]);
  x = bridge({ fetch: () => ({ redirected: true, url: "https://www.linkedin.com/voyager/api/me2", text: "{}" }) });
  assert.strictEqual((await x.api.handleApi({ path: "/voyager/api/me" })).redirected, false);
  x = bridge({ fetch: () => { throw new TypeError("NetworkError when attempting to fetch resource."); } });
  r = await x.api.handleApi({ path: SENDP, method: "POST", body: "{}" });
  assert.deepStrictEqual([r.status, r.sent, x.log.fetch.length], [0, "unknown", 1]);
  assert.strictEqual(x.log.fetch[0][1].headers["content-type"], "text/plain;charset=UTF-8");
  r = await x.api.handleApi({ path: "/voyager/api/me" });
  assert.deepStrictEqual([r.status, r.sent], [0, false]);
});
t("bridge: page fetch is preferred; only reads fall back; sends are never repeated", async () => {
  // page fetch works
  let x = bridge({ content: () => ({ text: "{}" }) });
  await x.api.handleApi({ path: "/voyager/api/me" });
  await x.api.handleApi({ path: SENDP, method: "POST", body: "{}" });
  assert.deepStrictEqual([x.log.page.length, x.log.fetch.length], [2, 0]);
  // page fetch fails on a send: reported, not retried another way
  x = bridge({ content: (url, init) => { if (init.method === "POST") throw new TypeError("NetworkError"); return { text: "{}" }; } });
  await x.api.handleApi({ path: "/voyager/api/me" });
  let r = await x.api.handleApi({ path: SENDP, method: "POST", body: "{}" });
  assert.deepStrictEqual([r.sent, x.log.page.length, x.log.fetch.length], ["unknown", 2, 0]);
  // page fetch never works here: reads fall back, and later sends go out once the working way
  x = bridge({ content: () => { throw new Error("Permission denied to access object"); } });
  r = await x.api.handleApi({ path: "/voyager/api/me" });
  assert.deepStrictEqual([r.status, x.log.page.length, x.log.fetch.length], [200, 1, 1]);
  r = await x.api.handleApi({ path: SENDP, method: "POST", body: "{}" });
  assert.deepStrictEqual([r.status, x.log.page.length, x.log.fetch.length], [200, 1, 2]);
  // a single hiccup after page fetch has worked does not switch sends over
  let n = 0;
  x = bridge({ content: () => { n++; if (n === 2) throw new TypeError("NetworkError"); return { text: "{}" }; } });
  await x.api.handleApi({ path: "/voyager/api/me" });
  await x.api.handleApi({ path: "/voyager/api/me" });
  await x.api.handleApi({ path: SENDP, method: "POST", body: "{}" });
  assert.deepStrictEqual([x.log.page.length, x.log.fetch.length], [3, 1]);
});
t("bridge: loading it twice leaves one listener; strangers are ignored", async () => {
  const x = bridge({ browser: true, loads: 3 });
  assert.strictEqual(x.log.listeners.length, 1);
  const listen = x.log.listeners[0];
  assert.strictEqual(listen({ kind: "li-ping" }, { id: "someone-else" }), undefined);
  assert.strictEqual(listen("li-ping", { id: "ext@id" }), undefined);
  assert.strictEqual(listen({ kind: "other" }, { id: "ext@id" }), undefined);
  assert.strictEqual((await listen({ kind: "li-ping" }, { id: "ext@id" })).ok, true);
  assert.strictEqual((await listen({ kind: "li-api", path: "/voyager/api/me" }, { id: "ext@id" })).status, 200);
  assert.strictEqual(x.log.fetch.length, 1);
});
t("bridge: finds LinkedIn's current query versions", async () => {
  const A = "a".repeat(32), B = "b".repeat(32), C = "c".repeat(32);
  // copied shape of LinkedIn's script: a registry of { kind, id, typeName, name }
  const registry = 'ss=Fa(!0,{kind:"query",id:"messengerConversations.' + C + '",typeName:"com.linkedin.x",name:"find-conversations-by-category"}),as=Fa(!0,{kind:"query",id:"messengerConversations.' + A + '",typeName:"com.linkedin.d1fb",name:"find-conversations-by-category-v2"}),Ts=Fa(!0,{kind:"query",id:"messengerConversations.' + C + '",typeName:"com.linkedin.bc13",name:"initial-sync-conversations"}),ws=Fa(!0,{kind:"query",id:"messengerMessages.' + B + '",typeName:"com.linkedin.c38c",name:"sync-messages"})';
  let x = bridge();
  assert.deepStrictEqual(x.api.fromScriptText(registry, {}), { conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B });
  // a look-alike entry with a different kind of ID comes first: skipped
  const decoy = 'i(!0,{kind:"query",id:"voyagerMessagingDashMessengerMessages.' + C + '",typeName:"com.x",name:"sync-messages"})' + registry;
  assert.strictEqual(x.api.fromScriptText(decoy, {}).messages, "messengerMessages." + B);
  assert.deepStrictEqual(x.api.fromScriptText("nothing here", {}), {});
  // from requests the page already made
  const entries = [
    { name: "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations." + C + "&variables=(mailboxUrn:urn%3Ali%3Afsd_profile%3AX)" },
    { name: "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations." + A + "&variables=(query:(predicateUnions:List()),count:20)" },
    { name: "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerMessages." + B + "&variables=(conversationUrn:urn%3Ali%3Amsg_conversation%3A1)" },
    { name: "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerMessages." + C + "&variables=%E0%A4%A" },
    { name: "https://static.licdn.com/aero-v1/sc/h/abc" }, {}, null,
  ];
  same(x.api.fromRequests(entries), { conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B });
  // deep lookup reads LinkedIn's scripts, skips pictures and styles, saves what it finds
  x = bridge({ browser: true, entries: [{ name: "https://static.licdn.com/aero-v1/sc/h/pic.png" }, { name: "https://static.licdn.com/aero-v1/sc/h/small" }, { name: "https://static.licdn.com/aero-v1/sc/h/sdk" }, { name: "https://evil.example/sdk" }],
    fetch: (url) => (url.endsWith("/sdk") ? { text: registry } : { text: "var a=1" }) });
  x.sandbox.__LIM_bridge = null;
  const found = await x.log.listeners[0]({ kind: "li-discover" }, { id: "ext@id" });
  same(found, { conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B });
  assert.deepStrictEqual(x.log.fetch.map((f) => f[0]), ["https://static.licdn.com/aero-v1/sc/h/small", "https://static.licdn.com/aero-v1/sc/h/sdk"]);
  assert.strictEqual(x.log.fetch[0][1].credentials, "omit");
  same(x.log.stored.queryIds, found);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log("ok   " + name); }
    catch (e) { failed++; console.log("FAIL " + name + "\n     " + String(e && e.stack || e).split("\n").slice(0, 6).join("\n     ")); }
  }
  console.log(failed ? failed + " of " + tests.length + " failed" : "all " + tests.length + " passed");
  process.exit(failed ? 1 : 0);
})();
