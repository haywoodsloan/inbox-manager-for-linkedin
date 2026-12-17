// Unit tests for the extension's logic (no browser needed): node unit.js
const assert = require("assert");
const vm = require("vm");
const fs = require("fs");
const BASE = require("path").join(__dirname, "..", "src") + "/";
global.window = {};
for (const f of ["query", "macros", "linkedin", "send", "store", "live"]) require(BASE + "app/lib/" + f + ".js");
const { query: Q, macros: M, linkedin: L, send: SEND, store: STORE, live: LIVE } = window.LIM;
window.hashwasm = require(BASE + "app/lib/vendor/argon2.umd.min.js");
require(BASE + "app/lib/vault.js");
require(BASE + "writer.js");
const { vault: V, writer: W } = window.LIM;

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
t("normalize: a received message is named after its sender, as LinkedIn shows it", () => {
  const person = (urn, first, last) => ({ hostIdentityUrn: urn, participantType: { member: { firstName: { text: first }, lastName: { text: last } }, agent: null, custom: null, organization: null } });
  const ana = person("urn:li:fsd_profile:ANA", "Ana", "Ruiz");
  const bo = person("urn:li:fsd_profile:BO", "Bo", "Chen");
  const msg = (o) => L.normMessage(Object.assign({ entityUrn: "m", deliveredAt: 5, body: { text: "hi" } }, o), ME);
  const who = (m) => [m.fromMe, m.senderUrn, m.senderName];
  // A message request's first message comes with a sender and no actor.
  assert.deepStrictEqual(who(msg({ sender: ana })), [false, ana.hostIdentityUrn, "Ana Ruiz"]);
  assert.deepStrictEqual(who(msg({ sender: ana, actor: null })), [false, ana.hostIdentityUrn, "Ana Ruiz"]);
  // LinkedIn names the sender even when someone else acted for them.
  assert.deepStrictEqual(who(msg({ sender: ana, actor: bo })), [false, ana.hostIdentityUrn, "Ana Ruiz"]);
  // A sender with no details falls back to the actor, then to no name (the app looks it up).
  assert.deepStrictEqual(who(msg({ sender: { hostIdentityUrn: ana.hostIdentityUrn }, actor: ana })), [false, ana.hostIdentityUrn, "Ana Ruiz"]);
  assert.deepStrictEqual(who(msg({ sender: { hostIdentityUrn: ana.hostIdentityUrn } })), [false, ana.hostIdentityUrn, ""]);
  const company = { hostIdentityUrn: "urn:li:fsd_company:1", participantType: { organization: { name: { text: "Contoso Careers" } } } };
  assert.strictEqual(msg({ sender: company }).senderName, "Contoso Careers");
});
t("normalize: message kinds, folders, reply switch", () => {
  const msg = (o) => L.normMessage(Object.assign({ entityUrn: "m", deliveredAt: 5, body: { text: "hi" }, sender: { hostIdentityUrn: ME } }, o), ME);
  assert.strictEqual(msg({}).fromMe, true);
  assert.strictEqual(msg({ messageBodyRenderFormat: "SYSTEM" }).system, true);
  assert.strictEqual(msg({ messageBodyRenderFormat: "RECALLED", body: { text: "" } }).recalled, true);
  assert.strictEqual(msg({ messageBodyRenderFormat: "EDITED" }).edited, true);
  assert.strictEqual(msg({ body: null, renderContentFallbackText: "fallback" }).text, "fallback");
  assert.strictEqual(msg({ renderContent: [{ file: {} }, { file: {} }] }).attachments, 2);
  // attached: files, pictures, videos and voice messages; not a GIF, a shared post or a quote
  const rc = [{ file: { name: "a.pdf" } }, { vectorImage: {} }, { video: {} }, { audio: {} }, { externalMedia: {} }, { hostUrnData: {} }, { repliedMessageContent: {} }, { forwardedMessageContent: {} }, null, "x"];
  assert.deepStrictEqual([msg({ renderContent: rc }).attachments, msg({ renderContent: rc }).attached, msg({ renderContent: rc }).files], [10, 4, ["a.pdf"]]);
  assert.deepStrictEqual([msg({}).attachments, msg({}).attached, msg({ renderContent: null }).attached], [0, 0, 0]);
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
t("requests: what changed since the last sync", async () => {
  const conv = (id, o) => Object.assign({ entityUrn: "urn:li:msg_conversation:(" + ME + "," + id + ")", lastActivityAt: 5, categories: ["INBOX", "PRIMARY_INBOX"] }, o);
  const answer = (elements, metadata) => ({ status: 200, text: JSON.stringify({ data: { messengerConversationsBySyncToken: { elements, metadata } } }) });
  // the first time: no token, the newest conversations and a token
  let x = clientWith(() => answer([conv("A")], { newSyncToken: "tok1" }));
  let r = await x.c.changesSince("");
  assert.deepStrictEqual([r.conversations.map((c) => c.folder), r.deleted, r.token], [["focused"], [], "tok1"]);
  assert.strictEqual(x.calls[0].path, "/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.0d5e6781bbee71c3e51c8843c6519f48&variables=(mailboxUrn:" + encodeURIComponent(ME) + ")");
  // then with it: changes in any folder, deleted conversations (not deleted messages), the next token
  x = clientWith(() => answer([conv("A", { read: true }), conv("B", { categories: ["ARCHIVE"], unreadCount: 1, read: false }), { nope: 1 }],
    { newSyncToken: "tok2", deletedUrns: [{ conversation: { entityUrn: "urn:li:msg_conversation:(" + ME + ",C)" } }, { message: { entityUrn: "urn:li:msg_message:(x,y)" } }, "urn:li:msg_conversation:(" + ME + ",D)", { conversation: { entityUrn: "urn:li:other:1" } }, null] }));
  r = await x.c.changesSince("tok,(1)=");
  assert.deepStrictEqual([r.conversations.map((c) => [c.folder, c.unread]), r.deleted.length, r.deleted[0].endsWith(",C)"), r.token], [[["focused", 0], ["archived", 1]], 2, true, "tok2"]);
  assert.strictEqual(x.calls[0].path, "/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.74c17e85611b60b7ba2700481151a316&variables=(mailboxUrn:" + encodeURIComponent(ME) + ",syncToken:tok%2C%281%29%3D)");
  // an answer without a token, or a rejected query, fails at once without looking up newer query versions
  let refreshes = 0;
  const opts = { refreshQueryIds: async () => { refreshes++; return { conversationsSinceToken: "messengerConversations." + "e".repeat(32) }; } };
  assert.strictEqual(await codeOf(clientWith(() => answer([conv("A")], {}), opts).c.changesSince("t")), "api-changed");
  assert.strictEqual(await codeOf(clientWith(() => answer(null, { newSyncToken: "t2" }), opts).c.changesSince("t")), "api-changed");
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 400, text: "{}" }), opts).c.changesSince("t")), "api-changed");
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 500, text: "" }), opts).c.changesSince("t")), "http");
  assert.strictEqual(refreshes, 0);
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 429, text: "" })).c.changesSince("t")), "rate-limited");
  assert.strictEqual(await codeOf(L.createClient(async () => answer([], { newSyncToken: "t" })).changesSince("")), "no-me");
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
  const r = await SEND.runBatch(items, "hi", { gapMs: 1000, wobbleMs: 0, sleep: async (ms) => { slept += ms; }, send: async (it, text, o) => { calls.push([it.urn, text, o.originToken, o.dedupe]); return { at: 5 }; } });
  assert.deepStrictEqual(calls, [["c0", "hi", "tok0", false], ["c1", "hi", "tok1", false], ["c2", "hi", "tok2", false], ["c3", "hi", "tok3", false]]);
  assert.strictEqual(slept, 3000, "pause after every send except the last");
  assert.deepStrictEqual([r.sent, r.failed, r.unknown, r.notSent, r.halted], [4, 0, 0, 0, ""]);
  // running it again sends nothing
  await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async () => { throw new Error("must not be called"); } });
});
t("batch: a refusal for one conversation does not stop the rest", async () => {
  const items = batch(3);
  let n = 0;
  const r = await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it) => { n++; if (it.urn === "c1") throw err("refused"); return { at: 1 }; } });
  assert.deepStrictEqual([items.map((i) => i.state), n, r.halted], [["sent", "failed", "sent"], 3, ""]);
});
t("batch: account-wide problems stop the batch", async () => {
  for (const code of SEND.STOPS_BATCH) {
    const items = batch(4);
    let n = 0;
    const r = await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async () => { n++; if (n === 2) throw err(code); return { at: 1 }; } });
    assert.strictEqual(n, 2, code);
    assert.deepStrictEqual(items.map((i) => i.state), ["sent", code === "unconfirmed" ? "unknown" : "failed", "not-sent", "not-sent"], code);
    assert.strictEqual(r.halted, code);
  }
});
t("batch: Stop takes effect during the pause", async () => {
  const items = batch(5);
  let n = 0, stop = false, slept = 0;
  const r = await SEND.runBatch(items, "hi", { gapMs: 10000, wobbleMs: 0, shouldStop: () => stop, sleep: async (ms) => { slept += ms; if (slept >= 500) stop = true; }, send: async () => { n++; return { at: 1 }; } });
  assert.strictEqual(n, 1);
  assert.ok(slept <= 750, "stopped waiting after " + slept + "ms");
  assert.deepStrictEqual([items.map((i) => i.state), r.stopped], [["sent", "not-sent", "not-sent", "not-sent", "not-sent"], true]);
});
t("batch: sending the rest reuses each message's ID and never touches sent or unconfirmed ones", async () => {
  const items = batch(5);
  let n = 0;
  await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it) => { n++; if (it.urn === "c1") throw err("refused"); if (it.urn === "c2") throw err("unconfirmed"); return { at: 1 }; } });
  assert.deepStrictEqual(items.map((i) => i.state), ["sent", "failed", "unknown", "not-sent", "not-sent"]);
  assert.strictEqual(SEND.requeue(items), 3);
  assert.deepStrictEqual(items.map((i) => i.state), ["sent", "waiting", "unknown", "waiting", "waiting"]);
  const calls = [];
  await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it, text, o) => { calls.push([it.urn, o.originToken, o.dedupe]); return { at: 2 }; } });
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
  // MAX_BATCH is temporarily 500 for tests by hand (since 2026-12-14); it goes back to 10 after.
  assert.ok(SEND.MAX_BATCH <= 500 && SEND.GAP_MS >= 5000);
  // Sloan's pace (2026-12-17): 5 to 8 seconds between messages, picked at random each time.
  assert.deepStrictEqual([SEND.GAP_MS, SEND.WOBBLE_MS], [5000, 3000]);
});
t("pause: a random 5 to 8 seconds, picked afresh for every message", async () => {
  assert.strictEqual(SEND.pickGap(null, 0), 5000);
  assert.strictEqual(SEND.pickGap(null, 0.5), 6500);
  assert.strictEqual(SEND.pickGap(null, 0.999999), 8000);
  assert.strictEqual(SEND.pickGap({ gapMs: 100, wobbleMs: 50 }, 0.2), 110);
  assert.strictEqual(SEND.pickGap({ gapMs: 100, wobbleMs: 50, random: () => 1.5 }), 150, "kept in range");
  assert.strictEqual(SEND.pickGap({ gapMs: 100, wobbleMs: 50, random: () => -1 }), 100, "kept in range");
  const many = Array.from({ length: 2000 }, () => SEND.pickGap());
  assert.ok(many.every((g) => g >= 5000 && g <= 8000), "always between 5 and 8 seconds");
  assert.ok(Math.min(...many) < 5300 && Math.max(...many) > 7700, "spread over the whole range");
  assert.ok(new Set(many).size > 500, "not the same pause each time");
  assert.strictEqual(SEND.gapText(), "5 to 8 seconds");
  assert.strictEqual(SEND.averageGap(), 6500);
  const saved = [SEND.GAP_MS, SEND.WOBBLE_MS];
  try {
    SEND.WOBBLE_MS = 0;
    assert.strictEqual(SEND.gapText(), "5 seconds");
    SEND.GAP_MS = 1000;
    assert.strictEqual(SEND.gapText(), "1 second");
  } finally {
    [SEND.GAP_MS, SEND.WOBBLE_MS] = saved;
  }
  // a batch on its own: each pause gets its own random part
  const rolls = [0, 0.5, 1];
  const pauses = [];
  await SEND.runBatch(batch(4), "hi", { gapMs: 1000, wobbleMs: 600, random: () => rolls.shift(), sleep: async (ms) => { pauses[pauses.length - 1] += ms; }, send: async () => { pauses.push(0); return { at: 1 }; } });
  assert.deepStrictEqual(pauses, [1000, 1300, 1600, 0], "a pause after every send except the last");
});
t("pacer: the gap after each message gets its own random part", async () => {
  const rolls = [0, 1, 0.5];
  let clock = 0;
  const pacer = SEND.createPacer({ gapMs: 100, wobbleMs: 60, random: () => rolls.shift(), now: () => clock, sleep: async (ms) => { clock += ms; }, step: 1 });
  const at = [];
  await SEND.runBatch(named("w", 4), "x", { pacer, send: async () => { at.push(clock); return { at: 1 }; } });
  assert.deepStrictEqual(at, [0, 100, 260, 390]);
  // without a random part, the gap is flat
  clock = 0;
  const flat = SEND.createPacer({ gapMs: 100, wobbleMs: 0, now: () => clock, sleep: async (ms) => { clock += ms; }, step: 1 });
  const at2 = [];
  await SEND.runBatch(named("f", 3), "x", { pacer: flat, send: async () => { at2.push(clock); return { at: 1 }; } });
  assert.deepStrictEqual(at2, [0, 100, 200]);
});

// ---------------------------------------------------------------- background tasks: taking turns
function named(prefix, n) {
  let k = 0;
  return SEND.createItems(Array.from({ length: n }, (_, i) => ({ urn: prefix + i, name: prefix.toUpperCase() + i })), () => prefix + "tok" + k++);
}
t("pacer: two batches take turns, one message per gap in all, the first at once", async () => {
  const pacer = SEND.createPacer({ gapMs: 60, wobbleMs: 0, step: 5 });
  const a = named("a", 3), b = named("b", 3);
  const log = [];
  const send = async (it) => { log.push([it.urn, Date.now()]); return { at: 1 }; };
  const t0 = Date.now();
  const [ra, rb] = await Promise.all([SEND.runBatch(a, "x", { pacer, send }), SEND.runBatch(b, "y", { pacer, send })]);
  assert.deepStrictEqual(log.map((x) => x[0]), ["a0", "b0", "a1", "b1", "a2", "b2"]);
  assert.ok(log[0][1] - t0 < 40, "the first message goes at once");
  for (let i = 1; i < log.length; i++) assert.ok(log[i][1] - log[i - 1][1] >= 55, "gap " + i + ": " + (log[i][1] - log[i - 1][1]) + "ms");
  assert.deepStrictEqual([ra.sent, rb.sent, pacer.held, pacer.waiting], [3, 3, false, 0]);
});
t("pacer: a batch that starts later waits for the gap after the last message", async () => {
  const pacer = SEND.createPacer({ gapMs: 80, wobbleMs: 0, step: 5 });
  const log = [];
  const send = async (it) => { log.push([it.urn, Date.now()]); return { at: 1 }; };
  await SEND.runBatch(named("a", 1), "x", { pacer, send });
  await SEND.runBatch(named("b", 1), "y", { pacer, send });
  assert.ok(log[1][1] - log[0][1] >= 75, (log[1][1] - log[0][1]) + "ms");
});
t("pacer: a batch stopped while it waits leaves the line, and the other keeps its pace", async () => {
  const pacer = SEND.createPacer({ gapMs: 50, wobbleMs: 0, step: 5 });
  const a = named("a", 3), b = named("b", 3);
  let stopB = false;
  const log = [];
  const send = async (it) => { log.push(it.urn); if (it.urn === "a0") stopB = true; return { at: 1 }; };
  const [ra, rb] = await Promise.all([SEND.runBatch(a, "x", { pacer, send }), SEND.runBatch(b, "y", { pacer, send, shouldStop: () => stopB })]);
  assert.deepStrictEqual(log, ["a0", "a1", "a2"]);
  assert.deepStrictEqual([ra.sent, rb.notSent, rb.stopped, b.map((i) => i.state)], [3, 3, true, ["not-sent", "not-sent", "not-sent"]]);
  assert.deepStrictEqual([pacer.held, pacer.waiting], [false, 0]);
  // turn() itself: false once shouldStop is true, and the line is left
  const p2 = SEND.createPacer({ gapMs: 1000, wobbleMs: 0, step: 5 });
  assert.strictEqual(await p2.turn(), true);
  let stop = false;
  setTimeout(() => { stop = true; }, 30);
  assert.strictEqual(await p2.turn(() => stop), false);
  assert.strictEqual(p2.waiting, 0);
  p2.done();
});
t("pacer: a batch halted by a problem frees the line for the others", async () => {
  const pacer = SEND.createPacer({ gapMs: 30, wobbleMs: 0, step: 5 });
  const a = named("a", 3), b = named("b", 3);
  const log = [];
  const send = async (it) => { log.push(it.urn); if (it.urn === "a0") throw err("rate-limited"); return { at: 1 }; };
  const [ra, rb] = await Promise.all([SEND.runBatch(a, "x", { pacer, send }), SEND.runBatch(b, "y", { pacer, send })]);
  assert.deepStrictEqual([ra.halted, a.map((i) => i.state)], ["rate-limited", ["failed", "not-sent", "not-sent"]]);
  assert.deepStrictEqual([log, rb.sent], [["a0", "b0", "b1", "b2"], 3]);
});
t("batch: skip() fails an entry without sending it, and takes no time off the pace", async () => {
  const pacer = SEND.createPacer({ gapMs: 100, wobbleMs: 0, step: 5 });
  const items = named("c", 3);
  const at = [];
  const t0 = Date.now();
  const r = await SEND.runBatch(items, "x", {
    pacer,
    skip: (it) => (it.urn === "c1" ? err("gone") : null),
    send: async (it) => { at.push([it.urn, Date.now() - t0]); return { at: 1 }; },
  });
  assert.deepStrictEqual(items.map((i) => [i.state, i.code, i.attempts]), [["sent", "", 1], ["failed", "gone", 0], ["sent", "", 1]]);
  assert.deepStrictEqual(at.map((x) => x[0]), ["c0", "c2"]);
  assert.ok(at[1][1] < 180, "c2 went one gap after c0, not two: " + at[1][1] + "ms");
  assert.deepStrictEqual([r.sent, r.failed, r.halted], [2, 1, ""]);
  // a skipped entry can be put back in line and sent later
  assert.strictEqual(SEND.requeue(items), 1);
  await SEND.runBatch(items, "x", { pacer, send: async () => ({ at: 2 }) });
  assert.deepStrictEqual(items.map((i) => i.state), ["sent", "sent", "sent"]);
});
t("tasks: where a started batch stands", () => {
  const items = (states) => states.map((state) => ({ state }));
  const st = (o) => SEND.taskStatus(Object.assign({ items: items(["sent", "waiting"]) }, o)).state;
  assert.strictEqual(st({ running: true }), "sending");
  assert.strictEqual(st({ running: true, stop: true }), "stopping");
  assert.strictEqual(st({ running: true, haltNow: { code: "rate-limited" } }), "stopping");
  assert.strictEqual(st({ halt: { code: "rate-limited" } }), "halted");
  assert.strictEqual(st({ stopped: true }), "stopped");
  assert.strictEqual(SEND.taskStatus({ items: items(["sent", "failed"]) }).state, "issues");
  assert.strictEqual(SEND.taskStatus({ items: items(["sent", "unknown"]) }).state, "issues");
  assert.strictEqual(SEND.taskStatus({ items: items(["sent", "not-sent"]) }).state, "issues");
  const done = SEND.taskStatus({ items: items(["sent", "sent"]) });
  assert.deepStrictEqual([done.state, done.sum.sent], ["done", 2]);
  for (const code of SEND.STOPS_ALL) assert.ok(SEND.HALT_REASON[code], code);
});
t("tasks: time left counts the turns the other running batches take", () => {
  assert.strictEqual(SEND.timeLeft([5], 0, 1000), 5000);
  assert.strictEqual(SEND.timeLeft([3, 10], 0, 1000), 6000, "3 of its own and 3 of the other's in between");
  assert.strictEqual(SEND.timeLeft([3, 10], 1, 1000), 13000);
  assert.strictEqual(SEND.timeLeft([0, 10], 0, 1000), 0);
  assert.strictEqual(SEND.timeLeft([2, 2, 2], 2, 1000), 6000);
  assert.strictEqual(SEND.timeLeft([4], 0), 4 * 6500, "the average pause by default");
});
t("background page: an update waits while the Inbox Manager is sending", () => {
  const listeners = { connect: [], update: [] };
  let reloads = 0;
  const port = (name) => {
    const p = { name, gone: [], onDisconnect: { addListener: (fn) => p.gone.push(fn) } };
    listeners.connect.forEach((fn) => fn(p));
    return { close: () => p.gone.forEach((fn) => fn()) };
  };
  const browser = {
    runtime: {
      getURL: (x) => "moz-extension://id/" + x,
      reload: () => { reloads++; },
      onConnect: { addListener: (fn) => listeners.connect.push(fn) },
      onUpdateAvailable: { addListener: (fn) => listeners.update.push(fn) },
    },
    browserAction: { onClicked: { addListener: () => {} } },
  };
  const sandbox = { browser, LIM: { writer: { forgetIdleKey: async () => {} } }, setInterval: () => 0, console };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(BASE + "background.js", "utf8"), sandbox, { filename: BASE + "background.js" });
  const hold = sandbox.LIM.updateHold;
  // nothing sending: the update is applied at once
  listeners.update.forEach((fn) => fn({ version: "9.9.9" }));
  assert.strictEqual(reloads, 1);
  // sending: it waits for the last "sending" port to close; other ports don't count
  reloads = 0;
  const a = port("sending"), b = port("sending"), other = port("something-else");
  assert.strictEqual(hold.holders, 2);
  listeners.update.forEach((fn) => fn({ version: "9.9.9" }));
  assert.strictEqual(reloads, 0);
  other.close();
  a.close();
  assert.strictEqual(reloads, 0, "one page still sending");
  b.close();
  assert.strictEqual(reloads, 1);
});
t("background page: a page that stops sending with no update waiting changes nothing", () => {
  const listeners = { connect: [], update: [] };
  let reloads = 0;
  const browser = {
    runtime: { getURL: (x) => x, reload: () => { reloads++; }, onConnect: { addListener: (fn) => listeners.connect.push(fn) }, onUpdateAvailable: { addListener: (fn) => listeners.update.push(fn) } },
    browserAction: { onClicked: { addListener: () => {} } },
  };
  const sandbox = { browser, LIM: { writer: { forgetIdleKey: async () => {} } }, setInterval: () => 0, console };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(BASE + "background.js", "utf8"), sandbox, { filename: BASE + "background.js" });
  const p = { name: "sending", gone: [], onDisconnect: { addListener: (fn) => p.gone.push(fn) } };
  listeners.connect.forEach((fn) => fn(p));
  p.gone.forEach((fn) => fn());
  assert.deepStrictEqual([reloads, sandbox.LIM.updateHold.holders, sandbox.LIM.updateHold.pending], [0, 0, false]);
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
// ---------------------------------------------------------------- your connections, for the To box
const CONN_PATH = (start) => "/voyager/api/relationships/dash/connections?decorationId=com.linkedin.voyager.dash.deco.web.mynetwork.ConnectionListWithProfile-16&count=40&q=search&sortType=RECENTLY_ADDED&start=" + start;
// LinkedIn's answer for a page of connections: [id, first, last, connected at] each.
const connRes = (rows, extra) => ({ status: 200, text: JSON.stringify({
  data: { entityUrn: "x", paging: { count: 40, start: 0, links: [] }, "*elements": rows.map((r) => "urn:li:fsd_connection:" + r[0]), $type: "com.linkedin.restli.common.CollectionResponse" },
  included: rows.flatMap((r) => [
    { $type: "com.linkedin.voyager.dash.relationships.Connection", entityUrn: "urn:li:fsd_connection:" + r[0], connectedMember: "urn:li:fsd_profile:" + r[0], "*connectedMemberResolutionResult": "urn:li:fsd_profile:" + r[0], createdAt: r[3] },
    { $type: "com.linkedin.voyager.dash.identity.profile.Profile", entityUrn: "urn:li:fsd_profile:" + r[0], firstName: r[1], lastName: r[2], headline: "Writer " + r[0], publicIdentifier: r[0].toLowerCase(), memorialized: false },
  ]).concat(extra || []),
}) });
t("connections: one connection as stored here", () => {
  const conn = (urn, at) => ({ connectedMember: urn, createdAt: at });
  assert.deepStrictEqual(L.normConnection(conn("urn:li:fsd_profile:A1", 5), { firstName: "Ana", lastName: "Ruiz", headline: "Writer", publicIdentifier: "ana-ruiz" }),
    { urn: "urn:li:fsd_profile:A1", first: "Ana", last: "Ruiz", name: "Ana Ruiz", headline: "Writer", profileUrl: "https://www.linkedin.com/in/ana-ruiz", connectedAt: 5 });
  // the older { text } form of names works too; a missing profile still gives a usable entry
  assert.strictEqual(L.normConnection(conn("urn:li:fsd_profile:A1"), { firstName: { text: "José" }, lastName: { text: "García" } }).name, "José García");
  assert.deepStrictEqual(L.normConnection(conn("urn:li:fsd_profile:A1"), null), { urn: "urn:li:fsd_profile:A1", first: "", last: "", name: "LinkedIn member", headline: "", profileUrl: null, connectedAt: 0 });
  // a profile name that is not a plain /in/ name is kept inside the link
  assert.strictEqual(L.normConnection(conn("urn:li:fsd_profile:A1"), { publicIdentifier: "../../x?y=1" }).profileUrl, "https://www.linkedin.com/in/..%2F..%2Fx%3Fy%3D1");
  for (const bad of [null, {}, conn(""), conn("urn:li:fsd_company:1"), conn("urn:li:fsd_profile:A B"), conn({ x: 1 })]) assert.strictEqual(L.normConnection(bad, {}), null, JSON.stringify(bad));
  assert.strictEqual(L.normConnection(conn("urn:li:fsd_profile:A1"), { memorialized: true, firstName: "In", lastName: "Memoriam" }), null, "a memorialized profile cannot be messaged");
});
t("connections: a page is read the way the My Network page lists them", async () => {
  const x = clientWith(() => connRes([["A1", "Ana", "Ruiz", 30], ["ME000", "Sloan", "Haywood", 20], ["B2", "Bo", "Chen", 10]], [{ $type: "com.linkedin.voyager.dash.relationships.Connection", entityUrn: "urn:li:fsd_connection:ORPHAN" }]));
  const p = await x.c.listConnectionsPage();
  assert.deepStrictEqual(x.calls.map((c) => [c.path, c.method, c.accept]), [[CONN_PATH(0), undefined, "application/vnd.linkedin.normalized+json+2.1"]]);
  assert.deepStrictEqual([p.received, p.connections.map((c) => c.name)], [3, ["Ana Ruiz", "Bo Chen"]], "your own profile is never a connection");
  await x.c.listConnectionsPage({ start: 80, count: 1000 });
  assert.ok(x.calls[1].path.endsWith("&count=100&q=search&sortType=RECENTLY_ADDED&start=80"), x.calls[1].path);
  // an answer of another shape: a clear error that does not stop a sync
  for (const res of [{ status: 200, text: "{}" }, { status: 200, text: JSON.stringify({ data: { elements: [] } }) }]) {
    const e = await clientWith(() => res).c.listConnectionsPage().catch((err) => err);
    assert.strictEqual(e.code, "connections-changed");
    assert.ok(/To box/.test(e.message), e.message);
  }
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 404, text: "{}" })).c.listConnectionsPage()), "http");
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 429, text: "" })).c.listConnectionsPage()), "rate-limited");
  const noMe = L.createClient(async () => connRes([]));
  assert.strictEqual(await codeOf(noMe.listConnectionsPage()), "no-me");
});
t("connections: the walk pages to the end, or stops at the last sync", async () => {
  const all = Array.from({ length: 95 }, (_, i) => ["P" + i, "Person", "N" + i, 1000 - i]);
  const lister = (list) => (req) => { const start = Number(req.path.split("start=")[1]); return connRes(list.slice(start, start + 40)); };
  let x = clientWith(lister(all));
  const pages = [];
  let r = await x.c.walkConnections({ delayMs: 0, onPage: (list, info) => pages.push([list.length, info.total]) });
  assert.deepStrictEqual([r.ended, r.total, r.pages, r.stopped], [true, 95, 4, false]);
  assert.deepStrictEqual(pages, [[40, 40], [40, 80], [15, 95], [0, 95]]);
  assert.deepStrictEqual(x.calls.map((c) => Number(c.path.split("start=")[1])), [0, 40, 80, 95]);
  // a sync: stops on the page that reaches a connection older than the last sync
  x = clientWith(lister(all));
  r = await x.c.walkConnections({ delayMs: 0, stopBefore: 1000 - 50 });
  assert.deepStrictEqual([r.ended, r.pages, r.total], [false, 2, 80]);
  // LinkedIn sends the same page again and again: stop, without calling it the end
  x = clientWith(() => connRes(all.slice(0, 40)));
  r = await x.c.walkConnections({ delayMs: 0 });
  assert.deepStrictEqual([r.ended, r.pages, r.total], [false, 2, 40]);
  // LinkedIn returns fewer than asked for: keep going until it returns none
  x = clientWith((req) => { const start = Number(req.path.split("start=")[1]); return connRes(all.slice(start, Math.min(start + 10, 25))); });
  r = await x.c.walkConnections({ delayMs: 0 });
  assert.deepStrictEqual([r.ended, r.total, x.calls.map((c) => Number(c.path.split("start=")[1]))], [true, 25, [0, 10, 20, 25]]);
  // entries left out (memorialized) still move the walk on
  x = clientWith((req) => (req.path.endsWith("start=0") ? { status: 200, text: JSON.stringify({ data: { "*elements": ["urn:li:fsd_connection:M"] }, included: [{ entityUrn: "urn:li:fsd_connection:M", connectedMember: "urn:li:fsd_profile:M", createdAt: 1 }, { entityUrn: "urn:li:fsd_profile:M", memorialized: true }] }) } : connRes([])));
  r = await x.c.walkConnections({ delayMs: 0 });
  assert.deepStrictEqual([r.ended, r.total, x.calls.length], [true, 0, 2]);
  // Stop
  let n = 0;
  x = clientWith(lister(all));
  r = await x.c.walkConnections({ delayMs: 0, shouldStop: () => n++ >= 1 });
  assert.deepStrictEqual([r.stopped, r.ended, r.pages], [true, false, 1]);
});
t("connections: a connection picked in the To box is checked with LinkedIn's message option only", async () => {
  const ANA = { urn: "urn:li:fsd_profile:A1", first: "Ana", last: "Ruiz", name: "Ana Ruiz", headline: "Writer", profileUrl: "https://www.linkedin.com/in/ana-ruiz", connectedAt: 5 };
  let x = clientWith(() => composeRes("CONNECTION_MESSAGE"));
  let r = await x.c.resolveMember(ANA);
  assert.deepStrictEqual([r.urn, r.name, r.headline, r.profileUrl, r.kind, r.conversationUrn], [ANA.urn, "Ana Ruiz", "Writer", ANA.profileUrl, "new", null]);
  assert.deepStrictEqual(x.calls.map((c) => c.path), [COMPOSE("A1")]);
  // LinkedIn knows a conversation that is not stored here
  x = clientWith(() => composeRes("CONNECTION_MESSAGE", "urn:li:fsd_conversation:2-old"));
  assert.deepStrictEqual([(r = await x.c.resolveMember(ANA)).kind, r.conversationUrn], ["conversation", "urn:li:msg_conversation:(" + ME + ",2-old)"]);
  // no longer a connection
  x = clientWith(() => composeRes("PREMIUM_INMAIL"));
  assert.strictEqual((await x.c.resolveMember(ANA)).kind, "inmail");
  // stored data is not trusted for links
  x = clientWith(() => composeRes("CONNECTION_MESSAGE"));
  assert.strictEqual((await x.c.resolveMember(Object.assign({}, ANA, { profileUrl: "javascript:alert(1)", name: "" }))).profileUrl, null);
  assert.strictEqual((await x.c.resolveMember(Object.assign({}, ANA, { name: "" }))).name, "Ana Ruiz");
  // odd entries never reach LinkedIn; your own profile needs no request
  for (const bad of [null, {}, { urn: "urn:li:fsd_company:1" }, { urn: "urn:li:fsd_profile:A B" }]) assert.strictEqual(await codeOf(x.c.resolveMember(bad)), "not-found", JSON.stringify(bad));
  const before = x.calls.length;
  assert.strictEqual((await x.c.resolveMember({ urn: ME, name: "Sloan" })).kind, "blocked");
  assert.strictEqual(x.calls.length, before);
  assert.strictEqual(await codeOf(clientWith(() => ({ status: 429, text: "" })).c.resolveMember(ANA)), "rate-limited");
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
  await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it) => { seen.push(it.isNew ? it.recipientUrn : it.urn); return { at: 1 }; } });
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
  const res = await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it, text, o) => { seen.push([it.urn || it.recipientUrn, it.requestContextUrn, o.originToken, o.dedupe]); return { at: 1 }; } });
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
  const res2 = await SEND.runBatch(again, "hi", { gapMs: 0, wobbleMs: 0, send: async (it) => {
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
  await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it) => {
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

t("store: connections are kept; a bad connections sync record is dropped", async () => {
  const area = STORE.memoryArea({ connections: { "urn:li:fsd_profile:A1": { urn: "urn:li:fsd_profile:A1", name: "Ana" } }, sync: { lastSyncAt: 5, folders: {}, connections: "x" } });
  const d = await STORE.createStore(area).load();
  assert.deepStrictEqual([Object.keys(d.connections), d.sync.connections], [["urn:li:fsd_profile:A1"], undefined]);
  const d2 = await STORE.createStore(STORE.memoryArea({ connections: ["x"], sync: { lastSyncAt: 5, folders: {}, connections: { lastSyncAt: 4, count: 1 } } })).load();
  assert.deepStrictEqual([d2.connections, d2.sync.connections], [{}, { lastSyncAt: 4, count: 1 }]);
});

t("store: automatic sync settings default to on, every minute", async () => {
  const d = await STORE.createStore(STORE.memoryArea({})).load();
  assert.deepStrictEqual([d.prefs.syncOnOpen, d.prefs.checkMinutes], [true, 1]);
  const d2 = await STORE.createStore(STORE.memoryArea({ prefs: { syncOnOpen: false, checkMinutes: 0 } })).load();
  assert.deepStrictEqual([d2.prefs.syncOnOpen, d2.prefs.checkMinutes], [false, 0]);
});

// ---------------------------------------------------------------- keeping up while the page is open (live.js)
const liveConv = (id, at, o) => Object.assign({ urn: "urn:li:msg_conversation:(" + ME + "," + id + ")", lastActivityAt: at, unread: 0, read: true, categories: ["INBOX", "PRIMARY_INBOX"], folder: "focused", last: { urn: "m-" + id + "-" + at, text: "hi" }, participants: [{ name: "Ana", photo: "https://media.licdn.com/a?e=1" }] }, o || {});
const byUrn = (list) => Object.fromEntries(list.map((c) => [c.urn, c]));

t("live: how often to look, and the account a conversation belongs to", () => {
  assert.deepStrictEqual([LIVE.checkMinutes({}), LIVE.checkMinutes({ checkMinutes: 5 }), LIVE.checkMinutes({ checkMinutes: 0 }), LIVE.checkMinutes({ checkMinutes: 3 }), LIVE.checkMinutes({ checkMinutes: "1" }), LIVE.checkMinutes(null)], [1, 5, 0, 1, 1, 1]);
  assert.deepStrictEqual([LIVE.checkGap({ checkMinutes: 1 }, false), LIVE.checkGap({ checkMinutes: 1 }, true), LIVE.checkGap({ checkMinutes: 15 }, true), LIVE.checkGap({ checkMinutes: 0 }, false)], [60000, 300000, 900000, 0]);
  assert.strictEqual(LIVE.mailboxOf(CONV), ME);
  assert.deepStrictEqual([LIVE.mailboxOf("urn:li:msg_conversation:2-abc"), LIVE.mailboxOf(null), LIVE.mailboxOf(5)], [null, null, null]);
  assert.ok(LIVE.CHECK_FOLDERS.every((f) => L.FOLDER_BY_ID[f]) && !LIVE.CHECK_FOLDERS.includes("archived") && !LIVE.CHECK_FOLDERS.includes("spam"));
});

t("live: a look keeps new and changed conversations, and knows when a page is not enough", () => {
  const now = 10 * 86400000;
  const a = liveConv("A", now - 1000), b = liveConv("B", now - 2000), c = liveConv("C", now - 3000);
  const stored = byUrn([a, b, c]);
  // Nothing new: the page reaches known conversations, so it is complete even with more pages.
  let r = LIVE.compare(stored, [liveConv("A", now - 1000), liveConv("B", now - 2000)], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.length, r.complete, r.foreign], [0, true, false]);
  // A picture link that changed is not a change.
  r = LIVE.compare(stored, [liveConv("A", now - 1000, { participants: [{ name: "Ana", photo: "https://media.licdn.com/a?e=2" }] })], { hasMore: true, me: ME, now });
  assert.strictEqual(r.changed.length, 0);
  // A new message, a new conversation, and one read on LinkedIn.
  const a2 = liveConv("A", now - 10, { unread: 1, read: false });
  const d = liveConv("D", now - 20);
  const b2 = liveConv("B", now - 2000, { unread: 0, read: true });
  stored[b.urn] = Object.assign({}, b, { unread: 1, read: false });
  r = LIVE.compare(stored, [a2, d, b2, liveConv("C", now - 3000)], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.map((x) => x.urn), r.complete], [[a2.urn, d.urn, b2.urn], true]);
  // Every conversation on the page is new or newer, and LinkedIn has more: a sync reads the rest.
  r = LIVE.compare(stored, [a2, d], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.length, r.complete], [2, false]);
  // ... unless that was the whole folder.
  assert.strictEqual(LIVE.compare(stored, [a2, d], { hasMore: false, me: ME, now }).complete, true);
  assert.strictEqual(LIVE.compare(stored, [], { hasMore: false, me: ME, now }).complete, true);
  // Moved to another folder on LinkedIn.
  r = LIVE.compare(stored, [liveConv("C", now - 3000, { categories: ["ARCHIVE"], folder: "archived" })], { hasMore: true, me: ME, now });
  assert.strictEqual(r.changed.length, 1);
});

t("live: a conversation archived here moments ago is left alone until LinkedIn's list shows it", () => {
  const now = 10 * 86400000;
  const archivedHere = liveConv("A", now - 5000, { categories: ["ARCHIVE"], folder: "archived", local: now - 60000, archivedFrom: "focused" });
  const stored = byUrn([archivedHere]);
  const lagging = liveConv("A", now - 5000);
  let r = LIVE.compare(stored, [lagging], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.length, r.complete], [0, true]);
  // Ten minutes on, LinkedIn's word counts again.
  r = LIVE.compare(stored, [lagging], { hasMore: true, me: ME, now: now + LIVE.LOCAL_GRACE_MS });
  assert.strictEqual(r.changed.length, 1);
  // A new message counts at once: LinkedIn moves a conversation with a reply back to the inbox.
  r = LIVE.compare(stored, [liveConv("A", now - 100)], { hasMore: true, me: ME, now });
  assert.strictEqual(r.changed.length, 1);
});

t("live: a conversation read here moments ago stays read until LinkedIn's list shows it", () => {
  const now = 10 * 86400000;
  const readHere = liveConv("A", now - 5000, { unread: 0, read: true, readHere: now - 60000 });
  const stored = byUrn([readHere]);
  const lagging = liveConv("A", now - 5000, { unread: 1, read: false });
  // A copy that still says unread is kept read; the stored one is left as it is.
  const kept = LIVE.keepRead(readHere, lagging, now);
  assert.deepStrictEqual([kept.unread, kept.read, kept.readHere, lagging.unread], [0, true, readHere.readHere, 1]);
  let r = LIVE.compare(stored, [lagging], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.length, r.complete], [0, true]);
  // Something else that changed is kept, read.
  r = LIVE.compare(stored, [liveConv("A", now - 5000, { unread: 1, read: false, categories: ["ARCHIVE"], folder: "archived" })], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.length, r.changed[0].folder, r.changed[0].unread, r.changed[0].read], [1, "archived", 0, true]);
  // Ten minutes on, LinkedIn's word counts again.
  assert.strictEqual(LIVE.keepRead(readHere, lagging, now - 60000 + LIVE.LOCAL_GRACE_MS), lagging);
  assert.strictEqual(LIVE.compare(stored, [lagging], { hasMore: true, me: ME, now: now - 60000 + LIVE.LOCAL_GRACE_MS }).changed.length, 1);
  // A new message is unread at once.
  const newer = liveConv("A", now - 100, { unread: 1, read: false });
  assert.strictEqual(LIVE.keepRead(readHere, newer, now), newer);
  r = LIVE.compare(stored, [newer], { hasMore: true, me: ME, now });
  assert.deepStrictEqual([r.changed.length, r.changed[0].unread], [1, 1]);
  // Nothing to keep: not read here, nothing stored, or LinkedIn says read too.
  const plain = liveConv("A", now - 5000);
  assert.strictEqual(LIVE.keepRead(plain, lagging, now), lagging);
  assert.strictEqual(LIVE.keepRead(undefined, lagging, now), lagging);
  assert.strictEqual(LIVE.keepRead(readHere, plain, now), plain);
  assert.strictEqual(LIVE.keepRead(readHere, null, now), null);
  assert.strictEqual(LIVE.keepRead(Object.assign({}, readHere, { readHere: Date.now() }), lagging).read, true, "now is the default");
});

t("live: conversations of another account are never kept", () => {
  const now = 10 * 86400000;
  const other = liveConv("X", now - 10, { urn: "urn:li:msg_conversation:(urn:li:fsd_profile:OTHER9,2-X)" });
  const mine = liveConv("Y", now - 20);
  const r = LIVE.compare({}, [other, mine, null, {}], { hasMore: false, me: ME, now });
  assert.deepStrictEqual([r.foreign, r.changed.map((x) => x.urn)], [true, [mine.urn]]);
  // Without a known account nothing is foreign.
  assert.strictEqual(LIVE.compare({}, [other], {}).foreign, false);
});

// ---------------------------------------------------------------- archiving and deleting conversations
const CONVS_PATH = "/voyager/api/voyagerMessagingDashMessengerConversations";
const MINE = (id) => "urn:li:msg_conversation:(" + ME + "," + id + ")";
t("archive: categories change the way LinkedIn changes them", () => {
  // seen on LinkedIn: archiving drops INBOX and PRIMARY_INBOX, keeps INMAIL; moving back gives the inbox ones back
  assert.deepStrictEqual(L.archivedCategories(["INBOX", "PRIMARY_INBOX"], true), ["ARCHIVE"]);
  assert.deepStrictEqual(L.archivedCategories(["INBOX", "SECONDARY_INBOX", "INMAIL"], true), ["ARCHIVE", "INMAIL"]);
  assert.deepStrictEqual(L.archivedCategories(["ARCHIVE"], false), ["INBOX", "PRIMARY_INBOX"]);
  assert.deepStrictEqual(L.archivedCategories(["ARCHIVE", "INMAIL"], false, "other"), ["INBOX", "SECONDARY_INBOX", "INMAIL"]);
  assert.deepStrictEqual(L.archivedCategories(null, true), ["ARCHIVE"]);
  assert.deepStrictEqual(L.archivedCategories(["ARCHIVE", 5, "ARCHIVE"], true), ["ARCHIVE"]);
  assert.deepStrictEqual([["ARCHIVE"], ["ARCHIVE", "INMAIL"], ["INBOX", "PRIMARY_INBOX"], ["INBOX", "SECONDARY_INBOX"]].map(L.folderFromCategories), ["archived", "archived", "focused", "other"]);
});
t("archive: the request is the one the LinkedIn website sends", async () => {
  const { c, calls } = clientWith(() => ({ status: 204, text: "" }));
  assert.strictEqual(await c.setArchived([MINE("2-a=="), MINE("2-b/c+d")], true), true);
  assert.strictEqual(await c.setArchived([MINE("2-a==")], false), true);
  const [a, b] = calls;
  assert.deepStrictEqual([a.method, a.path, a.accept, a.contentType], ["POST", CONVS_PATH + "?action=addCategory", "application/json", "text/plain;charset=UTF-8"]);
  assert.deepStrictEqual(JSON.parse(a.body), { conversationUrns: [MINE("2-a=="), MINE("2-b/c+d")], category: "ARCHIVE" });
  assert.strictEqual(Object.keys(JSON.parse(a.body)).join(","), "conversationUrns,category");
  assert.deepStrictEqual([b.path, JSON.parse(b.body).conversationUrns], [CONVS_PATH + "?action=removeCategory", [MINE("2-a==")]]);
  // only your own conversations, written out in full, up to 25 at a time, each once
  const bad = [[], [MINE("2-a"), MINE("2-a")], [CONV.replace("ME000", "OTHER")], ["urn:li:msg_conversation:(" + ME + ",2-a b)"], ["urn:li:msg_conversation:(" + ME + ")"], [MINE("2-a") + "x"], [null], "not a list",
    Array.from({ length: 26 }, (_, i) => MINE("2-n" + i))];
  for (const urns of bad) assert.strictEqual(await codeOf(c.setArchived(urns, true)), "rejected", JSON.stringify(urns));
  assert.strictEqual(await codeOf(c.setArchived(Array.from({ length: 25 }, (_, i) => MINE("2-n" + i)), true)), "ok");
  assert.strictEqual(calls.length, 3, "nothing refused here reached LinkedIn");
  assert.strictEqual(await codeOf(L.createClient(async () => ({ status: 204 })).setArchived([MINE("2-a")], true)), "no-me");
});
t("delete: the request is the one the LinkedIn website sends", async () => {
  const { c, calls } = clientWith(() => ({ status: 204, text: "" }));
  assert.strictEqual(await c.deleteConversation(MINE("2-a==")), true);
  assert.deepStrictEqual(calls[0], { method: "DELETE", path: CONVS_PATH + "/" + encodeURIComponent(MINE("2-a==")), accept: "application/graphql" });
  assert.strictEqual(calls[0].path, CONVS_PATH + "/urn%3Ali%3Amsg_conversation%3A(urn%3Ali%3Afsd_profile%3AME000%2C2-a%3D%3D)");
  for (const u of [CONV.replace("ME000", "OTHER"), "urn:li:msg_conversation:(" + ME + ",2-a)/../x", "", null, ["x"], MINE("")]) assert.strictEqual(await codeOf(c.deleteConversation(u)), "rejected", String(u));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(await codeOf(L.createClient(async () => ({ status: 204 })).deleteConversation(MINE("2-a"))), "no-me");
});
t("read: the request is the one the LinkedIn website sends", async () => {
  const answer = (urns) => ({ status: 200, text: JSON.stringify({ results: Object.fromEntries(urns.map((u) => [u, { status: 204 }])), errors: {} }) });
  const { c, calls } = clientWith((req) => answer(Object.keys(JSON.parse(req.body).entities)));
  assert.strictEqual(await c.markRead([MINE("2-a=="), MINE("2-b/c+d")]), true);
  const [a] = calls;
  assert.deepStrictEqual([a.method, a.accept, a.contentType], ["POST", "application/json", "text/plain;charset=UTF-8"]);
  assert.strictEqual(a.path, CONVS_PATH + "?ids=List(urn%3Ali%3Amsg_conversation%3A%28urn%3Ali%3Afsd_profile%3AME000%2C2-a%3D%3D%29,urn%3Ali%3Amsg_conversation%3A%28urn%3Ali%3Afsd_profile%3AME000%2C2-b%2Fc%2Bd%29)");
  assert.strictEqual(a.body, JSON.stringify({ entities: { [MINE("2-a==")]: { patch: { $set: { read: true } } }, [MINE("2-b/c+d")]: { patch: { $set: { read: true } } } } }));
  // only your own conversations, written out in full, up to 25 at a time, each once
  const bad = [[], [MINE("2-a"), MINE("2-a")], [CONV.replace("ME000", "OTHER")], ["urn:li:msg_conversation:(" + ME + ",2-a b)"], [MINE("2-a") + "x"], [null], "not a list", MINE("2-a"),
    Array.from({ length: 26 }, (_, i) => MINE("2-n" + i))];
  for (const urns of bad) assert.strictEqual(await codeOf(c.markRead(urns)), "rejected", JSON.stringify(urns));
  assert.strictEqual(await codeOf(c.markRead(Array.from({ length: 25 }, (_, i) => MINE("2-n" + i)))), "ok");
  assert.strictEqual(calls.length, 2, "nothing refused here reached LinkedIn");
  assert.strictEqual(await codeOf(L.createClient(async () => ({ status: 200 })).markRead([MINE("2-a")])), "no-me");
});
t("read: LinkedIn's answers map to the right problem", async () => {
  const run = (res) => codeOf(clientWith(() => res).c.markRead([MINE("2-a")]));
  const per = (status) => ({ status: 200, text: JSON.stringify({ results: {}, errors: { [MINE("2-a")]: { status } } }) });
  const expect = [[{ status: 200, text: "" }, "ok"], [{ status: 204 }, "ok"], [{ status: 200, text: "{}" }, "ok"], [{ status: 200, text: "not json" }, "ok"],
    [{ status: 200, text: JSON.stringify({ results: {}, errors: { [MINE("2-b")]: { status: 404 } } }) }, "ok"],
    [per(403), "refused"], [per(404), "not-found"], [per(400), "rejected"], [per(undefined), "rejected"],
    [{ status: 401 }, "signed-out"], [{ status: 200, redirected: true }, "signed-out"], [{ status: 429 }, "rate-limited"], [{ status: 403 }, "refused"], [{ status: 404 }, "not-found"],
    [{ status: 400 }, "rejected"], [{ status: 500 }, "http"], [{ status: 0, sent: false, error: "This kind of request is not allowed." }, "network"], [{ status: 0, sent: "unknown" }, "unconfirmed"], [undefined, "unconfirmed"]];
  for (const [res, code] of expect) assert.strictEqual(await run(res), code, JSON.stringify(res));
  const nd = new Error("No LinkedIn tab answered."); nd.notDelivered = true;
  assert.strictEqual(await codeOf(clientWith(() => { throw nd; }).c.markRead([MINE("2-a")])), "no-tab");
  const msg = async (res, urns) => { try { await clientWith(() => res).c.markRead(urns || [MINE("2-a")]); return ""; } catch (e) { return e.message; } };
  assert.match(await msg(per(403)), /refused to mark this conversation as read/);
  assert.match(await msg(per(400)), /did not mark this conversation as read \(error 400\)/);
  assert.match(await msg(per(undefined)), /did not mark this conversation as read\.$/);
  assert.match(await msg({ status: 0, sent: "unknown" }, [MINE("2-a"), MINE("2-b")]), /did not confirm that these conversations are read/);
});
t("archive and delete: LinkedIn's answers map to the right problem", async () => {
  const both = async (res) => {
    const a = await codeOf(clientWith(() => res).c.setArchived([MINE("2-a")], true));
    const d = await codeOf(clientWith(() => res).c.deleteConversation(MINE("2-a")));
    assert.strictEqual(a, d, JSON.stringify(res));
    return a;
  };
  assert.strictEqual(await both({ status: 204 }), "ok");
  assert.strictEqual(await both({ status: 200, text: "{}" }), "ok");
  assert.strictEqual(await both({ status: 401 }), "signed-out");
  assert.strictEqual(await both({ status: 200, redirected: true }), "signed-out");
  assert.strictEqual(await both({ status: 429 }), "rate-limited");
  assert.strictEqual(await both({ status: 999 }), "rate-limited");
  assert.strictEqual(await both({ status: 403 }), "refused");
  assert.strictEqual(await both({ status: 404 }), "not-found");
  assert.strictEqual(await both({ status: 400 }), "rejected");
  assert.strictEqual(await both({ status: 503 }), "http");
  assert.strictEqual(await both({ status: 0, sent: false, error: "This kind of request is not allowed." }), "network");
  assert.strictEqual(await both({ status: 0, sent: "unknown", error: "NetworkError" }), "unconfirmed");
  assert.strictEqual(await both(undefined), "unconfirmed");
  const thrown = async (e) => [await codeOf(clientWith(() => { throw e; }).c.setArchived([MINE("2-a")], false)), await codeOf(clientWith(() => { throw e; }).c.deleteConversation(MINE("2-a")))];
  const nd = new Error("No LinkedIn tab answered."); nd.notDelivered = true;
  assert.deepStrictEqual(await thrown(nd), ["no-tab", "no-tab"]);
  assert.deepStrictEqual(await thrown(new Error("tab closed")), ["unconfirmed", "unconfirmed"], "it may have reached LinkedIn");
  // the messages say what was being done
  const msg = async (p) => { try { await p; return ""; } catch (e) { return e.message; } };
  assert.match(await msg(clientWith(() => ({ status: 403 })).c.setArchived([MINE("2-a"), MINE("2-b")], true)), /refused to archive these conversations/);
  assert.match(await msg(clientWith(() => ({ status: 403 })).c.setArchived([MINE("2-a")], false)), /refused to move this conversation to your inbox/);
  assert.match(await msg(clientWith(() => ({ status: 404 })).c.deleteConversation(MINE("2-a"))), /may already be deleted/);
  assert.match(await msg(clientWith(() => ({ status: 400 })).c.deleteConversation(MINE("2-a"))), /did not delete this conversation \(error 400\)/);
});

// ---------------------------------------------------------------- editing a message you sent
const MSGS_PATH = "/voyager/api/voyagerMessagingDashMessengerMessages";
const MSGURN = (id, box) => "urn:li:msg_message:(" + (box || ME) + "," + id + ")";
t("edit: only your own messages with text, for 60 minutes, where LinkedIn allows it", () => {
  const now = 1800000000000;
  const mine = { urn: MSGURN("2-a=="), at: now - 59 * 60000, text: "Hello", fromMe: true };
  const ok = L.editable(mine, { urn: CONV }, now);
  assert.deepStrictEqual(ok, { ok: true, reason: "", until: mine.at + 3600000 });
  assert.strictEqual(L.EDIT_WINDOW_MS, 3600000);
  const no = (m, conv, at) => { const r = L.editable(m, conv, at == null ? now : at); assert.strictEqual(r.ok, false, JSON.stringify(m)); return r.reason; };
  assert.match(no(Object.assign({}, mine, { at: now - 3600000 })), /first 60 minutes/, "exactly 60 minutes is too late");
  assert.match(no(Object.assign({}, mine, { at: 0 })), /first 60 minutes/);
  assert.match(no(Object.assign({}, mine, { fromMe: false })), /Only messages you sent/);
  assert.match(no(Object.assign({}, mine, { system: true })), /Only messages you sent/);
  assert.match(no(Object.assign({}, mine, { recalled: true })), /Only messages you sent/);
  assert.match(no(Object.assign({}, mine, { text: "  " })), /Only the text/);
  assert.match(no(Object.assign({}, mine, { text: "", files: ["plan.pdf"], attachments: 1 })), /Only the text/);
  assert.match(no(Object.assign({}, mine, { urn: "" })), /Reload the messages/, "a message sent here whose ID LinkedIn did not return");
  assert.match(no(Object.assign({}, mine, { urn: "urn:li:messagingMessage:2-a" })), /Reload the messages/);
  assert.match(no(mine, { noEdit: true }), /does not allow editing/);
  assert.strictEqual(no(null), "Only messages you sent can be edited.");
  assert.strictEqual(L.editable(Object.assign({}, mine, { files: ["plan.pdf"], attachments: 1 }), null, now).ok, true, "the text of a message with a file can be edited");
  assert.strictEqual(L.editable(Object.assign({}, mine, { at: Date.now() - 1000 }), null).ok, true, "now is the default");
  // LinkedIn turns editing off per conversation
  const seen = [{ disabledFeature: "ADD_PARTICIPANT" }, { disabledFeature: "RENAMED_CONVERSATION" }];
  assert.strictEqual(L.normConversation({ entityUrn: CONV, disabledFeatures: seen }, ME).noEdit, undefined);
  const off = L.normConversation({ entityUrn: CONV, disabledFeatures: seen.concat([{ disabledFeature: "EDIT_MESSAGE" }]) }, ME);
  assert.deepStrictEqual([off.noEdit, off.noReply], [true, undefined], "editing off does not stop replies");
});
t("edit: the request is the one the LinkedIn website sends", async () => {
  const { c, calls } = clientWith(() => ({ status: 200, text: "" }));
  assert.strictEqual(await c.editMessage(MSGURN("2-YmVl/MjVk+MTE="), "  New text \n with a line  "), true);
  const [a] = calls;
  assert.deepStrictEqual([a.method, a.path, a.accept, a.contentType], ["POST", MSGS_PATH + "/" + encodeURIComponent(MSGURN("2-YmVl/MjVk+MTE=")), "application/json", "text/plain;charset=UTF-8"]);
  assert.strictEqual(a.path, MSGS_PATH + "/urn%3Ali%3Amsg_message%3A(urn%3Ali%3Afsd_profile%3AME000%2C2-YmVl%2FMjVk%2BMTE%3D)");
  assert.strictEqual(a.body, JSON.stringify({ patch: { $set: { body: { text: "New text \n with a line", attributes: [] } } } }));
  // only your own mailbox's messages, written out in full, with text that LinkedIn takes
  const bad = [[MSGURN("2-a", "urn:li:fsd_profile:OTHER"), "x"], [CONV, "x"], ["urn:li:msg_message:(" + ME + ",2-a b)", "x"], [MSGURN("2-a") + "x", "x"], ["", "x"], [null, "x"], [MSGURN("2-a"), "   "], [MSGURN("2-a"), null], [MSGURN("2-a"), "x".repeat(8001)]];
  for (const [u, text] of bad) assert.strictEqual(await codeOf(c.editMessage(u, text)), "rejected", JSON.stringify([u, text && text.length]));
  assert.strictEqual(await codeOf(c.editMessage(MSGURN("2-a"), "x".repeat(8000))), "ok");
  assert.strictEqual(calls.length, 2, "nothing refused here reached LinkedIn");
  assert.strictEqual(await codeOf(L.createClient(async () => ({ status: 200 })).editMessage(MSGURN("2-a"), "x")), "no-me");
});
t("edit: LinkedIn's answers map to the right problem", async () => {
  const run = (res) => codeOf(clientWith(() => res).c.editMessage(MSGURN("2-a"), "x"));
  const expect = [[{ status: 200 }, "ok"], [{ status: 204 }, "ok"], [{ status: 401 }, "signed-out"], [{ status: 200, redirected: true }, "signed-out"], [{ status: 429 }, "rate-limited"],
    [{ status: 403 }, "refused"], [{ status: 404 }, "not-found"], [{ status: 400 }, "rejected"], [{ status: 422 }, "rejected"], [{ status: 500 }, "http"],
    [{ status: 0, sent: false, error: "This kind of request is not allowed." }, "network"], [{ status: 0, sent: "unknown" }, "unconfirmed"], [undefined, "unconfirmed"]];
  for (const [res, code] of expect) assert.strictEqual(await run(res), code, JSON.stringify(res));
  const msg = async (res) => { try { await clientWith(() => res).c.editMessage(MSGURN("2-a"), "x"); return ""; } catch (e) { return e.message; } };
  assert.match(await msg({ status: 403 }), /refused to edit this message.*60 minutes/);
  assert.match(await msg({ status: 400 }), /did not save the edit \(error 400\)/);
  assert.match(await msg({ status: 0, sent: "unknown" }), /did not confirm the edit/);
});

// ---------------------------------------------------------------- the script that runs in LinkedIn tabs
const BRIDGE = fs.readFileSync(BASE + "bridge.js", "utf8");
const SENDP = "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage";
function bridge(opts) {
  const o = opts || {};
  const log = { fetch: [], page: [], listeners: [], stored: {} };
  const response = (r) => ({ status: r.status == null ? 200 : r.status, ok: (r.status == null ? 200 : r.status) < 400, redirected: !!r.redirected, url: r.url || "", headers: { get: (k) => (r.headers || {})[k.toLowerCase()] || null }, text: async () => r.text || "", arrayBuffer: async () => r.bytes || new ArrayBuffer(0) });
  const sandbox = {
    document: { cookie: o.cookie == null ? 'bcookie="v=2"; JSESSIONID="ajax:123"; liap=true' : o.cookie },
    location: { origin: "https://www.linkedin.com", href: "https://www.linkedin.com/feed/", pathname: "/feed/" },
    performance: { getEntriesByType: () => o.entries || [] },
    URL, console, clearTimeout: () => {},
    // o.timers: collects [fn, ms] so a test can run them; otherwise timers never fire.
    setTimeout: (fn, ms) => { if (o.timers) o.timers.push([fn, ms]); return 0; },
    fetch: async (url, init) => { log.fetch.push([url, init]); const r = await (o.fetch || (() => ({ text: "{}" })))(url, init); return response(Object.assign({ url }, r)); },
  };
  if (o.content) {
    sandbox.content = { fetch: async (url, init) => { log.page.push([url, init]); const r = await o.content(url, init); return response(Object.assign({ url }, r)); } };
    sandbox.cloneInto = (x) => JSON.parse(JSON.stringify(x));
    sandbox.window = sandbox;
  }
  if (o.observer) {
    // Stands in for the browser's PerformanceObserver; o.observer.callback gets the bridge's handler.
    sandbox.PerformanceObserver = class { constructor(cb) { o.observer.callback = cb; } observe(opts) { o.observer.options = opts; } };
  }
  if (o.browser) {
    sandbox.browser = {
      runtime: { id: "ext@id", onMessage: { addListener: (fn) => log.listeners.push(fn) } },
      storage: { local: { get: async () => ({ queryIds: log.stored.queryIds }), set: async (x) => Object.assign(log.stored, x) } },
    };
  }
  vm.createContext(sandbox);
  for (let i = 0; i < (o.loads || 1); i++) vm.runInContext(BRIDGE, sandbox, { filename: BASE + "bridge.js" });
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
t("bridge: archiving and deleting your conversations are let through, in the website's form", async () => {
  const x = bridge({ fetch: () => ({ status: 204, text: "" }) });
  const urn = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-YmVl/MjVk+MTE=)";
  const body = (o) => JSON.stringify(Object.assign({ conversationUrns: [urn], category: "ARCHIVE" }, o));
  let r = await x.api.handleApi({ path: CONVS_PATH + "?action=addCategory", method: "POST", accept: "application/json", body: body() });
  assert.strictEqual(r.status, 204);
  let [url, init] = x.log.fetch[0];
  assert.deepStrictEqual([url, init.method, init.credentials, init.headers["csrf-token"], init.headers.accept, init.headers["content-type"], init.body], ["https://www.linkedin.com" + CONVS_PATH + "?action=addCategory", "POST", "include", "ajax:123", "application/json", "text/plain;charset=UTF-8", body()]);
  r = await x.api.handleApi({ path: CONVS_PATH + "?action=removeCategory", method: "POST", accept: "application/json", body: JSON.stringify({ conversationUrns: Array.from({ length: 25 }, (_, i) => urn.replace("2-", "2-" + i)), category: "ARCHIVE" }) });
  assert.strictEqual(r.status, 204);
  const del = CONVS_PATH + "/" + encodeURIComponent(urn);
  r = await x.api.handleApi({ path: del, method: "DELETE", accept: "application/graphql" });
  assert.strictEqual(r.status, 204);
  [url, init] = x.log.fetch[2];
  assert.deepStrictEqual([url, init.method, init.headers["csrf-token"], init.headers["x-restli-protocol-version"], "content-type" in init.headers, "body" in init], ["https://www.linkedin.com" + del, "DELETE", "ajax:123", "2.0.0", false, false]);
  // anything else that would change something is turned away
  const other = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-other)";
  const refused = [
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ category: "SPAM" }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ category: "STARRED" }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ extra: 1 }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: JSON.stringify({ category: "ARCHIVE", conversationUrns: [urn] }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ conversationUrns: [] }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ conversationUrns: Array.from({ length: 26 }, (_, i) => urn.replace("2-", "2-" + i)) }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ conversationUrns: ["urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-a b)"] }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: body({ conversationUrns: urn }) },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: "not json" },
    { path: CONVS_PATH + "?action=addCategory", method: "POST", body: "null" },
    { path: CONVS_PATH + "?action=addCategory", method: "POST" },
    { path: CONVS_PATH + "?action=addCategory&x=1", method: "POST", body: body() },
    { path: CONVS_PATH + "?action=addCategory&action=addCategory", method: "POST", body: body() },
    { path: CONVS_PATH + "?action=addParticipants", method: "POST", body: JSON.stringify({ conversationUrn: urn, participants: [] }) },
    { path: CONVS_PATH + "?action=removeParticipants", method: "POST", body: body() },
    { path: CONVS_PATH, method: "POST", body: body() },
    { path: CONVS_PATH + "?ids=List(" + encodeURIComponent(urn) + ")", method: "POST", body: JSON.stringify({ entities: {} }) },
    { path: CONVS_PATH + "/" + encodeURIComponent(urn), method: "POST", body: JSON.stringify({ patch: { $set: { title: "x" } } }) },
    { path: CONVS_PATH + "?action=addCategory", method: "DELETE", body: body() },
    { path: del, method: "DELETE", body: "{}" },
    { path: del + "?x=1", method: "DELETE" },
    { path: CONVS_PATH + "?ids=List(" + encodeURIComponent(urn) + "," + encodeURIComponent(other) + ")", method: "DELETE" },
    { path: CONVS_PATH, method: "DELETE" },
    { path: CONVS_PATH + "/", method: "DELETE" },
    { path: CONVS_PATH + "/" + urn, method: "DELETE" },
    { path: CONVS_PATH + "/" + encodeURIComponent(urn) + "/x", method: "DELETE" },
    { path: CONVS_PATH + "/" + encodeURIComponent("urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-a/../x)"), method: "DELETE" },
    { path: CONVS_PATH + "/%E0%A4%A", method: "DELETE" },
    { path: "/voyager/api/voyagerMessagingDashMessengerMessages/" + encodeURIComponent("urn:li:msg_message:(x,y)"), method: "DELETE" },
    { path: "/voyager/api/x/../voyagerMessagingDashMessengerConversations/" + encodeURIComponent(urn), method: "PUT" },
  ];
  for (const msg of refused) {
    r = await x.api.handleApi(msg);
    assert.deepStrictEqual([r.status, r.sent], [0, false], JSON.stringify(msg));
  }
  assert.strictEqual(x.log.fetch.length, 3, "nothing else was requested");
  // a failed delete may have reached LinkedIn
  const y = bridge({ fetch: () => { throw new TypeError("NetworkError when attempting to fetch resource."); } });
  r = await y.api.handleApi({ path: del, method: "DELETE" });
  assert.deepStrictEqual([r.status, r.sent, y.log.fetch.length], [0, "unknown", 1]);
});
t("bridge: marking your conversations read is let through, in the website's form", async () => {
  const x = bridge({ fetch: () => ({ status: 200, text: "{}" }) });
  const urn = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-YmVl/MjVk+MTE=)";
  const enc = (u) => encodeURIComponent(u).replace(/\(/g, "%28").replace(/\)/g, "%29");
  const many = (n) => Array.from({ length: n }, (_, i) => urn.replace("2-", "2-" + i));
  const body = (urns, patch) => JSON.stringify({ entities: Object.fromEntries(urns.map((u) => [u, patch || { patch: { $set: { read: true } } }])) });
  const path = (urns) => CONVS_PATH + "?ids=List(" + urns.map(enc).join(",") + ")";
  let r = await x.api.handleApi({ path: path([urn]), method: "POST", accept: "application/json", contentType: "text/plain;charset=UTF-8", body: body([urn]) });
  assert.strictEqual(r.status, 200);
  const [url, init] = x.log.fetch[0];
  assert.deepStrictEqual([url, init.method, init.credentials, init.headers["csrf-token"], init.headers.accept, init.headers["content-type"], init.body], ["https://www.linkedin.com" + path([urn]), "POST", "include", "ajax:123", "application/json", "text/plain;charset=UTF-8", body([urn])]);
  r = await x.api.handleApi({ path: path(many(25)), method: "POST", accept: "application/json", body: body(many(25)) });
  assert.strictEqual(r.status, 200);
  // anything else is turned away
  const other = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-other)";
  const refused = [
    { path: path([urn]), body: body([urn], { patch: { $set: { read: false } } }) },
    { path: path([urn]), body: body([urn], { patch: { $set: { read: "true" } } }) },
    { path: path([urn]), body: body([urn], { patch: { $set: { read: true, title: "x" } } }) },
    { path: path([urn]), body: body([urn], { patch: { $set: { title: "x" } } }) },
    { path: path([urn]), body: body([urn], { patch: { $set: { read: true } }, x: 1 }) },
    { path: path([urn]), body: body([urn], { patch: { $unset: ["read"] } }) },
    { path: path([urn]), body: body([urn], { patch: { $set: { read: true }, $unset: [] } }) },
    { path: path([urn]), body: JSON.stringify({ entities: { [urn]: { patch: { $set: { read: true } } } }, x: 1 }) },
    { path: path([urn]), body: JSON.stringify({ entities: {} }) },
    { path: path([urn]), body: JSON.stringify({ entities: [] }) },
    { path: path([urn]), body: "not json" },
    { path: path([urn]) },
    { path: path([urn]), body: body([other]) },
    { path: path([urn, other]), body: body([urn]) },
    { path: path([other, urn]), body: body([urn, other]) },
    { path: path(many(26)), body: body(many(26)) },
    { path: path(["urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-a b)"]), body: body(["urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-a b)"]) },
    { path: path(["urn:li:fsd_profile:ME000"]), body: body(["urn:li:fsd_profile:ME000"]) },
    { path: CONVS_PATH + "?ids=List(" + encodeURIComponent(urn) + ")", body: body([urn]) },
    { path: CONVS_PATH + "?ids=List(" + urn + ")", body: body([urn]) },
    { path: path([urn]) + "&action=addCategory", body: body([urn]) },
    { path: CONVS_PATH + "?ids=" + enc(urn), body: body([urn]) },
    { path: CONVS_PATH + "/" + encodeURIComponent(urn), body: body([urn]) },
    { path: path([urn]), method: "DELETE" },
    { path: path([urn]), method: "PUT", body: body([urn]) },
  ];
  for (const msg of refused) {
    r = await x.api.handleApi(Object.assign({ method: "POST" }, msg));
    assert.deepStrictEqual([r.status, r.sent], [0, false], JSON.stringify(msg));
  }
  assert.strictEqual(x.log.fetch.length, 2, "nothing else was requested");
});
t("bridge: an edit to one message's text is let through, in the website's form", async () => {
  const x = bridge({ fetch: () => ({ status: 200, text: "" }) });
  const urn = "urn:li:msg_message:(urn:li:fsd_profile:ME000,2-YmVl/MjVk+MTE=)";
  const path = MSGS_PATH + "/" + encodeURIComponent(urn);
  const body = (text, extra) => JSON.stringify({ patch: { $set: { body: Object.assign({ text, attributes: [] }, extra) } } });
  let r = await x.api.handleApi({ path, method: "POST", accept: "application/json", body: body("New text") });
  assert.strictEqual(r.status, 200);
  const [url, init] = x.log.fetch[0];
  assert.deepStrictEqual([url, init.method, init.credentials, init.headers["csrf-token"], init.headers.accept, init.headers["content-type"], init.body], ["https://www.linkedin.com" + path, "POST", "include", "ajax:123", "application/json", "text/plain;charset=UTF-8", body("New text")]);
  r = await x.api.handleApi({ path, method: "POST", body: body("x".repeat(8000)) });
  assert.strictEqual(r.status, 200);
  const refused = [
    { path, method: "POST", body: body("") },
    { path, method: "POST", body: body("  \n ") },
    { path, method: "POST", body: body("x".repeat(8001)) },
    { path, method: "POST", body: body(5) },
    { path, method: "POST", body: body("x", { extra: 1 }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $set: { body: { text: "x", attributes: [{ start: 0, length: 1 }] } } } }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $set: { body: { attributes: [], text: "x" } } } }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $set: { body: { text: "x", attributes: [] }, subject: "y" } } }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $set: { renderContentUnions: [] } } }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $set: { body: { text: "x", attributes: {} } } } }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $unset: ["body"] } }) },
    { path, method: "POST", body: JSON.stringify({ patch: { $set: { body: { text: "x", attributes: [] } } }, x: 1 }) },
    { path, method: "POST", body: JSON.stringify([body("x")]) },
    { path, method: "POST", body: "not json" },
    { path, method: "POST", body: "null" },
    { path, method: "POST" },
    { path: path + "?action=recall", method: "POST", body: body("x") },
    { path: MSGS_PATH + "?action=recall", method: "POST", body: JSON.stringify({ messageUrn: urn }) },
    { path: MSGS_PATH + "?ids=List(" + encodeURIComponent(urn) + ")", method: "POST", body: body("x") },
    { path: MSGS_PATH + "/", method: "POST", body: body("x") },
    { path: MSGS_PATH + "/" + urn, method: "POST", body: body("x") },
    { path: path + "/x", method: "POST", body: body("x") },
    { path: MSGS_PATH + "/" + encodeURIComponent("urn:li:msg_message:(urn:li:fsd_profile:ME000,2-a/../x)"), method: "POST", body: body("x") },
    { path: MSGS_PATH + "/" + encodeURIComponent("urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-a)"), method: "POST", body: body("x") },
    { path: MSGS_PATH + "/%E0%A4%A", method: "POST", body: body("x") },
    { path, method: "DELETE" },
    { path, method: "PUT", body: body("x") },
    { path: CONVS_PATH + "/" + encodeURIComponent(urn), method: "POST", body: body("x") },
  ];
  for (const msg of refused) {
    r = await x.api.handleApi(msg);
    assert.deepStrictEqual([r.status, r.sent], [0, false], JSON.stringify(msg));
  }
  assert.strictEqual(x.log.fetch.length, 2, "nothing else was requested");
  // a failed edit may have reached LinkedIn
  const y = bridge({ fetch: () => { throw new TypeError("NetworkError when attempting to fetch resource."); } });
  r = await y.api.handleApi({ path, method: "POST", body: body("x") });
  assert.deepStrictEqual([r.status, r.sent, y.log.fetch.length], [0, "unknown", 1]);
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
    { name: "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations." + B + "&variables=(syncToken:abc%3D%3D,mailboxUrn:urn%3Ali%3Afsd_profile%3AX)" },
    { name: "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations." + A + "&variables=(mailboxUrn:urn%3Ali%3Afsd_profile%3AX,keywords:sam)" },
    { name: "https://static.licdn.com/aero-v1/sc/h/abc" }, {}, null,
  ];
  same(x.api.fromRequests(entries), { conversationsSync: "messengerConversations." + C, conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B, conversationsSinceToken: "messengerConversations." + B });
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


t("bridge: query versions the LinkedIn page uses are noted as it makes its requests", async () => {
  const A = "a".repeat(32), B = "b".repeat(32);
  const conv = "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations." + A + "&variables=(query:(predicateUnions:List()),count:20)";
  const msgs = "https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerMessages." + B + "&variables=(conversationUrn:urn%3Ali%3Amsg_conversation%3A1)";
  // shortly after the tab loads: from the requests the page has made so far
  const timers = [];
  let x = bridge({ browser: true, timers, entries: [{ name: conv }] });
  assert.deepStrictEqual(timers.map((tm) => tm[1]), [5000]);
  await timers[0][0]();
  await new Promise((r) => setImmediate(r));
  same(x.log.stored.queryIds, { conversationsByCategory: "messengerConversations." + A });
  assert.strictEqual(x.log.fetch.length, 0, "LinkedIn's scripts are only read when asked");
  // later requests, as the page makes them; unrelated ones are ignored
  const observer = {};
  x = bridge({ browser: true, timers: [], observer });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(observer.options)), { type: "resource", buffered: false });
  const fire = (names) => observer.callback({ getEntries: () => names.map((name) => ({ name })) });
  const before = x.sandbox.setTimeout;
  const pending = [];
  x.sandbox.setTimeout = (fn, ms) => { pending.push([fn, ms]); return pending.length; };
  fire(["https://static.licdn.com/aero-v1/sc/h/x.js"]);
  assert.strictEqual(pending.length, 0, "nothing to note");
  fire([msgs]);
  assert.deepStrictEqual(pending.map((p) => p[1]), [500], "noted after a short wait");
  await pending[0][0]();
  await new Promise((r) => setImmediate(r));
  same(x.log.stored.queryIds, { messages: "messengerMessages." + B });
  x.sandbox.setTimeout = before;
});
t("bridge: very large LinkedIn scripts are read last; a blocked page fetch falls back", async () => {
  const A = "a".repeat(32), B = "b".repeat(32);
  const registry = 'x=F(!0,{kind:"query",id:"messengerConversations.' + A + '",typeName:"com.linkedin.d1fb",name:"find-conversations-by-category-v2"}),y=F(!0,{kind:"query",id:"messengerMessages.' + B + '",typeName:"com.linkedin.c38c",name:"sync-messages"})';
  const BIG = "https://static.licdn.com/aero-v1/sc/h/big", SMALL = "https://static.licdn.com/aero-v1/sc/h/small";
  let x = bridge({ browser: true, entries: [{ name: BIG }, { name: SMALL }, { name: BIG }],
    fetch: (url) => (url === BIG ? { text: registry, headers: { "content-length": "7000000" } } : { text: "var a=1" }) });
  const found = await x.log.listeners[0]({ kind: "li-discover" }, { id: "ext@id" });
  same(found, { conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B });
  assert.deepStrictEqual(x.log.fetch.map((f) => f[0]), [BIG, SMALL, BIG], "the large one is set aside, then read in full");
  // the page's own fetch refuses LinkedIn's script host: the content script's fetch is used
  x = bridge({ browser: true, entries: [{ name: SMALL }], content: (url) => { if (url.startsWith("https://static.licdn.com/")) throw new TypeError("blocked"); return { text: "{}" }; },
    fetch: () => ({ text: registry }) });
  same(await x.log.listeners[0]({ kind: "li-discover" }, { id: "ext@id" }), { conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B });
  assert.deepStrictEqual([x.log.page.length, x.log.fetch.length, x.log.fetch[0][1].credentials], [1, 1, "omit"]);
  // a script that fails to load is skipped
  x = bridge({ browser: true, entries: [{ name: SMALL }, { name: BIG }], fetch: (url) => (url === SMALL ? { status: 404, text: "" } : { text: registry }) });
  same(await x.log.listeners[0]({ kind: "li-discover" }, { id: "ext@id" }), { conversationsByCategory: "messengerConversations." + A, messages: "messengerMessages." + B });
});

// ---------------------------------------------------------------- finding the LinkedIn tab (env.js)
const ENV = fs.readFileSync(BASE + "app/lib/env.js", "utf8");
const APP = "moz-extension://x/app/app.html";
const signedIn = (msg) => (msg.kind === "li-ping" ? { ok: true, signedIn: true, looksSignedIn: true } : msg.kind === "li-discover" ? { messages: "messengerMessages." + "c".repeat(32) } : { status: 200, text: "{}", kind: msg.kind });
const signedOut = (msg) => (msg.kind === "li-ping" ? { ok: true, signedIn: false, looksSignedIn: false } : { status: 401, text: "" });
// tabs: [{ id, url, status, discarded, active, bridge(msg), injectable(msg) }]. A tab without
// `bridge` does not answer; one with `injectable` answers once the bridge has been added to it.
function envWith(tabs, o) {
  const opts = o || {};
  const list = tabs.map((t) => Object.assign({ url: "https://www.linkedin.com/feed/", status: "complete", windowId: 1 }, t));
  const log = { sent: [], injected: [], created: [], focused: [], ports: [], notes: [], asked: [] };
  const browser = {
    runtime: {
      getURL: (p) => "moz-extension://x/" + p,
      connect: (c) => { const port = { name: c.name, open: true, disconnect() { port.open = false; } }; log.ports.push(port); return port; },
    },
    permissions: {
      request: async (p) => { log.asked.push(p.permissions.join()); return !!opts.allowNotify; },
      contains: async () => !!opts.allowNotify,
    },
    notifications: opts.noNotifications ? undefined : {
      create: async (id, n) => { log.notes.push([id, n.title, n.message, n.iconUrl]); return id; },
      clear: async () => true,
      onClicked: { addListener: (fn) => { log.noteClick = fn; } },
    },
    tabs: {
      query: async (q) => list.filter((t) => !q || !q.url || /^https:\/\/www\.linkedin\.com\//.test(t.url)).map((t) => Object.assign({}, t)),
      sendMessage: async (id, msg) => {
        log.sent.push([id, msg.kind]);
        const tab = list.find((t) => t.id === id);
        if (!tab || !tab.bridge) throw new Error("Could not establish connection. Receiving end does not exist.");
        return tab.bridge(msg);
      },
      executeScript: async (id, d) => {
        log.injected.push([id, d.file]);
        const tab = list.find((t) => t.id === id);
        if (!tab || !tab.injectable) throw new Error("Missing host permission for the tab");
        tab.bridge = tab.injectable;
      },
      create: async (c) => { const tab = Object.assign({ id: 50 + log.created.length, status: "loading", windowId: 1 }, c, opts.created || {}); log.created.push(tab); list.push(tab); return Object.assign({}, tab); },
      get: async (id) => { const tab = list.find((t) => t.id === id); if (!tab) throw new Error("Invalid tab ID"); if (opts.onGet) opts.onGet(tab); return Object.assign({}, tab); },
      getCurrent: async () => (opts.self ? Object.assign({}, opts.self) : undefined),
      update: async (id) => { log.focused.push(id); },
    },
    windows: { update: async (id) => { log.focused.push("window " + id); } },
    storage: { local: { name: "storage" }, onChanged: { addListener: () => {} } },
  };
  const sandbox = { browser, window: {}, setTimeout: (fn) => Promise.resolve().then(fn), Promise, URL };
  vm.createContext(sandbox);
  vm.runInContext(ENV, sandbox, { filename: BASE + "app/lib/env.js" });
  return { env: sandbox.window.LIM.env, log, tabs: list, browser };
}
const apiCalls = (log) => log.sent.filter((x) => x[1] === "li-api").map((x) => x[0]);
t("env: holding back updates opens one port while sending, and closes it after", () => {
  const x = envWith([]);
  x.env.holdUpdates(true);
  x.env.holdUpdates(true);
  assert.deepStrictEqual(x.log.ports.map((p) => [p.name, p.open]), [["sending", true]]);
  x.env.holdUpdates(false);
  x.env.holdUpdates(false);
  assert.deepStrictEqual(x.log.ports.map((p) => p.open), [false]);
  x.env.holdUpdates(true);
  assert.deepStrictEqual(x.log.ports.map((p) => p.open), [false, true]);
});
t("env: notifications ask for the optional permission and show with the add-on's icon", async () => {
  let x = envWith([], { allowNotify: true });
  assert.strictEqual(await x.env.requestNotify(), true);
  assert.strictEqual(await x.env.notifyAllowed(), true);
  assert.deepStrictEqual(x.log.asked, ["notifications"]);
  assert.strictEqual(await x.env.notify("task-3", "Message sent", "Sent to all 4 conversations."), true);
  assert.deepStrictEqual(x.log.notes, [["task-3", "Message sent", "Sent to all 4 conversations.", "moz-extension://x/icons/icon.svg"]]);
  const clicked = [];
  x.env.onNotifyClick((id) => clicked.push(id));
  x.log.noteClick("task-3");
  assert.deepStrictEqual(clicked, ["task-3"]);
  x = envWith([], { allowNotify: false });
  assert.strictEqual(await x.env.requestNotify(), false);
  // Firefox without the notifications API in this page: nothing is shown, and nothing fails
  x = envWith([], { noNotifications: true });
  assert.strictEqual(await x.env.notify("task-1", "a", "b"), false);
  x.env.onNotifyClick(() => {});
});
t("env: a click on a notification is heard even when the permission came after the page opened", async () => {
  const x = envWith([], { allowNotify: true, noNotifications: true });
  const clicked = [];
  x.env.onNotifyClick((id) => clicked.push(id));
  // Firefox adds the API once the permission is granted (checked in a real Firefox 162)
  x.browser.notifications = { create: async (id) => id, clear: async () => true, onClicked: { addListener: (fn) => { x.log.noteClick = fn; } } };
  assert.strictEqual(await x.env.notify("task-2", "a", "b"), true);
  x.log.noteClick("task-2");
  await x.env.notify("task-3", "a", "b");
  x.log.noteClick("task-3");
  assert.deepStrictEqual(clicked, ["task-2", "task-3"], "one listener, added once");
});
t("env: the signed-in LinkedIn tab is chosen; unloaded tabs are skipped", async () => {
  let x = envWith([{ id: 1, discarded: true, bridge: signedIn }, { id: 2, bridge: signedOut }, { id: 3, url: "https://www.linkedin.com/messaging/", bridge: signedIn }, { id: 4, url: "https://example.com/", bridge: signedIn }]);
  let link = await x.env.connect();
  assert.strictEqual(link.tab.id, 3);
  assert.ok(!x.log.sent.some((s) => s[0] === 1 || s[0] === 4), "the unloaded tab and other sites are not asked");
  // signed in to LinkedIn's site but the session cookie is gone: used only when nothing better answers
  const half = (msg) => (msg.kind === "li-ping" ? { ok: true, signedIn: true, looksSignedIn: false } : null);
  x = envWith([{ id: 1, bridge: half }, { id: 2, bridge: signedIn }]);
  assert.strictEqual((await x.env.connect()).tab.id, 2);
  x = envWith([{ id: 1, bridge: signedOut }]);
  link = await x.env.connect();
  assert.deepStrictEqual([link.tab.id, link.pong.signedIn], [1, false], "a signed-out tab is still reported, so the page can say so");
  assert.strictEqual(await envWith([]).env.connect(), null);
  assert.strictEqual(await envWith([{ id: 1 }]).env.connect(), null, "a tab whose bridge cannot be added does not count");
  // the tab that answered last is asked first
  x = envWith([{ id: 1, bridge: signedIn, active: true }, { id: 2, bridge: signedIn, url: "https://www.linkedin.com/messaging/" }]);
  assert.strictEqual((await x.env.connect()).tab.id, 2, "a messaging tab is preferred");
  x.tabs[0].url = "https://www.linkedin.com/messaging/thread/1/";
  assert.strictEqual((await x.env.connect()).tab.id, 2, "and kept once it has answered");
});
t("env: a LinkedIn tab opened before the add-on gets the bridge when first needed", async () => {
  const x = envWith([{ id: 7, injectable: signedIn }]);
  const link = await x.env.connect();
  assert.strictEqual(link.tab.id, 7);
  assert.deepStrictEqual(x.log.injected, [[7, "/bridge.js"]]);
  await x.env.connect();
  assert.strictEqual(x.log.injected.length, 1, "added once");
});
t("env: archiving and deleting are handed to the LinkedIn tab exactly once", async () => {
  const del = { method: "DELETE", path: CONVS_PATH + "/" + encodeURIComponent(MINE("2-a")) };
  let n = 0;
  let x = envWith([{ id: 1, bridge: (msg) => { if (msg.kind === "li-api") { n++; throw new Error("tab closed"); } return signedIn(msg); } }, { id: 2, bridge: signedIn }]);
  const e = await x.env.transport(del).then(() => null, (err) => err);
  assert.deepStrictEqual([!!e, !!(e && e.notDelivered), n, apiCalls(x.log)], [true, false, 1, [1]]);
  x = envWith([{ id: 1 }]);
  const e2 = await x.env.transport({ method: "POST", path: CONVS_PATH + "?action=addCategory", body: "{}" }).then(() => null, (err) => err);
  assert.deepStrictEqual([!!e2, e2 && e2.notDelivered, apiCalls(x.log)], [true, true, []]);
});
t("env: a message is handed to the LinkedIn tab exactly once", async () => {
  const send = { method: "POST", path: "/voyager/api/voyagerMessagingDashMessengerMessages?action=createMessage", body: "{}" };
  let x = envWith([{ id: 1, bridge: signedIn }, { id: 2, bridge: signedIn }]);
  const r = await x.env.transport(send);
  assert.deepStrictEqual([r.status, r.kind, apiCalls(x.log)], [200, "li-api", [1]]);
  // the hand-over fails: not repeated on the other tab, and not marked as undelivered (it may have arrived)
  let n = 0;
  x = envWith([{ id: 1, bridge: (msg) => { if (msg.kind === "li-api") { n++; throw new Error("tab closed"); } return signedIn(msg); } }, { id: 2, bridge: signedIn }]);
  const e = await x.env.transport(send).then(() => null, (err) => err);
  assert.deepStrictEqual([!!e, !!(e && e.notDelivered), n, apiCalls(x.log)], [true, false, 1, [1]]);
  // no LinkedIn tab: certainly not delivered, so it can be sent again later
  x = envWith([{ id: 1 }]);
  const e2 = await x.env.transport(send).then(() => null, (err) => err);
  assert.deepStrictEqual([!!e2, e2 && e2.notDelivered, apiCalls(x.log)], [true, true, []]);
  // through the client, that is "no LinkedIn tab", not "not confirmed"
  const client = L.createClient(envWith([]).env.transport);
  client.setMe(ME);
  assert.strictEqual(await codeOf(client.sendMessage(CONV, "hi")), "no-tab");
});
t("env: reads go to the tab used last, and move on when it stops answering", async () => {
  const x = envWith([{ id: 1, bridge: signedIn }, { id: 2, bridge: signedIn }]);
  await x.env.transport({ path: "/voyager/api/me" });
  const sentBefore = x.log.sent.length;
  await x.env.transport({ path: "/voyager/api/me" });
  assert.deepStrictEqual(x.log.sent.slice(sentBefore), [[1, "li-api"]], "no new search for a tab");
  x.tabs.splice(0, 1);
  const r = await x.env.transport({ path: "/voyager/api/me" });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(apiCalls(x.log).slice(-2), [1, 2]);
  x.tabs.splice(0, 1);
  assert.match(await x.env.transport({ path: "/voyager/api/me" }).then(() => "ok", (e) => e.message), /No LinkedIn tab/);
});
t("env: LinkedIn's query versions are asked of the tab; no tab or no answer gives null", async () => {
  same(await envWith([{ id: 1, bridge: signedIn }]).env.discoverQueryIds(), { messages: "messengerMessages." + "c".repeat(32) });
  assert.strictEqual(await envWith([]).env.discoverQueryIds(), null);
  assert.strictEqual(await envWith([{ id: 1, bridge: (m) => { if (m.kind === "li-discover") throw new Error("gone"); return signedIn(m); } }]).env.discoverQueryIds(), null);
});
t("env: Open LinkedIn waits for the new tab to answer, and gives up if it is closed", async () => {
  let x = envWith([], { onGet: (tab) => { tab.status = "complete"; tab.injectable = signedIn; } });
  const tab = await x.env.openLinkedIn();
  assert.deepStrictEqual([tab && tab.id, x.log.created[0].url, x.log.created[0].active], [50, "https://www.linkedin.com/messaging/", false]);
  assert.strictEqual((await x.env.transport({ path: "/voyager/api/me" })).status, 200, "and is used from then on");
  x = envWith([], { onGet: (t2) => { x.tabs.splice(x.tabs.indexOf(t2), 1); throw new Error("Invalid tab ID"); } });
  assert.strictEqual(await x.env.openLinkedIn(), null);
  x = envWith([], { onGet: () => {} });
  assert.strictEqual(await x.env.openLinkedIn(), null, "still loading after 20 seconds");
});
t("env: another open Inbox Manager tab is found, never this one", async () => {
  let x = envWith([{ id: 1, url: APP }, { id: 2, url: APP + "#x", windowId: 3 }], { self: { id: 1, url: APP } });
  const other = await x.env.otherAppTab();
  assert.strictEqual(other && other.id, 2);
  await x.env.focusTab(other);
  assert.deepStrictEqual(x.log.focused, [2, "window 3"]);
  x = envWith([{ id: 1, url: APP + "?a" }], { self: { id: 1, url: APP } });
  assert.strictEqual(await x.env.otherAppTab(), null);
  x = envWith([{ id: 1, url: APP }]);
  assert.strictEqual((await x.env.otherAppTab()).id, 1, "with no current tab, any copy counts");
});

// ---------------------------------------------------------------- DOM helpers (dom.js) on a small stand-in DOM
class FakeNode {
  constructor() { this.childNodes = []; this.parentNode = null; }
  get firstChild() { return this.childNodes[0] || null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
  removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v) { this.childNodes.slice().forEach((c) => this.removeChild(c)); if (String(v) !== "") this.appendChild(new FakeText(String(v))); }
}
class FakeText extends FakeNode { constructor(t) { super(); this.data = t; this.nodeName = "#text"; } get textContent() { return this.data; } }
class FakeElement extends FakeNode {
  constructor(tag) { super(); this.nodeName = this.tagName = tag.toUpperCase(); this.attrs = {}; this.dataset = {}; this.style = {}; this.listeners = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
}
const domBox = { document: { createElement: (t) => new FakeElement(t), createTextNode: (t) => new FakeText(t) }, Node: FakeNode, window: { LIM: { query: Q } }, Date };
vm.createContext(domBox);
vm.runInContext(fs.readFileSync(BASE + "app/lib/dom.js", "utf8"), domBox, { filename: BASE + "app/lib/dom.js" });
const DOM = domBox.window.LIM.dom;
const shape = (el) => el.childNodes.map((c) => [c.nodeName, c.textContent]);
t("dom: matches are marked as text, ignoring case and accents", () => {
  const hl = (text, terms) => shape(DOM.highlightInto(DOM.h("span"), text, terms));
  assert.deepStrictEqual(hl("Ana Ruiz", ["ruiz"]), [["#text", "Ana "], ["MARK", "Ruiz"]]);
  assert.deepStrictEqual(hl("José García", ["jose", "GARCIA"]), [["MARK", "José"], ["#text", " "], ["MARK", "García"]]);
  assert.deepStrictEqual(hl("budget review draft", ["budget re", "review"]), [["MARK", "budget review"], ["#text", " draft"]], "overlapping matches become one");
  assert.deepStrictEqual(hl("ana and ana", ["ana"]), [["MARK", "ana"], ["#text", " and "], ["MARK", "ana"]]);
  assert.deepStrictEqual(hl("😀 Ana", ["ana"]), [["#text", "😀 "], ["MARK", "Ana"]], "characters outside the basic plane keep their place");
  assert.deepStrictEqual(hl('<b onmouseover="x">hi</b>', ["b"]).map((c) => c[0]).filter((n) => n !== "#text" && n !== "MARK"), [], "markup stays text");
  assert.deepStrictEqual(hl("Ana", []), [["#text", "Ana"]]);
  assert.deepStrictEqual(hl("Ana", ["zz", ""]), [["#text", "Ana"]]);
  assert.deepStrictEqual(hl("", ["a"]), []);
  // redrawing replaces what was there
  const el = DOM.h("span", {}, "old");
  DOM.highlightInto(el, "new text", ["new"]);
  assert.deepStrictEqual(shape(el), [["MARK", "new"], ["#text", " text"]]);
});
t("dom: elements are built from plain values; nothing is parsed as markup", () => {
  let clicked = 0;
  const el = DOM.h("button", { class: "btn", text: "<i>Send</i>", dataset: { urn: "u1" }, style: { width: "3px" }, onclick: () => clicked++, title: 5, hidden: true, disabled: false, "aria-label": null });
  assert.deepStrictEqual([el.className, el.textContent, el.dataset.urn, el.style.width, el.attrs.title, el.attrs.hidden, "disabled" in el.attrs, "aria-label" in el.attrs], ["btn", "<i>Send</i>", "u1", "3px", "5", "", false, false]);
  el.listeners.click[0]();
  assert.strictEqual(clicked, 1);
  const list = DOM.h("ul", {}, [DOM.h("li", {}, "a"), null, false, [DOM.h("li", {}, 2)]], "tail");
  assert.deepStrictEqual(shape(list), [["LI", "a"], ["LI", "2"], ["#text", "tail"]]);
  const input = DOM.h("input", { value: "x", checked: 1 });
  assert.deepStrictEqual([input.value, input.checked], ["x", true]);
  assert.strictEqual(DOM.clear(list).childNodes.length, 0);
});
t("dom: avatars show initials, and a picture only when there is one", () => {
  assert.deepStrictEqual(["Ana Ruiz", "Ana María de la Cruz", "madonna", "  ", "", null, "élodie durand"].map(DOM.initials), ["AR", "AC", "M", "?", "?", "?", "ÉD"]);
  assert.strictEqual(DOM.initials("🚀 Ana Ruiz 🌱"), "AR", "emoji in a name are skipped");
  assert.strictEqual(DOM.initials("🚀"), "?");
  assert.strictEqual(DOM.initials("李 小龙"), "李小");
  let a = DOM.avatar({ name: "Ana Ruiz" }, 40);
  assert.deepStrictEqual([a.textContent, a.style.width, a.style.fontSize, a.childNodes.length], ["AR", "40px", "15px", 1]);
  a = DOM.avatar({ name: "Ana Ruiz", photo: "https://media.licdn.com/x.jpg" });
  const img = a.childNodes[1];
  assert.deepStrictEqual([img.tagName, img.attrs.src, img.attrs.alt, img.attrs.referrerpolicy, a.style.width], ["IMG", "https://media.licdn.com/x.jpg", "", "no-referrer", "32px"]);
  img.listeners.error[0]();
  assert.deepStrictEqual(shape(a), [["#text", "AR"]], "a picture that fails to load leaves the initials");
});
t("dom: times read naturally", () => {
  const now = new Date(2026, 11, 11, 15, 30).getTime();
  const M = 60000, HR = 3600000, DAY = 86400000;
  assert.deepStrictEqual([DOM.relTime(0, now), DOM.relTime(now - 30000, now), DOM.relTime(now + 90000, now), DOM.relTime(now - 5 * M, now), DOM.relTime(now - 59 * M, now)], ["", "now", "now", "5m", "59m"]);
  const earlier = now - 3 * HR;
  assert.strictEqual(DOM.relTime(earlier, now), new Date(earlier).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }), "earlier today: the time");
  const lastNight = new Date(2026, 11, 10, 23, 0).getTime();
  assert.strictEqual(DOM.relTime(lastNight, now), new Date(lastNight).toLocaleDateString(undefined, { weekday: "short" }), "yesterday, even under 24 hours ago: the day");
  assert.strictEqual(DOM.relTime(now - 3 * DAY, now), new Date(now - 3 * DAY).toLocaleDateString(undefined, { weekday: "short" }));
  assert.strictEqual(DOM.relTime(now - 40 * DAY, now), new Date(now - 40 * DAY).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  assert.strictEqual(DOM.relTime(now - 400 * DAY, now), new Date(now - 400 * DAY).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));
  assert.strictEqual(DOM.fullTime(0), "");
  assert.ok(DOM.fullTime(now).includes("2026"));
});

// ---------------------------------------------------------------- edge cases
t("store: a stored account without an ID is ignored", async () => {
  for (const me of [{}, { urn: 5 }, { urn: "" }, { first: "Sloan" }, "urn:li:fsd_profile:ME000"]) {
    const d = await STORE.createStore(STORE.memoryArea({ me })).load();
    assert.strictEqual(d.me, null, JSON.stringify(me));
  }
  const ok = { urn: ME, first: "Sloan", last: "H", publicId: "sloan" };
  same((await STORE.createStore(STORE.memoryArea({ me: ok })).load()).me, ok);
  // reading one key again after another part of the extension changed it
  const area = STORE.memoryArea({ queryIds: { messages: "a" } });
  const s = STORE.createStore(area);
  await s.load();
  await area.set({ queryIds: { messages: "b" } });
  same(await s.reloadKey("queryIds"), { messages: "b" });
  await area.set({ queryIds: null });
  same(await s.reloadKey("queryIds"), { messages: "b" }, "a missing value leaves the last one");
});
t("store: a steady stream of changes still reaches the disk", async () => {
  const writes = [];
  const timers = [];
  const realSet = global.setTimeout;
  global.setTimeout = (fn, ms) => { timers.push(fn); return timers.length; };
  try {
    const s = STORE.createStore({ get: async () => ({}), set: async (o) => { writes.push(Object.keys(o)[0]); } });
    await s.load();
    s.save("notes", 500); s.save("notes", 500); s.save("notes", 500);
    assert.strictEqual(timers.length, 1, "later changes do not push the write back");
    await timers[0]();
    s.save("notes", 500);
    await s.save("notes");
    assert.deepStrictEqual(writes, ["notes", "notes"], "an immediate save replaces the waiting one");
  } finally {
    global.setTimeout = realSet;
  }
});
t("query: today, yesterday and what the bar says about dates", () => {
  const now = new Date(2026, 11, 10, 15, 45).getTime();
  const midnight = new Date(2026, 11, 10).getTime();
  assert.deepStrictEqual([Q.parseDate("today", now), Q.parseDate("Yesterday", now), Q.parseDate("2w", now), Q.parseDate("3m", now), Q.parseDate("1y", now)], [midnight, midnight - 86400000, now - 14 * 86400000, now - 90 * 86400000, now - 365 * 86400000]);
  const ctx = { now };
  assert.match(Q.describe("since:today", 3, ctx).text, /^Latest activity on or after /);
  assert.match(Q.describe("before:7d", 3, ctx).text, /^Latest activity before /);
  assert.match(Q.describe("-since:7d", 3, ctx).text, /^Excludes: Latest activity on or after /);
  assert.match(Q.describe('tag:"design review"', 3, ctx).text, /Tagged "design review"/);
  assert.match(Q.describe("name:ana", 3, ctx).text, /Name contains "ana"/);
  assert.strictEqual(Q.describe("is:unread", 3, ctx).text, "Has unread messages");
  assert.strictEqual(Q.describe("hello  world", 6, ctx), null, "the caret is between words");
  assert.strictEqual(Q.parse("tag:Weekly", { tags: ["weekly"] }).tokens[0].diag, undefined, "tags match without case");
  assert.strictEqual(Q.parse("tag:nope", { tags: ["weekly"] }).tokens[0].diag.level, "warning");
  assert.strictEqual(Q.parse("tag:nope", { tags: ["weekly"] }).clauses.length, 1, "a warning still filters");
});
t("batch: odd answers from the send function are still recorded", async () => {
  const items = batch(3);
  const before = Date.now();
  await SEND.runBatch(items, "hi", { gapMs: 0, wobbleMs: 0, send: async (it) => { if (it.urn === "c1") throw "plain string"; if (it.urn === "c2") throw null; return undefined; } });
  assert.deepStrictEqual(items.map((i) => [i.state, i.code]), [["sent", ""], ["failed", "error"], ["failed", "error"]]);
  assert.ok(items[0].at >= before, "sent without a time from LinkedIn: now");
  assert.deepStrictEqual([items[1].error, items[2].error], ["plain string", "null"]);
  // with no pause given, the default pause is used
  const waits = [];
  await SEND.runBatch(batch(2), "hi", { sleep: async (ms) => { waits.push(ms); }, send: async () => ({ at: 1 }) });
  const total = waits.reduce((a, b) => a + b, 0);
  assert.ok(total >= SEND.GAP_MS && total <= SEND.GAP_MS + SEND.WOBBLE_MS, total + "ms");
});
t("send: message IDs are made the same way where crypto.randomUUID is missing", () => {
  const box = { window: {}, crypto: { getRandomValues: (b) => { for (let i = 0; i < b.length; i++) b[i] = (i * 37 + 11) & 255; return b; } }, Uint8Array, Array, String, Number, JSON, Object, Math, Date, URL, encodeURIComponent, decodeURIComponent };
  vm.createContext(box);
  vm.runInContext(fs.readFileSync(BASE + "app/lib/linkedin.js", "utf8"), box, { filename: BASE + "app/lib/linkedin.js" });
  const id = box.window.LIM.linkedin.newOriginToken();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.strictEqual(L.trackingIdFor(id).length, 16);
});

// ---------------------------------------------------------------- files attached to messages
const ASSET = "urn:li:digitalmediaAsset:D4E06AQFabc123";
const fileOf = (name, size, fill) => { const data = new Uint8Array(size).fill(fill == null ? 7 : fill).buffer; return { name, size, data }; };
t("files: LinkedIn's kinds and sizes are checked before anything is uploaded", () => {
  const ok = (name, size) => L.checkFile({ name, size });
  same([ok("Plan.PDF", 10).ok, ok("Plan.PDF", 10).mediaType, ok("Plan.PDF", 10).uploadType], [true, "application/pdf", "MESSAGING_FILE_ATTACHMENT"]);
  same([ok("photo.jpeg", 10).mediaType, ok("photo.jpeg", 10).uploadType], ["image/jpeg", "MESSAGING_PHOTO_ATTACHMENT"]);
  same([ok("a.gif", 1).uploadType, ok("a.bmp", 1).uploadType, ok("a.png", 1).uploadType], ["MESSAGING_PHOTO_ATTACHMENT", "MESSAGING_PHOTO_ATTACHMENT", "MESSAGING_PHOTO_ATTACHMENT"]);
  same([ok("clip.mov", 5).mediaType, ok("clip.mov", 5).uploadType], ["video/quicktime", "MESSAGING_FILE_ATTACHMENT"]);
  for (const n of ["deck.pptx", "deck.ppt", "sheet.xlsx", "sheet.xls", "cv.docx", "cv.doc", "notes.txt", "clip.mp4", "x.jpg"]) assert.ok(ok(n, 100).ok, n);
  for (const n of ["archive.zip", "script.exe", "page.html", "image.svg", "README", ".pdf.", "a.webp"]) assert.ok(!ok(n, 100).ok, n);
  assert.ok(ok(".pdf", 1).ok, "a name that is only an extension is still a file name");
  assert.match(ok("archive.zip", 10).reason, /does not take this kind of file/);
  assert.ok(ok("max.pdf", L.MAX_FILE_BYTES).ok, "exactly 20 MB is allowed");
  assert.match(ok("big.pdf", L.MAX_FILE_BYTES + 1).reason, /up to 20 MB/);
  assert.match(ok("empty.pdf", 0).reason, /empty/);
  assert.ok(!ok("x".repeat(252) + ".pdf", 1).ok, "names over 255 characters");
  assert.ok(!ok("bad\u0000name.pdf", 1).ok && !ok("bad\nname.pdf", 1).ok, "control characters in names");
  for (const bad of [null, undefined, {}, { name: 5, size: 1 }, { name: "a.pdf" }, { name: "a.pdf", size: NaN }, { name: "  ", size: 3 }]) assert.ok(!L.checkFile(bad).ok, JSON.stringify(bad));
  // what is wrong, in one word, so the app can put several files with one problem in one note
  same([ok("a.pdf", 1).problem, ok("", 1).problem, ok("x".repeat(252) + ".pdf", 1).problem, ok("a.zip", 1).problem, ok("a.pdf", 0).problem, ok("a.pdf", L.MAX_FILE_BYTES + 1).problem], ["", "name", "long-name", "kind", "empty", "size"]);
  same([L.formatBytes(1), L.formatBytes(820), L.formatBytes(2048), L.formatBytes(3.45 * 1024 * 1024), L.formatBytes(20 * 1024 * 1024)], ["1 byte", "820 bytes", "2 KB", "3.5 MB", "20 MB"]);
});
t("files: the message body carries each file the way the LinkedIn website does", () => {
  const token = "00010203-0405-4607-8809-0a0b0c0d0eff";
  const att = { assetUrn: ASSET, byteSize: 1234, mediaType: "application/pdf", name: "plan.pdf" };
  const conv = JSON.parse(L.buildSendBody({ text: "", conversationUrn: CONV, originToken: token, mailboxUrn: ME, dedupe: false, attachments: [att] }));
  assert.strictEqual(JSON.stringify(conv.message), JSON.stringify({ body: { text: "", attributes: [] }, renderContentUnions: [{ file: { assetUrn: ASSET, byteSize: 1234, mediaType: "application/pdf", name: "plan.pdf" } }], conversationUrn: CONV, originToken: token }));
  const person = JSON.parse(L.buildSendBody({ text: "hi", recipientUrn: "urn:li:fsd_profile:P1", inmail: true, subject: "S", originToken: token, mailboxUrn: ME, attachments: [Object.assign({ extra: "dropped" }, att)] }));
  same(person.message.renderContentUnions, [{ file: att }], "only LinkedIn's four fields go out");
  assert.deepStrictEqual(Object.keys(person), ["message", "mailboxUrn", "trackingId", "dedupeByClientGeneratedToken", "hostRecipientUrns", "hostMessageCreateContent"]);
  const group = JSON.parse(L.buildSendBody({ text: "hi all", recipientUrns: ["urn:li:fsd_profile:P1", "urn:li:fsd_profile:P2"], originToken: token, mailboxUrn: ME }));
  assert.deepStrictEqual([Object.keys(group).join(","), group.hostRecipientUrns, group.message.renderContentUnions, "subject" in group.message], ["message,mailboxUrn,trackingId,dedupeByClientGeneratedToken,hostRecipientUrns", ["urn:li:fsd_profile:P1", "urn:li:fsd_profile:P2"], [], false]);
  // without files, nothing changes
  assert.strictEqual(JSON.parse(L.buildSendBody({ text: "x", conversationUrn: CONV, originToken: token, mailboxUrn: ME })).message.renderContentUnions.length, 0);
});
// A transport that answers uploads (li-upload) and sends, and records both.
function fileClient(uploadAnswer, sendAnswer) {
  const calls = [];
  const c = L.createClient(async (req) => {
    calls.push(req);
    if (req.kind === "li-upload") return typeof uploadAnswer === "function" ? uploadAnswer(req, calls) : uploadAnswer;
    return sendAnswer || { status: 200, text: JSON.stringify({ value: { entityUrn: "urn:li:msg_message:9", deliveredAt: 5, conversationUrn: CONV } }) };
  });
  c.setMe(ME);
  return { c, calls, sends: () => calls.filter((x) => x.kind !== "li-upload"), uploads: () => calls.filter((x) => x.kind === "li-upload") };
}
t("files: each message uploads its file first, then names it in the message", async () => {
  let n = 0;
  const x = fileClient(() => ({ status: 201, urn: ASSET + n++ }));
  const f = fileOf("plan.pdf", 300);
  const sent = await x.c.sendMessage(CONV, "  Here it is ", { files: [f] });
  assert.deepStrictEqual(x.calls.map((c) => c.kind || c.method), ["li-upload", "POST"]);
  const up = x.uploads()[0];
  assert.deepStrictEqual([up.method, up.name, up.mediaType, up.size, up.uploadType, up.data.byteLength], ["POST", "plan.pdf", "application/pdf", 300, "MESSAGING_FILE_ATTACHMENT", 300]);
  const b = JSON.parse(x.sends()[0].body);
  same(b.message.renderContentUnions, [{ file: { assetUrn: ASSET + "0", byteSize: 300, mediaType: "application/pdf", name: "plan.pdf" } }]);
  assert.deepStrictEqual([b.message.body.text, sent.files, sent.text], ["Here it is", ["plan.pdf"], "Here it is"]);
  // a file alone is a message; a picture goes up as a photo
  await x.c.sendMessage(CONV, "   ", { files: [fileOf("shot.PNG", 10)] });
  assert.strictEqual(x.uploads()[1].uploadType, "MESSAGING_PHOTO_ATTACHMENT");
  assert.strictEqual(JSON.parse(x.sends()[1].body).message.body.text, "");
  // a File's bytes are read with arrayBuffer()
  const realFile = { name: "notes.txt", size: 4, type: "text/plain", arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
  await x.c.sendToMember("urn:li:fsd_profile:ACoAADANA01", "", { files: [realFile] });
  const last = JSON.parse(x.sends()[2].body);
  assert.deepStrictEqual([x.uploads()[2].data.byteLength, last.hostRecipientUrns, last.message.renderContentUnions[0].file.name], [4, ["urn:li:fsd_profile:ACoAADANA01"], "notes.txt"]);
  // InMail and message requests carry the file too
  await x.c.sendToMember("urn:li:fsd_profile:ACoAAWEN_8", "Hello", { inmail: true, subject: "Hi", files: [fileOf("cv.pdf", 9)] });
  await x.c.sendToMember("urn:li:fsd_profile:ACoAAROSA-5", "Hello", { requestContextUrn: "urn:li:fsd_company:1035", files: [fileOf("cv.pdf", 9)] });
  const [inm, req] = x.sends().slice(3).map((s) => JSON.parse(s.body));
  assert.ok(inm.hostMessageCreateContent && inm.message.subject === "Hi" && inm.message.renderContentUnions.length === 1);
  assert.ok(req.messageRequestContextByRecipient && req.message.renderContentUnions.length === 1);
  assert.strictEqual(new Set(x.sends().map((s) => JSON.parse(s.body).message.renderContentUnions.map((r) => r.file.assetUrn).join())).size, 5, "every message has its own upload");
});
t("files: one message carries several files, uploaded one after another, as linkedin.com sends them", async () => {
  assert.strictEqual(L.MAX_ATTACHMENTS, 10);
  let n = 0;
  const x = fileClient(() => ({ status: 201, urn: ASSET + n++ }));
  const heard = [];
  const files = [fileOf("plan.pdf", 30), fileOf("shot.png", 20), fileOf("notes.txt", 10)];
  const sent = await x.c.sendMessage(CONV, "Three things", { files, onUpload: (i, count, name) => heard.push([i, count, name, x.uploads().length]) });
  assert.deepStrictEqual(x.calls.map((c) => c.kind || c.method), ["li-upload", "li-upload", "li-upload", "POST"]);
  assert.deepStrictEqual(heard, [[0, 3, "plan.pdf", 0], [1, 3, "shot.png", 1], [2, 3, "notes.txt", 2]], "each upload is announced before it starts");
  assert.deepStrictEqual(x.uploads().map((u) => [u.name, u.uploadType]), [["plan.pdf", "MESSAGING_FILE_ATTACHMENT"], ["shot.png", "MESSAGING_PHOTO_ATTACHMENT"], ["notes.txt", "MESSAGING_FILE_ATTACHMENT"]]);
  const b = JSON.parse(x.sends()[0].body);
  same(b.message.renderContentUnions, [
    { file: { assetUrn: ASSET + "0", byteSize: 30, mediaType: "application/pdf", name: "plan.pdf" } },
    { file: { assetUrn: ASSET + "1", byteSize: 20, mediaType: "image/png", name: "shot.png" } },
    { file: { assetUrn: ASSET + "2", byteSize: 10, mediaType: "text/plain", name: "notes.txt" } },
  ], "one message, every file in the order attached");
  assert.deepStrictEqual(sent.files, ["plan.pdf", "shot.png", "notes.txt"]);
  // ten is the most
  const ten = Array.from({ length: 10 }, (_, i) => fileOf("f" + i + ".pdf", 5));
  await x.c.sendToGroup(["urn:li:fsd_profile:P1", "urn:li:fsd_profile:P2"], "", { files: ten });
  assert.strictEqual(JSON.parse(x.sends()[1].body).message.renderContentUnions.length, 10);
  // a refused second file: nothing is sent, and the third is never uploaded
  let k = 0;
  const y = fileClient(() => (k++ === 1 ? { status: 400, stage: "upload" } : { status: 201, urn: ASSET + k }));
  assert.strictEqual(await codeOf(y.c.sendMessage(CONV, "hi", { files })), "file-refused");
  assert.deepStrictEqual([y.uploads().length, y.sends().length], [2, 0]);
  // a listener that is not a function is left out
  const z = fileClient({ status: 201, urn: ASSET });
  assert.strictEqual(await codeOf(z.c.sendMessage(CONV, "hi", { files: [fileOf("a.pdf", 5)], onUpload: "nope" })), "ok");
});
t("files: nothing is sent when a file is not right or its upload fails", async () => {
  // refused before anything leaves
  const eleven = Array.from({ length: L.MAX_ATTACHMENTS + 1 }, (_, i) => fileOf("f" + i + ".pdf", 5));
  for (const files of [[fileOf("a.zip", 5)], [fileOf("a.pdf", 0)], eleven, [fileOf("a.pdf", 5), fileOf("b.zip", 5)], "nope", [{ name: "big.pdf", size: L.MAX_FILE_BYTES + 1, data: new ArrayBuffer(1) }]]) {
    const x = fileClient({ status: 201, urn: ASSET });
    assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "hi", { files })), "rejected", JSON.stringify(files).slice(0, 60));
    assert.strictEqual(x.calls.length, 0);
  }
  // the bytes read differ from the size the file claimed
  let x = fileClient({ status: 201, urn: ASSET });
  assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "hi", { files: [{ name: "a.pdf", size: 10, data: new ArrayBuffer(9) }] })), "file-refused");
  assert.strictEqual(x.calls.length, 0);
  x = fileClient({ status: 201, urn: ASSET });
  assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "hi", { files: [{ name: "a.pdf", size: 10, arrayBuffer: async () => { throw new Error("NotReadableError"); } }] })), "file-refused");
  assert.strictEqual(x.calls.length, 0);
  // what LinkedIn (or the tab) answers to the upload
  const cases = [
    [{ status: 400, stage: "register" }, "file-refused"],
    [{ status: 403, stage: "upload" }, "file-refused"],
    [{ status: 500, stage: "upload" }, "file-refused"],
    [{ status: 201, urn: "urn:li:somethingElse:1" }, "file-refused"],
    [{ status: 201 }, "file-refused"],
    [{ status: 0, invalid: true, error: "the file type is not allowed." }, "file-refused"],
    [{ status: 0, stage: "upload", error: "NetworkError" }, "network"],
    [{ status: 401 }, "signed-out"],
    [{ status: 200, redirected: true }, "signed-out"],
    [{ status: 429 }, "rate-limited"],
    [{ status: 999 }, "rate-limited"],
    [undefined, "no-tab"],
  ];
  for (const [res, want] of cases) {
    x = fileClient(res);
    assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "hi", { files: [fileOf("a.pdf", 5)] })), want, JSON.stringify(res));
    assert.deepStrictEqual([x.uploads().length, x.sends().length], [1, 0], "no message after a failed upload: " + JSON.stringify(res));
  }
  // the hand-over to the LinkedIn tab fails
  for (const [err, want] of [[Object.assign(new Error("no tab"), { notDelivered: true }), "no-tab"], [new Error("channel closed"), "network"]]) {
    const c = L.createClient(async (req) => { if (req.kind === "li-upload") throw err; return { status: 200, text: "{}" }; });
    c.setMe(ME);
    assert.strictEqual(await codeOf(c.sendMessage(CONV, "hi", { files: [fileOf("a.pdf", 5)] })), want);
  }
  // an upload problem is never "not confirmed": the message was not sent
  assert.ok(!["unconfirmed"].includes(await codeOf(fileClient({ status: 0 }).c.sendMessage(CONV, "hi", { files: [fileOf("a.pdf", 5)] }))));
  // a send after a good upload keeps the usual rules
  x = fileClient({ status: 201, urn: ASSET }, { status: 500, text: "" });
  assert.strictEqual(await codeOf(x.c.sendMessage(CONV, "", { files: [fileOf("a.pdf", 5)] })), "unconfirmed");
  // a refused file stops a batch: it would be refused for everyone
  assert.ok(SEND.STOPS_BATCH.includes("file-refused"));
});
t("files: messages from LinkedIn show the names of their files", () => {
  const m = L.normMessage({ entityUrn: "m1", deliveredAt: 1, body: { text: "" }, renderContent: [{ file: { name: " plan.pdf ", assetUrn: ASSET } }, { vectorImage: {} }, { file: { name: 5 } }, null] }, ME);
  assert.deepStrictEqual([m.attachments, m.files], [4, ["plan.pdf"]]);
  assert.strictEqual("files" in L.normMessage({ entityUrn: "m2", body: { text: "hi" } }, ME), false);
});

// ---------------------------------------------------------------- group conversations
t("group: one message starts a conversation with several connections", async () => {
  const x = fileClient({ status: 201, urn: ASSET });
  const P = (n) => "urn:li:fsd_profile:P" + n;
  const sent = await x.c.sendToGroup([P(1), P(2), P(3)], "Hello all", { files: [fileOf("agenda.pdf", 12)] });
  const b = JSON.parse(x.sends()[0].body);
  assert.deepStrictEqual([b.hostRecipientUrns, b.message.body.text, b.message.renderContentUnions.length, "messageRequestContextByRecipient" in b, "hostMessageCreateContent" in b], [[P(1), P(2), P(3)], "Hello all", 1, false, false]);
  assert.strictEqual(sent.conversationUrn, CONV);
  // not a group: fewer than two, repeats, yourself, odd IDs, too many
  const many = Array.from({ length: 50 }, (_, i) => P(i));
  for (const urns of [[P(1)], [], [P(1), P(1)], [P(1), ME], [P(1), "urn:li:fsd_company:1"], [P(1), "x"], "P1,P2", null, many]) {
    assert.strictEqual(await codeOf(x.c.sendToGroup(urns, "hi")), "rejected", JSON.stringify(urns).slice(0, 40));
  }
  assert.strictEqual(x.sends().length, 1);
  assert.strictEqual(await codeOf(x.c.sendToGroup(many.slice(0, 49), "hi")), "ok", "49 people besides you is LinkedIn's limit");
});
t("group: only 1st-degree connections can be in a new group conversation", () => {
  const person = (urn, distance) => ({ urn, name: "X", distance });
  const conv = (o) => Object.assign({ urn: CONV, group: false, participants: [person("urn:li:fsd_profile:P1", "DISTANCE_1")] }, o);
  const [connConv, newConn, req, inm] = SEND.createItems([
    { urn: CONV, name: "Ana" },
    { recipientUrn: "urn:li:fsd_profile:N1", name: "Dana", person: person("urn:li:fsd_profile:N1", null) },
    { recipientUrn: "urn:li:fsd_profile:R1", requestContextUrn: "urn:li:fsd_company:1", name: "Rosa" },
    { recipientUrn: "urn:li:fsd_profile:W1", inmail: true, name: "Wen" },
  ], L.newOriginToken);
  same([SEND.groupMember(connConv, conv()).ok, SEND.groupMember(connConv, conv()).urn], [true, "urn:li:fsd_profile:P1"]);
  same([SEND.groupMember(newConn, null).ok, SEND.groupMember(newConn, null).urn, SEND.groupMember(newConn, null).person.urn], [true, "urn:li:fsd_profile:N1", "urn:li:fsd_profile:N1"]);
  assert.ok(SEND.groupMember(connConv, conv({ participants: [person("urn:li:fsd_profile:P1", null)] })).ok, "unknown degree is left to LinkedIn");
  for (const [it, c, why] of [
    [req, null, /connections/], [inm, null, /connections/],
    [connConv, conv({ participants: [person("urn:li:fsd_profile:P1", "DISTANCE_2")] }), /connections/],
    [connConv, conv({ participants: [person("urn:li:fsd_profile:P1", "OUT_OF_NETWORK")] }), /connections/],
    [connConv, conv({ group: true }), /Already a group/],
    [connConv, conv({ participants: [] }), /Not a person/],
    [connConv, conv({ participants: [person("urn:li:fsd_company:1", null)] }), /Not a person/],
    [connConv, null, /no longer/],
    [null, null, /Not in the list/],
  ]) {
    const r = SEND.groupMember(it, c);
    assert.ok(!r.ok && why.test(r.reason), JSON.stringify([it && it.name, r]));
  }
  // the group entry sends once, for everyone, and stands in for their conversations
  const [g] = SEND.createItems([{ group: true, recipientUrns: ["urn:li:fsd_profile:P1", "urn:li:fsd_profile:N1"], people: [{ urn: "a" }, { urn: "b" }], covers: [CONV, null], name: "Group" }], L.newOriginToken);
  same([g.isGroup, g.isNew, g.isRequest, g.isInmail, g.recipientUrn, g.recipientUrns.length, g.covers, g.people.length], [true, true, false, false, null, 2, [CONV], 2]);
  assert.ok(!SEND.groupMember(g, null).ok);
  assert.strictEqual(SEND.createItems([{ group: true, recipientUrns: ["urn:li:fsd_profile:P1"], name: "one" }], L.newOriginToken)[0].isGroup, false, "one person is not a group");
  assert.strictEqual(SEND.creditsNeeded([g]), 0);
});

// ---------------------------------------------------------------- uploading in the LinkedIn tab
const UPP = "https://www.linkedin.com/voyager/api/voyagerVideoDashMediaUploadMetadata?action=upload";
const upMsg = (o) => Object.assign({ kind: "li-upload", data: new Uint8Array(5).fill(1).buffer, name: "plan.pdf", mediaType: "application/pdf", size: 5, uploadType: "MESSAGING_FILE_ATTACHMENT" }, o);
const registered = (url, extra) => ({ status: 200, text: JSON.stringify({ data: { value: Object.assign({ urn: ASSET, singleUploadUrl: url, type: "SINGLE" }, extra || {}) }, included: [] }) });
t("bridge upload: LinkedIn says where the file goes, then gets it there", async () => {
  const PUT_URL = "https://www.linkedin.com/dms-uploads/sp/v2/D4E06AQFabc123/messaging-attachmentFile/0?ca=vector_feedshare&cn=uploads";
  let x = bridge({ fetch: (url) => (url === UPP ? registered(PUT_URL, { singleUploadHeaders: { "x-li-upload": "1", "bad header": "x", n: 5 } }) : { status: 201, text: "" }) });
  const r = await x.api.handleUpload(upMsg());
  same(r, { status: 201, urn: ASSET });
  const [[u1, reg], [u2, put]] = x.log.fetch;
  assert.deepStrictEqual([u1, reg.method, reg.credentials, reg.headers["csrf-token"], reg.headers["content-type"], reg.headers.accept], [UPP, "POST", "include", "ajax:123", "application/json; charset=UTF-8", "application/vnd.linkedin.normalized+json+2.1"]);
  assert.strictEqual(reg.body, JSON.stringify({ mediaUploadType: "MESSAGING_FILE_ATTACHMENT", fileSize: 5, filename: "plan.pdf" }));
  assert.deepStrictEqual([u2, put.method, put.credentials, put.headers["content-type"], put.headers["csrf-token"], put.headers["x-li-upload"], "bad header" in put.headers, "n" in put.headers, put.body.byteLength], [PUT_URL, "PUT", "include", "application/pdf", "ajax:123", "1", false, false, 5]);
  // the page's own fetch is used when there is one
  x = bridge({ content: (url) => (url === UPP ? registered(PUT_URL) : { status: 201, text: "" }) });
  x.sandbox.cloneInto = (v) => v;
  same(await x.api.handleUpload(upMsg()), { status: 201, urn: ASSET });
  assert.deepStrictEqual([x.log.page.length, x.log.fetch.length], [2, 0]);
  // a picture is registered as a photo
  x = bridge({ fetch: (url) => (url === UPP ? registered(PUT_URL) : { status: 201, text: "" }) });
  await x.api.handleUpload(upMsg({ name: "a.png", mediaType: "image/png", uploadType: "MESSAGING_PHOTO_ATTACHMENT" }));
  assert.strictEqual(JSON.parse(x.log.fetch[0][1].body).mediaUploadType, "MESSAGING_PHOTO_ATTACHMENT");
  // LinkedIn's file host: no session token, no cookies
  x = bridge({ fetch: (url) => (url === UPP ? registered("https://media-exp1.licdn.com/up/1") : { status: 200, text: "" }) });
  same(await x.api.handleUpload(upMsg()), { status: 200, urn: ASSET });
  assert.deepStrictEqual([x.log.fetch[1][1].credentials, "csrf-token" in x.log.fetch[1][1].headers], ["omit", false]);
});
t("bridge upload: odd files and odd answers are turned away", async () => {
  const ok = () => ({ status: 201, text: "" });
  for (const msg of [upMsg({ data: "AAAA" }), upMsg({ data: new Uint8Array(5) }), upMsg({ data: null }), upMsg({ size: 6 }), upMsg({ uploadType: "VOICE_MESSAGE" }), upMsg({ uploadType: "FEED_IMAGE" }),
    upMsg({ name: "" }), upMsg({ name: "a\u0000.pdf" }), upMsg({ name: "x".repeat(256) }), upMsg({ name: 5 }), upMsg({ mediaType: "text/html; charset=x" }), upMsg({ mediaType: null }),
    upMsg({ data: new ArrayBuffer(0), size: 0 }), upMsg({ data: new ArrayBuffer(20 * 1024 * 1024 + 1), size: 20 * 1024 * 1024 + 1 }), null]) {
    const x = bridge({ fetch: ok });
    const r = await x.api.handleUpload(msg);
    assert.deepStrictEqual([r.status, r.invalid, x.log.fetch.length], [0, true, 0], JSON.stringify(msg && Object.assign({}, msg, { data: String(msg.data) })).slice(0, 120));
  }
  // signed out: nothing is requested
  let x = bridge({ cookie: "lang=en", fetch: ok });
  assert.deepStrictEqual([(await x.api.handleUpload(upMsg())).status, x.log.fetch.length], [401, 0]);
  // LinkedIn refuses, signs out, or gives a place that is not LinkedIn's: the file goes nowhere
  for (const [answer, want] of [
    [{ status: 400, text: "{}" }, { status: 400, stage: "register" }],
    [{ status: 200, redirected: true, url: "https://www.linkedin.com/uas/login", text: "<html>" }, { status: 200, stage: "register", redirected: true }],
    [registered("https://evil.example/up"), { invalid: true }],
    [registered("http://www.linkedin.com/dms-uploads/x"), { invalid: true }],
    [registered("https://user:pw@www.linkedin.com/dms-uploads/x"), { invalid: true }],
    [registered("https://www.linkedin.com.evil.example/x"), { invalid: true }],
    [registered("javascript:alert(1)"), { invalid: true }],
    [registered(null), { invalid: true }],
    [{ status: 200, text: JSON.stringify({ data: { value: { urn: "urn:li:fsd_profile:X", singleUploadUrl: "https://www.linkedin.com/dms-uploads/x" } } }) }, { invalid: true }],
    [{ status: 200, text: "not json" }, { invalid: true }],
  ]) {
    x = bridge({ fetch: (url) => (url === UPP ? answer : ok()) });
    const r = await x.api.handleUpload(upMsg());
    for (const k of Object.keys(want)) assert.strictEqual(r[k], want[k], JSON.stringify([answer, r]));
    assert.strictEqual(x.log.fetch.length, 1, "no upload after: " + JSON.stringify(answer).slice(0, 80));
  }
  // the old response shape (value at the top) is read too
  x = bridge({ fetch: (url) => (url === UPP ? { status: 200, text: JSON.stringify({ value: { urn: ASSET, singleUploadUrl: "https://www.linkedin.com/dms-uploads/x" } }) } : ok()) });
  assert.strictEqual((await x.api.handleUpload(upMsg())).urn, ASSET);
  // the upload itself fails
  x = bridge({ fetch: (url) => (url === UPP ? registered("https://www.linkedin.com/dms-uploads/x") : { status: 413, text: "" }) });
  same(await x.api.handleUpload(upMsg()), { status: 413, stage: "upload", redirected: false });
  x = bridge({ fetch: (url) => { if (url === UPP) return registered("https://www.linkedin.com/dms-uploads/x"); throw new TypeError("NetworkError"); } });
  assert.deepStrictEqual([(await x.api.handleUpload(upMsg())).status, (await x.api.handleUpload(upMsg())).stage], [0, "upload"]);
  x = bridge({ fetch: () => { throw new TypeError("NetworkError"); } });
  assert.deepStrictEqual([(await x.api.handleUpload(upMsg())).status, x.log.fetch.length], [0, 1]);
});
t("bridge upload: reached through the extension's messages", async () => {
  const x = bridge({ browser: true, fetch: (url) => (url === UPP ? registered("https://www.linkedin.com/dms-uploads/x") : { status: 201, text: "" }) });
  const r = await x.log.listeners[0](upMsg(), { id: "ext@id" });
  same(r, { status: 201, urn: ASSET });
  assert.strictEqual(x.log.listeners[0](upMsg(), { id: "someone-else" }), undefined);
  // an upload is not a way to post anything else through the API handler
  const viaApi = await x.log.listeners[0]({ kind: "li-api", path: "/voyager/api/voyagerVideoDashMediaUploadMetadata?action=upload", method: "POST", body: "{}" }, { id: "ext@id" });
  assert.deepStrictEqual([viaApi.status, viaApi.sent], [0, false]);
});

// ---------------------------------------------------------------- macros: each person's own name
const marks = (text) => M.parse(text).macros.map((m) => [m.raw, m.id, m.diag ? m.diag.message : null]);
t("macros: the three names, however they are written", () => {
  same(M.parse("Hi {firstName} {lastName} ({fullName})").used, ["firstName", "lastName", "fullName"]);
  for (const [raw, id] of [["{first}", "firstName"], ["{FIRST_NAME}", "firstName"], ["{first name}", "firstName"], ["{ firstName }", "firstName"], ["{first-name}", "firstName"],
    ["{last}", "lastName"], ["{surname}", "lastName"], ["{LastName}", "lastName"], ["{full}", "fullName"], ["{name}", "fullName"], ["{Full Name}", "fullName"], ["{{firstName}}", "firstName"]]) {
    same(marks("a " + raw + " b"), [[raw, id, null]], raw);
  }
  same(M.parse("{firstName}{firstName} {first}").used, ["firstName"], "each macro listed once");
});
t("macros: mistakes are caught, other braces are text", () => {
  same(marks("{frstName}"), [["{frstName}", null, "Unknown macro {frstName}. Did you mean {firstName}?"]]);
  same(marks("{lastNme}"), [["{lastNme}", null, "Unknown macro {lastNme}. Did you mean {lastName}?"]]);
  same(marks("{company}"), [["{company}", null, "Unknown macro {company}. Use {firstName}, {lastName} or {fullName}, or {tag:company} for tags such as \u201ccompany: \u2026\u201d."]]);
  same(marks("Hi {first, ok"), [["{first", null, "Close the macro with }: {firstName}"]]);
  same(marks("Hi {f"), [["{f", null, "Finish the macro: {firstName} or {fullName}"]]);
  same(marks("{first {last}"), [["{first", null, "Close the macro with }: {firstName}"], ["{last}", "lastName", null]]);
  for (const plain of ["{ }", "{}", "{:-)}", "{ return x }", "price {50}", "{x", "a { b", "}{", "{see the attached file please}", "{firstNameX more", "{\nfirst}"]) same(marks(plain), [], plain);
  // names that objects already have are not macros
  for (const odd of ["{constructor}", "{__proto__}", "{toString}", "{hasOwnProperty}", "{valueOf"]) {
    const m = M.parse(odd).macros;
    assert.ok(m.every((x) => x.id === null), odd);
  }
  assert.strictEqual(M.parse("{__proto__}").used.length, 0);
});
t("macros: the name parts of every kind of recipient", () => {
  const conv = L.normParticipant({ hostIdentityUrn: "urn:li:fsd_profile:P0", participantType: { member: { firstName: { text: "Ana" }, lastName: { text: "Ruiz" } } } });
  const org = L.normParticipant({ hostIdentityUrn: "urn:li:fsd_company:1", participantType: { organization: { name: { text: "Contoso Careers" } } } });
  const nobody = L.normParticipant({ hostIdentityUrn: "u", participantType: {} });
  same(M.namesOf(conv), { firstName: "Ana", lastName: "Ruiz", fullName: "Ana Ruiz" });
  same(M.namesOf(org), { firstName: "Contoso Careers", lastName: "", fullName: "Contoso Careers" });
  same(M.namesOf(nobody), { firstName: "", lastName: "", fullName: "" }, "LinkedIn member is a stand-in, not a name");
  // a person looked up from a profile link, with odd spacing; a person with only a name; nothing
  same(M.namesOf({ urn: "x", first: "  Mary  Ann ", last: "de la Cruz ", name: "Mary Ann de la Cruz" }), { firstName: "Mary Ann", lastName: "de la Cruz", fullName: "Mary Ann de la Cruz" });
  same(M.namesOf({ name: "Tomás  Ibáñez" }), { firstName: "Tomás", lastName: "Ibáñez", fullName: "Tomás Ibáñez" });
  same(M.namesOf({ first: "Cher", last: "" }), { firstName: "Cher", lastName: "", fullName: "Cher" });
  same(M.namesOf(null), { firstName: "", lastName: "", fullName: "" });
  same(M.namesOf({ first: 5, last: {}, name: null }), { firstName: "", lastName: "", fullName: "" });
});
t("macros: filling in, and what is missing", () => {
  const ana = { first: "Ana", last: "Ruiz", name: "Ana Ruiz" };
  assert.strictEqual(M.fill("Hi {firstName},\n{fullName} ({last}) {{first}}", ana), "Hi Ana,\nAna Ruiz (Ruiz) Ana");
  assert.strictEqual(M.fill("No macros { here }", ana), "No macros { here }");
  assert.strictEqual(M.fill("Hi {frstName}", ana), "Hi {frstName}", "a mistake is left as typed; the dialog does not send it");
  assert.strictEqual(M.fill("Hi {firstName}", { first: '<img src=x onerror="1">', last: "$& $1 $$" }), 'Hi <img src=x onerror="1">', "names are text, never patterns or markup");
  assert.strictEqual(M.fill("{lastName}", { first: "a", last: "$& $` $'" }), "$& $` $'");
  assert.strictEqual(M.fill("Hi {lastName}!", { first: "Cher", last: "" }), "Hi !");
  same(M.missing("Hi {firstName} {lastName}", { first: "Cher", last: "" }), ["{lastName}"]);
  same(M.missing("Hi {firstName}", null), ["{firstName}"]);
  same(M.missing("Hi there", null), []);
  assert.strictEqual(M.fill(null, ana), "");
});
t("macros: suggestions while typing", () => {
  const ids = (s) => (s ? s.items.map((i) => i.id) : null);
  same(ids(M.suggest("Hi {", 4)), ["firstName", "lastName", "fullName"]);
  same(ids(M.suggest("Hi {fi there", 5)), ["firstName"], "the caret in the middle of the word");
  same([M.suggest("Hi {", 4).from, M.suggest("Hi {", 4).to], [3, 4]);
  same(ids(M.suggest("Hi {fi", 6)), ["firstName"]);
  same(ids(M.suggest("Hi {LA", 6)), ["lastName"]);
  same(ids(M.suggest("Hi {n", 5)), ["fullName"]);
  assert.strictEqual(M.suggest("Hi {zz", 6), null);
  assert.strictEqual(M.suggest("Hi {firstName}", 14), null, "after the }");
  assert.strictEqual(M.suggest("Hi {firstName}", 13), null, "a finished macro");
  assert.strictEqual(M.suggest("Hi there", 8), null);
  assert.strictEqual(M.suggest("Hi { x", 6), null);
  // inside an unfinished macro, the part to replace runs to its end and takes a } already there
  const s = M.suggest("Dear {la}, hi", 7);
  same([ids(s), s.from, s.to], [["lastName"], 5, 9]);
  const s2 = M.suggest("Dear {lasting more", 7);
  same([ids(s2), s2 && s2.to], [null, null]);
  same(ids(M.suggest("{", 1)), ["firstName", "lastName", "fullName"]);
  assert.strictEqual(M.suggest("{", 99).from, 0, "a caret past the end counts as the end");
});
t("macros: what the macro at the caret does", () => {
  const ana = { who: "Ana Ruiz", person: { first: "Ana", last: "Ruiz", name: "Ana Ruiz" } };
  same(M.describe("Hi {firstName}", 5, ana), { level: "info", text: "{firstName}: their first name. For Ana Ruiz: Ana" });
  same(M.describe("Hi {firstName}", 14, ana), { level: "info", text: "{firstName}: their first name. For Ana Ruiz: Ana" }, "right after the }");
  same(M.describe("Hi {lastName}", 5, { person: { first: "Cher", last: "" } }), { level: "info", text: "{lastName}: their last name. Cher has none on LinkedIn." });
  same(M.describe("Hi {fullName}", 5), { level: "info", text: "{fullName}: their first and last name." });
  same(M.describe("Hi {firstName}", 5, { who: "Docs writers weekly", person: null }), { level: "info", text: "{firstName}: their first name. Docs writers weekly has no one name to use." });
  same(M.describe("Hi {frstName}", 5, ana).level, "error");
  assert.strictEqual(M.describe("Hi {firstName}", 3, ana), null, "before the {");
  assert.strictEqual(M.describe("Hi there", 2, ana), null);
});
t("tag macros: tags written as name: value", () => {
  const f = M.fieldsOf(["event: DevDays", "Company name:Contoso", "weekly", "design review", "event: DevDays", "name: Nick", ": x", "a b c: x", "toolongtobeaname-reallyreally: x", 5, null, "constructor: c", "__proto__: p"]);
  same(Object.keys(f).sort(), ["companyname", "constructor", "event", "name"], "a tag name starts with a letter");
  same([f.event.name, f.event.values, f.companyname.name, f.companyname.values, f.name.values, f.constructor.values], ["event", ["DevDays"], "Company name", ["Contoso"], ["Nick"], ["c"]]);
  same(M.fieldsOf(["event: A", "Event: B"]).event.values, ["A", "B"], "two values: unclear");
  // spaces around the colon and the value never count, so these are all one value
  const spaced = M.fieldsOf(["event:DevDays", "event: DevDays", "event: DevDays ", " event :  DevDays", "Event:\tDevDays\n", "event:\u00a0DevDays\u00a0", "\u200bevent:\u200b DevDays\ufeff"]);
  same([Object.keys(spaced), spaced.event.values, M.valueOf(spaced, "event")], [["event"], ["DevDays"], "DevDays"]);
  same(M.fieldsOf(["city: New   York ", "city:New York"]).city.values, ["New York"], "runs of spaces inside a value count as one");
  same(Object.keys(M.fieldsOf(["event:   ", "event:\u200b"])), [], "no value, no macro");
  assert.strictEqual(M.fill("At {tag:event}!", null, M.fieldsOf(["event:DevDays  "]), { fields: spaced }), "At DevDays!");
  same(Object.keys(M.sharedFields([M.fieldsOf(["event:DevDays"]), M.fieldsOf(["event: DevDays "]), M.fieldsOf([" event : DevDays"])])), ["event"], "people tagged with different spacing share the value");
  assert.strictEqual(M.valueOf(M.fieldsOf(["event: A", "Event: B"]), "event"), "");
  assert.strictEqual(M.valueOf(M.fieldsOf([]), "toString"), "");
  same(Object.keys(M.fieldsOf(undefined)), []);
  // what a new group shares: the same single value for everyone
  const shared = M.sharedFields([M.fieldsOf(["event: DevDays", "team: Docs", "x: 1"]), M.fieldsOf(["event: DevDays", "team: Docs", "x: 2"]), M.fieldsOf(["event: DevDays", "team: Docs", "team: Web"])]);
  same(Object.keys(shared), ["event"]);
  same(Object.keys(M.sharedFields([])), []);
});
t("macros: the filled-in text in parts, for the preview", () => {
  const ctx = { fields: M.fieldsOf(["event: DevDays", "team: Docs"]) };
  const fields = M.fieldsOf(["event: DevDays"]);
  const parts = M.fillParts("Hi {first} {lastName}, {tag:event} {tag:team} {frstName} {", { first: "Contoso Careers", last: "" }, fields, ctx);
  same(parts, [
    { text: "Hi " },
    { text: "Contoso Careers", raw: "{first}", missing: false, id: "firstName" },
    { text: " " },
    { text: "", raw: "{lastName}", missing: true, id: "lastName" },
    { text: ", " },
    { text: "DevDays", raw: "{tag:event}", missing: false, field: "event" },
    { text: " " },
    { text: "", raw: "{tag:team}", missing: true, field: "team" },
    { text: " " },
    { text: "{frstName}", error: true },
    { text: " {" },
  ], "a lone { is text");
  assert.strictEqual(parts.map((x) => x.text).join(""), M.fill("Hi {first} {lastName}, {tag:event} {tag:team} {frstName} {", { first: "Contoso Careers", last: "" }, fields, ctx));
  same(M.fillParts("", null, null), []);
  same(M.fillParts("{firstName}", null, null), [{ text: "", raw: "{firstName}", missing: true, id: "firstName" }], "no one person: nothing to put in");
});
t("tag macros: {tag:...} never clashes with the name macros", () => {
  const ctx = { fields: M.fieldsOf(["event: DevDays", "Company name: Contoso", "name: Nick", "first: Uno"]) };
  const tm = (text) => M.parse(text, ctx).macros.map((m) => [m.raw, m.id, m.field, m.diag ? m.diag.message : null]);
  same(tm("{tag:event} {TAG : Event} {{tag:event}} {tag:company name} {tag:Company_Name}"), [["{tag:event}", null, "event", null], ["{TAG : Event}", null, "event", null], ["{{tag:event}}", null, "event", null], ["{tag:company name}", null, "companyname", null], ["{tag:Company_Name}", null, "companyname", null]]);
  // a tag called "name" or "first" is only ever {tag:name} / {tag:first}
  same(tm("{name} {tag:name} {first} {tag:first}"), [["{name}", "fullName", null, null], ["{tag:name}", null, "name", null], ["{first}", "firstName", null, null], ["{tag:first}", null, "first", null]]);
  const conv = M.fieldsOf(["name: Nick", "first: Uno", "event: DevDays"]);
  assert.strictEqual(M.fill("{name}/{tag:name} {first}/{tag:first} at {tag:event}", { first: "Ana", last: "Ruiz" }, conv, ctx), "Ana Ruiz/Nick Ana/Uno at DevDays");
  // mistakes
  same(tm("{event}"), [["{event}", null, null, "Unknown macro {event}. Did you mean {tag:event}?"]]);
  same(tm("{tag:evnt}"), [["{tag:evnt}", null, null, "No conversation is tagged “evnt: …”. Did you mean {tag:event}?"]]);
  same(tm("{tag:team}"), [["{tag:team}", null, null, "No conversation is tagged “team: …” yet. Tag the conversations that way to use {tag:team}."]]);
  same(tm("{tag:}").map((x) => x[3].startsWith("Put a tag name after tag:")), [true]);
  same(tm("{tag:a b c}").map((x) => x[3].startsWith("Put a tag name after tag:")), [true]);
  same(tm("{tag:ev more"), [["{tag:ev", null, null, "Finish the macro: {tag:event}"]]);
  same(tm("{tag:event, more"), [["{tag:event", null, null, "Close the macro with }: {tag:event}"]]);
  same(tm("{tag:"), [["{tag:", null, null, "Finish the macro: {tag:Company name}, {tag:event}, {tag:first} or {tag:name}"]]);
  same(M.parse("{tag:x}").macros[0].diag.message, "No conversation is tagged “x: …” yet. Tag the conversations that way to use {tag:x}.", "no tags at all");
  same(M.parse("{tag:event} {firstName} {tag:event}", ctx).fields, ["event"]);
  same(M.parse("{tag:event} {firstName}", ctx).used, ["firstName"]);
});
t("tag macros: filling in, suggestions and what they are", () => {
  const ctx = { fields: M.fieldsOf(["event: DevDays", "event: Build", "Company name: Contoso", "Q3: hiring"]) };
  const conv = M.fieldsOf(["event: DevDays"]);
  assert.strictEqual(M.fill("At {tag:event}, {firstName}. {tag:Q3}", { first: "Ana" }, conv, ctx), "At DevDays, Ana. ");
  same(M.missing("At {tag:event} {tag:q3} {lastName}", { first: "Ana" }, conv, ctx), ["{lastName}", "{tag:Q3}"]);
  assert.strictEqual(M.fill("{tag:event}", null, M.fieldsOf(["event: A", "event: B"]), ctx), "", "two values fill in nothing; the dialog stops the send");
  assert.strictEqual(M.fill("{tag:event}", null, conv), "DevDays", "without a context, the conversation's own tags");
  const labels = (s) => (s ? s.items.map((i) => i.label) : null);
  same(labels(M.suggest("Hi {", 4, ctx)), ["{firstName}", "{lastName}", "{fullName}", "{tag:Company name}", "{tag:event}", "{tag:Q3}"]);
  same(labels(M.suggest("Hi {ev", 6, ctx)), ["{tag:event}"]);
  same(labels(M.suggest("Hi {tag:", 8, ctx)), ["{tag:Company name}", "{tag:event}", "{tag:Q3}"]);
  same(labels(M.suggest("Hi {tag:c", 9, ctx)), ["{tag:Company name}"]);
  same(labels(M.suggest("Hi {ta", 6, ctx)), ["{tag:Company name}", "{tag:event}", "{tag:Q3}"]);
  assert.strictEqual(M.suggest("Hi {tag:event}", 13, ctx), null, "finished");
  same(M.suggest("Hi {tag:ev}", 10, ctx).to, 11, "takes the } already there");
  assert.ok(M.suggest("Hi {ev", 6, ctx).items[0].detail.includes("event: DevDays"));
  same(M.describe("At {tag:event}", 6, { who: "Docs writers weekly", person: null, fields: conv }, ctx), { level: "info", text: "{tag:event}: from the conversation's “event: …” tag. For Docs writers weekly: DevDays" });
  same(M.describe("At {tag:event}", 6, { who: "Bo Chen", fields: M.fieldsOf([]) }, ctx).text, "{tag:event}: from the conversation's “event: …” tag. Bo Chen has no event tag.");
  same(M.describe("At {tag:event}", 6, { who: "Bo Chen", fields: M.fieldsOf(["event: A", "event: B"]) }, ctx).text, "{tag:event}: from the conversation's “event: …” tag. Bo Chen has more than one: A, B.");
  same(M.describe("At {tag:event}", 6, { who: "Everyone", fields: conv, shared: true }, ctx).text, "{tag:event}: from the “event: …” tag that everyone shares. For Everyone: DevDays");
});
t("macros: random text never throws, covers every character once and stays fast", () => {
  const alphabet = ["{", "}", "{{", "}}", "first", "Name", "last", "full", " ", "\n", "x", "_", "-", "é", "😀", "constructor", "__proto__", ":", "$&", "tag:", "event", "TAG :"];
  const ctx = { fields: M.fieldsOf(["event: DevDays", "x: y", "constructor: c"]) };
  const conv = M.fieldsOf(["event: DevDays", "constructor: c"]);
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const ana = { first: "Ana", last: "Ruiz", name: "Ana Ruiz" };
  for (let i = 0; i < 4000; i++) {
    let s = "";
    const n = Math.floor(rnd() * 14);
    for (let k = 0; k < n; k++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    const caret = Math.floor(rnd() * (s.length + 1));
    const p = M.parse(s, ctx);
    assert.strictEqual(p.tokens.map((x) => x.raw).join(""), s, JSON.stringify(s));
    let at = 0;
    for (const tk of p.tokens) { assert.strictEqual(tk.start, at, JSON.stringify(s)); at = tk.end; }
    // every macro that has a name is replaced, and nothing else changes
    const filled = M.fill(s, ana, conv, ctx);
    assert.strictEqual(filled, p.tokens.map((x) => (x.diag || x.type === "text" ? x.raw : x.id ? { firstName: "Ana", lastName: "Ruiz", fullName: "Ana Ruiz" }[x.id] : { event: "DevDays", x: "", constructor: "c" }[x.field])).join(""), JSON.stringify(s));
    M.suggest(s, caret, ctx);
    M.describe(s, caret, { who: "Ana Ruiz", person: ana, fields: conv }, ctx);
    M.missing(s, ana, conv, ctx);
  }
  const long = ("Hi {firstName}, about {lastName} {x} { y } {first\n").repeat(200);
  const t0 = Date.now();
  M.fill(long, ana);
  M.suggest(long, long.length);
  assert.ok(Date.now() - t0 < 200, "long message took " + (Date.now() - t0) + "ms");
});

// ---------------------------------------------------------------- encryption
const CHEAP = { kdf: { name: "argon2id", t: 1, p: 1, m: 64 } };
const codeOfVault = async (p) => { try { await p; return "ok"; } catch (e) { return e.code || "threw:" + e.message; } };
const b64 = (u8) => V.toB64(u8);

t("vault: the passphrase and the recovery key both open it; nothing else does", async () => {
  const made = await V.create("correct horse battery", CHEAP);
  assert.ok(V.isVault(made.meta));
  assert.match(made.recovery, /^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$/);
  assert.strictEqual(made.raw.length, 32);
  assert.strictEqual(b64(await V.unlock(made.meta, "correct horse battery")), b64(made.raw));
  assert.strictEqual(await codeOfVault(V.unlock(made.meta, "correct horse batterY")), "wrong-passphrase");
  // the recovery key can be typed in lower case, with spaces, or with 0/1/8 for O/I/B
  const sloppy = made.recovery.toLowerCase().replace(/-/g, " ").replace(/o/g, "0").replace(/i/g, "1").replace(/b/g, "8");
  assert.strictEqual(b64(await V.unlockWithRecovery(made.meta, sloppy)), b64(made.raw));
  const wrong = made.recovery.replace(/^./, (c) => (c === "A" ? "B" : "A"));
  assert.strictEqual(await codeOfVault(V.unlockWithRecovery(made.meta, wrong)), "wrong-recovery");
  assert.strictEqual(await codeOfVault(V.unlockWithRecovery(made.meta, "ABCD-EFGH")), "wrong-recovery");
  assert.strictEqual(await codeOfVault(V.create("too short", CHEAP)), "short-passphrase");
  // nothing in the record gives the data key away
  const text = JSON.stringify(made.meta);
  assert.ok(!text.includes(b64(made.raw)) && !text.includes(made.recovery) && !text.includes("correct horse"));
  // a damaged record is recognised as such
  for (const bad of [null, {}, Object.assign({}, made.meta, { v: 2 }), Object.assign({}, made.meta, { check: undefined })]) {
    assert.strictEqual(V.isVault(bad), false);
    assert.strictEqual(await codeOfVault(V.unlock(bad, "correct horse battery")), "bad-vault");
  }
  assert.strictEqual(await codeOfVault(V.unlock(Object.assign({}, made.meta, { kdf: Object.assign({}, made.meta.kdf, { name: "pbkdf2" }) }), "correct horse battery")), "bad-vault");
});

t("vault: Argon2id with RFC 9106's settings by default, matching the reference implementation", async () => {
  assert.deepStrictEqual(V.KDF, { name: "argon2id", t: 3, p: 4, m: 65536 });
  const made = await V.create("a long enough passphrase");
  assert.deepStrictEqual([made.meta.kdf.t, made.meta.kdf.p, made.meta.kdf.m, V.fromB64(made.meta.kdf.salt).length], [3, 4, 65536, 16]);
  assert.strictEqual(made.meta.lockAfterMin, 30);
  // hash-wasm against argon2-cffi (the C reference code): password, salt 00..0f, t=3, m=64 MiB, p=1
  const out = await window.hashwasm.argon2id({ password: "correct horse battery staple", salt: new Uint8Array(16).map((_, i) => i), parallelism: 1, iterations: 3, memorySize: 65536, hashLength: 32, outputType: "hex" });
  assert.strictEqual(out, "0d1a3c6523c8f06e4e0af9c515aa5b5448cfebd6838f2d52c3d8b6ef8ddc3c2e");
});

t("vault: a new passphrase keeps the data key and the recovery key; the old one stops working", async () => {
  const made = await V.create("first passphrase here", CHEAP);
  const next = await V.rewrap(made.meta, made.raw, "second passphrase here");
  assert.notStrictEqual(next.kdf.salt, made.meta.kdf.salt);
  assert.deepStrictEqual([next.kdf.t, next.kdf.p, next.kdf.m], [3, 4, 65536], "weak settings are raised to the current ones");
  assert.strictEqual(b64(await V.unlock(next, "second passphrase here")), b64(made.raw));
  assert.strictEqual(await codeOfVault(V.unlock(next, "first passphrase here")), "wrong-passphrase");
  assert.strictEqual(b64(await V.unlockWithRecovery(next, made.recovery)), b64(made.raw));
  assert.strictEqual(await codeOfVault(V.rewrap(made.meta, made.raw, "short")), "short-passphrase");
  assert.strictEqual(await V.matches(next, made.raw), true);
  assert.strictEqual(await V.matches(next, new Uint8Array(32)), false);
  assert.strictEqual(await V.matches(next, "not bytes"), false);
});

t("vault: stored values are encrypted, tied to their name and checked", async () => {
  const c = await V.cipher(new Uint8Array(32).fill(7));
  const value = { "urn:li:fsd_profile:A1": { name: "Ana Ruiz", note: "Ask about the style guide ✓" } };
  const a = await c.encrypt("notes", value), b = await c.encrypt("notes", value);
  assert.ok(V.isSealed(a) && a !== b, "a new IV each time");
  assert.ok(!a.includes("Ana Ruiz") && !Buffer.from(a.slice(5), "base64").toString("latin1").includes("Ana Ruiz"));
  same(await c.decrypt("notes", a), value);
  same(await c.decrypt("notes", await c.encryptText("notes", JSON.stringify(value))), value);
  assert.notStrictEqual(await codeOfVault(c.decrypt("tags", a)), "ok", "moved to another key");
  const bytes = Buffer.from(a.slice(5), "base64");
  bytes[20] ^= 1;
  assert.notStrictEqual(await codeOfVault(c.decrypt("notes", "lim1:" + bytes.toString("base64"))), "ok", "changed on disk");
  assert.strictEqual(await codeOfVault(c.decrypt("notes", JSON.stringify(value))), "not-sealed");
  const other = await V.cipher(new Uint8Array(32).fill(8));
  assert.notStrictEqual(await codeOfVault(other.decrypt("notes", a)), "ok", "another key");
  same(await c.decrypt("me", await c.encrypt("me", undefined)), null);
});

t("store: data stored unencrypted by an older version is encrypted in one write", async () => {
  const old = {
    me: { urn: ME, first: "Sloan", last: "Haywood" },
    conversations: { c1: { urn: "c1", title: "Ana Ruiz" } },
    notes: { c1: "Ask about the style guide" },
    tags: { c1: ["weekly"] },
    sendLog: [{ at: 1, to: "Ana" }],
    prefs: { query: "is:unread" },
    queryIds: { messages: "messengerMessages.abc" },
  };
  const area = STORE.memoryArea(JSON.parse(JSON.stringify(old)));
  const sets = [];
  const realSet = area.set;
  area.set = async (o) => { sets.push(Object.keys(o).sort()); return realSet(o); };
  const made = await V.create("migrate me please", CHEAP);
  const s = STORE.createStore(area);
  s.setCipher(await V.cipher(made.raw));
  const d = await s.load({ vault: made.meta });
  same([d.me, d.conversations, d.notes, d.tags, d.sendLog, d.prefs.query], [old.me, old.conversations, old.notes, old.tags, old.sendLog, "is:unread"]);
  assert.deepStrictEqual(sets, [["conversations", "me", "notes", "prefs", "sendLog", "tags", "vault"]], "one write with the vault record");
  const mem = area._mem;
  for (const k of ["me", "conversations", "notes", "tags", "sendLog", "prefs"]) assert.ok(V.isSealed(mem[k]), k);
  same(mem.queryIds, old.queryIds, "LinkedIn's query versions stay as they are (bridge.js writes them)");
  assert.ok(!JSON.stringify(mem).includes("Ana Ruiz") && !JSON.stringify(mem).includes("style guide"));
  // loading again reads the encrypted values and writes nothing
  const s2 = STORE.createStore(area);
  s2.setCipher(await V.cipher(made.raw));
  same((await s2.load()).notes, old.notes);
  assert.strictEqual(sets.length, 1);
  // later saves are encrypted too
  s2.data.notes.c2 = "new note";
  await s2.save("notes");
  assert.ok(V.isSealed(mem.notes));
  same(await (await V.cipher(made.raw)).decrypt("notes", mem.notes), { c1: "Ask about the style guide", c2: "new note" });
  // a fresh install has nothing to encrypt: only the vault record is written
  const empty = STORE.memoryArea({});
  const s3 = STORE.createStore(empty);
  s3.setCipher(await V.cipher(made.raw));
  await s3.load({ vault: made.meta });
  assert.deepStrictEqual(Object.keys(empty._mem), ["vault"]);
});

t("store: if encrypting fails, the old data is left exactly as it was", async () => {
  const old = { notes: { c1: "keep me" }, tags: { c1: ["x"] } };
  const area = STORE.memoryArea(JSON.parse(JSON.stringify(old)));
  area.set = async () => { throw new Error("QuotaExceededError"); };
  const made = await V.create("migrate me please", CHEAP);
  const s = STORE.createStore(area);
  s.setCipher(await V.cipher(made.raw));
  assert.strictEqual(await codeOfVault(s.load({ vault: made.meta })), "threw:QuotaExceededError");
  same(area._mem, old);
  // a cipher whose copies don't decrypt back is caught before anything is written
  const area2 = STORE.memoryArea(JSON.parse(JSON.stringify(old)));
  const good = await V.cipher(made.raw);
  const s2 = STORE.createStore(area2);
  s2.setCipher({ isSealed: V.isSealed, encrypt: good.encrypt.bind(good), encryptText: good.encryptText, decrypt: async () => ({ different: true }) });
  assert.match(await codeOfVault(s2.load({ vault: made.meta })), /did not check out/);
  same(area2._mem, old);
});

t("store: a value that can't be decrypted is left out and reported", async () => {
  const made = await V.create("migrate me please", CHEAP);
  const c = await V.cipher(made.raw);
  const area = STORE.memoryArea({ notes: await c.encrypt("notes", { c1: "fine" }), tags: await c.encrypt("notes", { c1: ["moved"] }), vault: made.meta });
  const s = STORE.createStore(area, { cipher: c });
  const d = await s.load();
  same([d.notes, d.tags, s.unreadable], [{ c1: "fine" }, {}, ["tags"]]);
  // without the key, encrypted values are not mistaken for data
  const d2 = await STORE.createStore(STORE.memoryArea({ notes: await c.encrypt("notes", { c1: "x" }) })).load();
  same(d2.notes, {});
});

t("store: with a writer, values are handed over at once, in order, even as the page closes", async () => {
  const made = await V.create("migrate me please", CHEAP);
  const c = await V.cipher(made.raw);
  const handed = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const area = STORE.memoryArea({});
  const s = STORE.createStore(area, { cipher: c, writer: (key, json) => { handed.push([key, json]); return gate; } });
  await s.load();
  s.data.notes.c1 = "one";
  s.save("notes", 60000);
  s.data.notes.c1 = "two";
  s.data.queryIds = { messages: "q" };
  const flushed = s.flush();
  s.save("queryIds");
  assert.deepStrictEqual(handed, [["notes", JSON.stringify({ c1: "two" })]], "handed over synchronously, with the latest value");
  let done = false;
  flushed.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(done, false, "flush waits for the writer");
  release();
  await flushed;
  same((await area.get("queryIds")).queryIds, { messages: "q" }, "unencrypted keys are written here");
  // a writer that fails is reported like a failed write
  let reported = null;
  const s2 = STORE.createStore(STORE.memoryArea({}), { cipher: c, writer: () => { throw new Error("dead object"); }, onError: (e, k) => { reported = k + ": " + e.message; } });
  await s2.load();
  await s2.save("tags");
  assert.strictEqual(reported, "tags: dead object");
});

t("store: writes of one key land in the order they were made", async () => {
  const made = await V.create("migrate me please", CHEAP);
  const c = await V.cipher(made.raw);
  const area = STORE.memoryArea({});
  // the first encryption is slow, the second fast
  let first = true;
  const slow = { isSealed: V.isSealed, decrypt: c.decrypt, encrypt: async (k, v) => { if (first) { first = false; await new Promise((r) => setTimeout(r, 30)); } return c.encrypt(k, v); } };
  const s = STORE.createStore(area, { cipher: slow });
  await s.load();
  s.data.notes = { c1: "old" };
  const a = s.save("notes");
  s.data.notes = { c1: "new" };
  const b = s.save("notes");
  await Promise.all([a, b]);
  same(await c.decrypt("notes", area._mem.notes), { c1: "new" });
});

t("vault: without a passphrase the key is stored with the data; turning one off keeps the key", async () => {
  const dev = await V.createDevice();
  assert.ok(V.isVault(dev.meta) && !V.hasPassphrase(dev.meta) && dev.meta.mode === "device");
  assert.strictEqual(b64(await V.deviceKey(dev.meta)), b64(dev.raw));
  assert.strictEqual(await codeOfVault(V.deviceKey(Object.assign({}, dev.meta, { key: b64(new Uint8Array(32)) }))), "bad-vault", "a key that doesn't match the check");
  assert.strictEqual(await codeOfVault(V.deviceKey(Object.assign({}, dev.meta, { key: undefined }))), "bad-vault");
  assert.strictEqual(await codeOfVault(V.unlock(dev.meta, "any passphrase at all")), "bad-vault");
  assert.strictEqual(await codeOfVault(V.unlockWithRecovery(dev.meta, "IMHC-VWTK-26UI-XXUG-SGEQ-DPYH-FVL7-X7RV")), "bad-vault");
  assert.strictEqual(await codeOfVault(V.rewrap(dev.meta, dev.raw, "a new passphrase here")), "bad-vault");
  const made = await V.create("correct horse battery", CHEAP);
  assert.ok(V.hasPassphrase(made.meta));
  const off = await V.toDevice(made.meta, made.raw);
  assert.deepStrictEqual([off.mode, off.createdAt, off.kdf, off.pass, off.rec], ["device", made.meta.createdAt, undefined, undefined, undefined]);
  assert.strictEqual(b64(await V.deviceKey(off)), b64(made.raw));
});

t("store: turning a passphrase on encrypts everything again under a new key, in one write", async () => {
  const dev = await V.createDevice();
  const oldC = await V.cipher(dev.raw);
  const area = STORE.memoryArea({ vault: dev.meta, notes: await oldC.encrypt("notes", { c1: "n" }), tags: await oldC.encrypt("tags", { c1: ["t"] }), queryIds: { messages: "q" } });
  const s = STORE.createStore(area, { cipher: oldC });
  await s.load();
  const made = await V.create("a new passphrase here", CHEAP);
  const newC = await V.cipher(made.raw);
  const sets = [];
  const realSet = area.set;
  let during = null;
  area.set = async (o) => {
    sets.push(Object.keys(o).sort().join(","));
    // a change made while the new copies are being written is held, then written under the new key
    if (!during) { during = true; s.data.notes.c2 = "typed meanwhile"; s.save("notes"); }
    return realSet(o);
  };
  await s.rekey(newC, null, { vault: made.meta });
  await s.flush();
  assert.strictEqual(sets[0], STORE.KEYS.filter((k) => k !== "queryIds").concat("vault").sort().join(","), "every key and the vault record in one write");
  assert.deepStrictEqual(sets.slice(1), ["notes"], "the held change is written after");
  same(await newC.decrypt("notes", area._mem.notes), { c1: "n", c2: "typed meanwhile" });
  same(await newC.decrypt("tags", area._mem.tags), { c1: ["t"] });
  assert.notStrictEqual(await codeOfVault(oldC.decrypt("tags", area._mem.tags)), "ok", "the old key no longer opens anything");
  same(area._mem.queryIds, { messages: "q" });
  assert.strictEqual(area._mem.vault.mode, "passphrase");
  // if the write fails, the old key stays in use, and changes made meanwhile are still saved
  const area2 = STORE.memoryArea({ vault: dev.meta, notes: await oldC.encrypt("notes", { c1: "n" }) });
  const s2 = STORE.createStore(area2, { cipher: oldC });
  await s2.load();
  const set2 = area2.set;
  area2.set = async (o) => { if (o.vault) { s2.data.notes.c3 = "kept"; s2.save("notes"); throw new Error("QuotaExceededError"); } return set2(o); };
  assert.strictEqual(await codeOfVault(s2.rekey(newC, null, { vault: made.meta })), "threw:QuotaExceededError");
  await s2.flush();
  same(await oldC.decrypt("notes", area2._mem.notes), { c1: "n", c3: "kept" });
  assert.strictEqual(area2._mem.vault.mode, "device");
});

t("writer: encrypts in the background page, in order; forgets a key left unused", async () => {
  const made = await V.create("migrate me please", CHEAP);
  const local = STORE.memoryArea({ vault: Object.assign({}, made.meta, { lockAfterMin: 30 }) });
  const session = STORE.memoryArea({});
  global.browser = { storage: { local, session } };
  try {
    const key = b64(made.raw);
    await Promise.all([W.save("notes", JSON.stringify({ c1: "a" }), key), W.save("notes", JSON.stringify({ c1: "b" }), key)]);
    same(await (await V.cipher(made.raw)).decrypt("notes", local._mem.notes), { c1: "b" });
    const now = Date.now();
    await session.set({ vaultKey: key, vaultSeen: now - 30 * 60000 });
    assert.strictEqual(await W.forgetIdleKey(now), false, "a minute's grace for the open page");
    await session.set({ vaultSeen: now - 32 * 60000 });
    assert.strictEqual(await W.forgetIdleKey(now), true);
    assert.deepStrictEqual(Object.keys(session._mem), []);
    assert.strictEqual(await W.forgetIdleKey(now), false, "nothing to forget");
    // "when Firefox closes" keeps it; "when this tab closes" or no vault never keeps it
    await session.set({ vaultKey: key, vaultSeen: 0 });
    await local.set({ vault: Object.assign({}, made.meta, { lockAfterMin: 0 }) });
    assert.strictEqual(await W.forgetIdleKey(now), false);
    await local.set({ vault: Object.assign({}, made.meta, { lockAfterMin: -1 }) });
    assert.strictEqual(await W.forgetIdleKey(now), true);
    await session.set({ vaultKey: key, vaultSeen: now });
    await local.remove("vault");
    assert.strictEqual(await W.forgetIdleKey(now), true);
    await session.set({ vaultKey: key, vaultSeen: now });
    await local.set({ vault: await V.toDevice(made.meta, made.raw) });
    assert.strictEqual(await W.forgetIdleKey(now), true, "without a passphrase nothing is kept in memory");
  } finally {
    delete global.browser;
  }
});

// ---------------------------------------------------------------- files that messages carry
const FILE_URL = "https://www.linkedin.com/dms/prv/vid/v2/D560AQ/messaging-attachmentFile/0?m=AQ&ne=1&v=beta&t=x";
t("media: files, pictures, videos, voice messages and GIFs are read from a message", () => {
  const m = L.normMessage({ entityUrn: "m1", deliveredAt: 1, body: { text: "" }, renderContent: [
    { file: { assetUrn: ASSET, byteSize: 1239077, name: " plan.pdf ", mediaType: "application/pdf", url: FILE_URL, _type: "com.linkedin.messenger.FileAttachment" } },
    { vectorImage: { rootUrl: "https://www.linkedin.com/dms/prv/image/v2/X/messaging-image-720/", artifacts: [{ width: 100, height: 75, fileIdentifyingUrlPathSegment: "small", expiresAt: 5 }, { width: 720, height: 540, fileIdentifyingUrlPathSegment: "large", expiresAt: 9 }, null] } },
    { video: { progressiveStreams: [{ width: 320, height: 180, size: 10, mediaType: "video/mp4", streamingLocations: [{ url: "https://www.linkedin.com/dms/v/low" }] },
      { width: 1280, height: 720, size: 99, mediaType: "video/mp4", streamingLocations: [{ url: "javascript:x" }, { url: "https://www.linkedin.com/dms/v/high" }] },
      { width: 4000, height: 4000, streamingLocations: [{ url: "https://evil.example/v" }] }] } },
    { audio: { url: "https://www.linkedin.com/dms/a/1", duration: 4000 } },
    { externalMedia: { title: "Thumbs up", media: { url: "https://media.licdn.com/gif/1" } } },
    { hostUrnData: { type: "RECRUITER_INMAIL", hostUrn: "urn:li:fsd_profile:X" } },
    { file: { name: "x\u0000.pdf", url: "https://evil.example/x.pdf", byteSize: -4, mediaType: "text/html<script>" } },
    { vectorImage: { rootUrl: "https://www.linkedin.com/dms/i/", artifacts: [] } },
    null, "x",
  ] }, ME);
  same(m.media, [
    { kind: "file", name: "plan.pdf", size: 1239077, type: "application/pdf", url: FILE_URL },
    { kind: "image", name: "", size: 0, type: "", url: "https://www.linkedin.com/dms/prv/image/v2/X/messaging-image-720/large", expires: 9 },
    { kind: "video", name: "", size: 99, type: "video/mp4", url: "https://www.linkedin.com/dms/v/high" },
    { kind: "audio", name: "", size: 0, type: "", url: "https://www.linkedin.com/dms/a/1" },
    { kind: "gif", name: "Thumbs up", size: 0, type: "image/gif", url: "https://media.licdn.com/gif/1" },
    { kind: "file", name: "x.pdf", size: 0, type: "", url: null },
    { kind: "image", name: "", size: 0, type: "", url: null },
  ]);
  assert.deepStrictEqual([m.files, m.attachments], [["plan.pdf", "x\u0000.pdf"], 10]);
  assert.strictEqual("media" in L.normMessage({ renderContent: [{ hostUrnData: {} }] }, ME), false, "a shared post is not an attachment");
  assert.strictEqual("media" in L.normMessage({ body: { text: "hi" } }, ME), false);
  assert.strictEqual(L.mediaOf(Array.from({ length: 15 }, () => ({ audio: {} }))).length, 10);
  same([L.mediaOf("nope"), L.mediaOf(null)], [[], []]);
  // the conversation list keeps them for the latest message too
  same(L.normConversation({ entityUrn: CONV, messages: { elements: [{ entityUrn: "m2", deliveredAt: 2, renderContent: [{ audio: { url: "https://www.linkedin.com/dms/a/2" } }] }] } }, ME).last.media, [{ kind: "audio", name: "", size: 0, type: "", url: "https://www.linkedin.com/dms/a/2" }]);
});
t("media: names, the kinds Firefox shows in a tab, and what files are saved as", () => {
  for (const type of ["application/pdf", "Application/PDF; charset=x", "image/jpeg", "image/png", "image/gif", "video/mp4", "audio/mp4", "audio/mpeg", "text/plain"]) assert.ok(L.viewable(type), type);
  for (const type of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/xml", "application/javascript", "video/quicktime", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "", null, 5]) assert.ok(!L.viewable(type), String(type));
  assert.deepStrictEqual([L.viewable("", "plan.PDF"), L.viewable("application/octet-stream", "photo.jpg"), L.viewable("", "page.html"), L.viewable("", "x.svg"), L.viewable("text/html", "x.pdf")], [true, true, false, false, false]);
  for (const name of ["constructor", "x.constructor", "x.toString", "x.__proto__", "x.hasOwnProperty", "", null]) assert.strictEqual(L.typeFromName(name), "", String(name));
  assert.deepStrictEqual([L.cleanType(" Image/PNG ; q=1"), L.cleanType("text/html<b>"), L.cleanType(null)], ["image/png", "", ""]);
  const day = new Date(2026, 11, 3, 15).getTime();
  assert.deepStrictEqual([
    L.mediaFileName({ kind: "file", name: "plan.pdf" }, "application/pdf", day),
    L.mediaFileName({ kind: "file", name: "../../etc/passwd" }, "", day),
    L.mediaFileName({ kind: "file", name: "C:\\Users\\a\\x.pdf" }, "", day),
    L.mediaFileName({ kind: "file", name: "report" }, "application/pdf", day),
    L.mediaFileName({ kind: "file", name: "  ...  " }, "text/plain", day),
    L.mediaFileName({ kind: "image" }, "image/jpeg", day),
    L.mediaFileName({ kind: "audio" }, "audio/mp4", day),
    L.mediaFileName({ kind: "video", type: "video/mp4" }, "", day),
    L.mediaFileName({ kind: "gif", name: "Thumbs up" }, "image/gif", day),
    L.mediaFileName({ kind: "odd" }, "text/html", day),
    L.mediaFileName(null, "constructor/x", day),
  ], ["plan.pdf", "_.._etc_passwd", "C_Users_a_x.pdf", "report.pdf", "LinkedIn file 2026-12-03.txt", "LinkedIn picture 2026-12-03.jpg", "LinkedIn voice message 2026-12-03.m4a", "LinkedIn video 2026-12-03.mp4", "Thumbs up.gif", "LinkedIn attachment 2026-12-03", "LinkedIn attachment 2026-12-03"]);
  assert.strictEqual(L.mediaFileName({ kind: "file", name: "x".repeat(300) }, "", day).length, 200);
  assert.deepStrictEqual([L.mediaLabel({ kind: "image" }), L.mediaLabel({ kind: "file", name: "a.pdf" }), L.mediaLabel({ kind: "audio" }), L.mediaLabel(null), L.mediaLabel({ kind: "toString" })], ["Picture", "a.pdf", "Voice message", "Attachment", "Attachment"]);
});
t("requests: a message's file is fetched through the LinkedIn tab", async () => {
  const buf = new Uint8Array([1, 2, 3]).buffer;
  const x = clientWith(() => ({ status: 200, data: buf, contentType: "application/pdf; charset=binary" }));
  const got = await x.c.getMedia(FILE_URL);
  same([got.type, got.data.byteLength], ["application/pdf", 3]);
  same(x.calls, [{ kind: "li-file", url: FILE_URL }]);
  const run = (res, url) => codeOf(clientWith(() => res).c.getMedia(url || FILE_URL));
  const LICDN = "https://media.licdn.com/dms/image/x";
  for (const [res, code, url] of [
    [{ status: 401 }, "link-expired"], [{ status: 403 }, "link-expired"], [{ status: 404 }, "link-expired"], [{ status: 410 }, "link-expired"],
    [{ status: 429 }, "rate-limited"], [{ status: 999 }, "rate-limited"], [{ status: 500 }, "http"], [{ status: 400 }, "http"],
    [{ status: 200, redirected: true }, "signed-out"], [{ status: 200, data: buf, contentType: "text/html; charset=utf-8" }, "signed-out"],
    [{ status: 200, data: "AAA" }, "parse"], [{ status: 200 }, "parse"],
    [{ status: 0, error: "NetworkError" }, "network"], [{ status: 0, error: "NetworkError" }, "fetch-here-failed", LICDN],
    [{ status: 200, tooLarge: true, size: 5 }, "fetch-here-failed"], [{ status: 0, invalid: true, error: "no" }, "fetch-here-failed"],
    [undefined, "no-tab"], [{}, "no-tab"],
    [{ status: 200, data: buf }, "no-link", "https://evil.example/dms/x"], [{ status: 200, data: buf }, "no-link", "http://www.linkedin.com/dms/x"], [{ status: 200, data: buf }, "no-link", "javascript:x"],
  ]) assert.strictEqual(await run(res, url), code, JSON.stringify([res, url]));
  assert.strictEqual(await codeOf(L.createClient(async () => { throw new Error("tab closed"); }).getMedia(FILE_URL)), "no-tab");
  const none = clientWith(() => ({ status: 200, data: buf }));
  await codeOf(none.c.getMedia(null));
  assert.strictEqual(none.calls.length, 0, "no request without a LinkedIn link");
});
t("bridge file: a message's file is fetched with your session, and only LinkedIn's", async () => {
  const bytes = new Uint8Array([37, 80, 68, 70]).buffer;
  let x = bridge({ fetch: () => ({ status: 200, bytes, headers: { "content-type": "application/pdf", "content-length": "4" } }) });
  let r = await x.api.handleFile({ kind: "li-file", url: FILE_URL });
  assert.deepStrictEqual([r.status, r.contentType, r.data.byteLength, Array.from(new Uint8Array(r.data))], [200, "application/pdf", 4, [37, 80, 68, 70]]);
  assert.notStrictEqual(r.data, bytes, "a copy of its own");
  const [[u, init]] = x.log.fetch;
  same([u, init.method, init.credentials, Object.keys(init).sort()], [FILE_URL, "GET", "include", ["credentials", "method"]]);
  // LinkedIn's picture servers: without your session
  x = bridge({ fetch: () => ({ status: 200, bytes, headers: {} }) });
  r = await x.api.handleFile({ url: "https://media.licdn.com/dms/image/x" });
  same([r.status, r.contentType, x.log.fetch[0][1].credentials], [200, "", "omit"]);
  // the page's own fetch is used when there is one
  x = bridge({ content: () => ({ status: 200, bytes, headers: {} }) });
  r = await x.api.handleFile({ url: FILE_URL });
  same([r.status, x.log.page.length, x.log.fetch.length], [200, 1, 0]);
  // anything else is turned away without a request
  for (const url of ["https://www.linkedin.com/voyager/api/me", "https://www.linkedin.com/feed/", "https://www.linkedin.com/dmsx/a", "http://www.linkedin.com/dms/x", "https://user:pw@www.linkedin.com/dms/x", "https://evil.example/dms/x",
    "https://www.linkedin.com.evil.example/dms/x", "https://licdn.com.evil.example/x", "https://evillicdn.com/x", "https://licdn.com/x", "http://media.licdn.com/x", "javascript:alert(1)", "", null, 5]) {
    x = bridge({ fetch: () => ({ status: 200, bytes }) });
    r = await x.api.handleFile({ url });
    assert.deepStrictEqual([r.status, r.invalid, x.log.fetch.length], [0, true, 0], String(url));
  }
  assert.strictEqual((await bridge().api.handleFile(null)).invalid, true);
  // LinkedIn's answers
  for (const [answer, want] of [
    [{ status: 401 }, { status: 401 }],
    [{ status: 403 }, { status: 403 }],
    [{ status: 200, redirected: true, url: "https://www.linkedin.com/uas/login" }, { status: 200, redirected: true }],
    [{ status: 200, bytes, headers: { "content-length": String(100 * 1024 * 1024 + 1) } }, { status: 200, tooLarge: true, size: 100 * 1024 * 1024 + 1 }],
  ]) {
    x = bridge({ fetch: () => answer });
    same(await x.api.handleFile({ url: FILE_URL }), want, JSON.stringify(answer));
  }
  // a move within LinkedIn's file store is followed
  x = bridge({ fetch: () => ({ status: 200, redirected: true, url: "https://www.linkedin.com/dms/prv/other", bytes, headers: {} }) });
  assert.strictEqual((await x.api.handleFile({ url: FILE_URL })).data.byteLength, 4);
  // the connection fails, or the body can't be read
  x = bridge({ fetch: () => { throw new TypeError("NetworkError"); } });
  same(await x.api.handleFile({ url: FILE_URL }), { status: 0, error: "NetworkError" });
  x = bridge({ fetch: () => ({ status: 200, bytes: null, headers: {} }) });
  x.sandbox.fetch = async () => ({ status: 200, ok: true, redirected: false, url: FILE_URL, headers: { get: () => null }, arrayBuffer: async () => { throw new Error("aborted"); } });
  same(await x.api.handleFile({ url: FILE_URL }), { status: 0, error: "aborted" });
});
t("bridge file: reached through the extension's messages", async () => {
  const x = bridge({ browser: true, fetch: () => ({ status: 200, bytes: new ArrayBuffer(2), headers: {} }) });
  const r = await x.log.listeners[0]({ kind: "li-file", url: FILE_URL }, { id: "ext@id" });
  assert.strictEqual(r.data.byteLength, 2);
  assert.strictEqual(x.log.listeners[0]({ kind: "li-file", url: FILE_URL }, { id: "someone-else" }), undefined);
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
