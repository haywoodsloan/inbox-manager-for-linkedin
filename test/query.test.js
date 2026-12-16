const assert = require("assert");
global.window = {};
require(require("path").join(__dirname, "..", "src", "app", "lib", "query.js"));
const Q = window.LIM.query;
let n = 0; const t = (name, fn) => { fn(); n++; };

t("tokenize filters, neg, phrases", () => {
  const toks = Q.tokenize('folder:other -tag:"weekly sync" "budget review" hello').filter(x=>x.type!=="ws");
  assert.deepStrictEqual(toks.map(x=>x.type), ["filter","filter","phrase","term"]);
  assert.strictEqual(toks[1].neg, true); assert.strictEqual(toks[1].value, "weekly sync");
  assert.strictEqual(toks[2].value, "budget review");
});
t("unknown key suggests", () => {
  const p = Q.parse("fldr:other");
  assert.strictEqual(p.errors.length, 1);
  assert.match(p.errors[0].diag.message, /Did you mean folder/);
});
t("bad value", () => {
  const p = Q.parse("from:you");
  assert.strictEqual(p.errors.length, 1);
  assert.match(p.errors[0].diag.message, /from: takes me, them/);
});
t("dates", () => {
  const now = new Date(2026, 11, 10, 12).getTime();
  assert.strictEqual(Q.parseDate("7d", now), now - 7*86400000);
  assert.ok(Q.parseDate("2026-12-01", now));
  assert.strictEqual(Q.parseDate("2026-13-01", now), null);
  assert.strictEqual(Q.parse("since:soon").errors.length, 1);
});
t("compile + match", () => {
  const convs = [
    { urn:"a", folder:"focused", unread:1, read:false, group:false, lastActivityAt: Date.now(), name:"Ana Ruiz" },
    { urn:"b", folder:"other", unread:0, read:true, group:true, lastActivityAt: Date.now()-40*86400000, name:"Bo Chen" },
  ];
  const views = { a:{blob:"ana ruiz\nbudget review", names:"ana ruiz", status:"you", tags:["Weekly"], hasNote:false, hasThread:true, degree:1},
                  b:{blob:"bo chen\nlunch", names:"bo chen", status:"them", tags:[], hasNote:true, hasThread:false, degree:2} };
  const run = (q) => { const p=Q.parse(q); const f=Q.compile(p, c=>views[c.urn]); return convs.filter(f).map(c=>c.urn).join(","); };
  assert.strictEqual(run(""), "a,b");
  assert.strictEqual(run("from:them"), "a");
  assert.strictEqual(run("from:me"), "b");
  assert.strictEqual(run("is:unread"), "a");
  assert.strictEqual(run("-is:unread"), "b");
  assert.strictEqual(run("folder:other"), "b");
  assert.strictEqual(run("tag:weekly"), "a");
  assert.strictEqual(run("-tag:weekly"), "b");
  assert.strictEqual(run("since:30d"), "a");
  assert.strictEqual(run("before:30d"), "b");
  assert.strictEqual(run('"budget review"'), "a");
  assert.strictEqual(run("BUDGET"), "a");
  assert.strictEqual(run("has:notes"), "b");
  assert.strictEqual(run("degree:2"), "b");
  assert.strictEqual(run('name:"bo"'), "b");
  assert.strictEqual(run("is:group lunch"), "b");
  assert.strictEqual(run("fldr:x"), "a,b"); // invalid clauses are skipped, not applied
});
t("suggest keys and values", () => {
  let s = Q.suggest("fo", 2, {});
  assert.ok(s.items.some(i=>i.insert==="folder:"));
  s = Q.suggest("folder:o", 8, {});
  assert.deepStrictEqual(s.items.map(i=>i.insert), ["other"]);
  assert.strictEqual(s.from, 7);
  s = Q.suggest("tag:", 4, {tags:["Weekly","design review"]});
  assert.deepStrictEqual(s.items.map(i=>i.insert), ["Weekly", '"design review"']);
  s = Q.suggest("-is:", 4, {});
  assert.ok(s.items.length >= 4 && s.from === 4);
  s = Q.suggest("hello ", 6, {});
  assert.ok(s.items.length > 5);
});
t("describe", () => {
  assert.match(Q.describe("from:them", 3).text, /They sent the latest/);
  assert.match(Q.describe("-folder:other", 4).text, /^Excludes/);
  assert.strictEqual(Q.describe("frm:me", 2).level, "error");
  assert.match(Q.describe("hello", 2).text, /contains "hello"/);
});
t("unterminated quote", () => {
  assert.strictEqual(Q.parse('"abc').errors.length, 1);
  assert.strictEqual(Q.parse('tag:"abc').errors.length, 1);
});
// ---- message filters: message:, with last:, mine: or theirs: (message:mine:text, message:last:theirs:text)
const MV = (conv, thread) => Q.messageView(Object.assign({ lastActivityAt: 0 }, conv), thread);
const m = (urn, fromMe, text, at, o) => Object.assign({ urn, fromMe, text, at, system: false, subject: "" }, o);
t("messageView: only the latest message, from them", () => {
  const v = MV({ last: m("m3", false, "Thanks!  Next\nweek works", 30) });
  assert.strictEqual(v.complete, false);
  assert.deepStrictEqual(v.list, [{ me: false, text: "thanks! next week works", att: false }]);
  assert.strictEqual(v.latest.any.text, "thanks! next week works");
  assert.strictEqual(v.latest.them.text, "thanks! next week works");
  assert.strictEqual(v.latest.me, undefined); // may be among the messages not downloaded
});
t("messageView: only the latest message, from you", () => {
  const v = MV({ last: m("m3", true, "Following up", 30) });
  assert.strictEqual(v.latest.me.text, "following up");
  assert.strictEqual(v.latest.them, undefined);
});
t("messageView: a system note as the latest message says nothing", () => {
  const v = MV({ last: m("m3", false, "Message request accepted", 30, { system: true }) });
  assert.deepStrictEqual(v.list, []);
  assert.deepStrictEqual(v.latest, { any: undefined, me: undefined, them: undefined });
  assert.deepStrictEqual(MV({ last: null }).latest, { any: undefined, me: undefined, them: undefined });
});
const thread = { fetchedAt: 100, messages: [m("m1", true, "Hi Ana, can we talk about the budget?", 10), m("m2", false, "Sure — send the deck", 20, { files: ["Q3 plan.pdf"] }), m("m3", false, "Thanks", 30)] };
t("messageView: a downloaded thread that has the latest message is complete", () => {
  const v = MV({ last: m("m3", false, "Thanks", 30), lastActivityAt: 500 }, thread);
  assert.strictEqual(v.complete, true);
  assert.strictEqual(v.list.length, 3);
  assert.strictEqual(v.latest.me.text, "hi ana, can we talk about the budget?");
  assert.strictEqual(v.latest.them.text, "thanks");
  assert.strictEqual(v.list[1].text, "sure — send the deck q3 plan.pdf");
  // matched by time when the latest message has no ID
  assert.strictEqual(MV({ last: m("", false, "Thanks", 30) }, thread).complete, true);
});
t("messageView: a thread older than the latest message", () => {
  const v = MV({ last: m("m4", false, "Any news?", 40) }, thread);
  assert.strictEqual(v.complete, false);
  assert.strictEqual(v.list.length, 4);
  assert.strictEqual(v.latest.them.text, "any news?");
  assert.strictEqual(v.latest.me, undefined); // you may have written in between
  const w = MV({ last: m("m4", true, "Still there?", 40) }, thread);
  assert.strictEqual(w.latest.me.text, "still there?");
  assert.strictEqual(w.latest.them, undefined);
});
t("messageView: without a latest message, the time the thread was read decides", () => {
  assert.strictEqual(MV({ last: null, lastActivityAt: 90 }, thread).complete, true);
  assert.strictEqual(MV({ last: null, lastActivityAt: 120 }, thread).complete, false);
  assert.strictEqual(MV({ last: m("m9", false, "Hello", 5) }, { fetchedAt: 100, messages: [] }).complete, false);
});
t("messageView: you never wrote", () => {
  const v = MV({ last: m("b", false, "Two", 2) }, { fetchedAt: 9, messages: [m("a", false, "One", 1), m("b", false, "Two", 2)] });
  assert.strictEqual(v.latest.me, null);
  assert.strictEqual(v.latest.them.text, "two");
});
t("messageView: subject, accents and odd entries", () => {
  const v = MV({ last: m("x", false, "Café Résumé", 3, { subject: "Rôle ouvert" }) }, { fetchedAt: 9, messages: [null, "x", m("x", false, "Café Résumé", 3, { subject: "Rôle ouvert" })] });
  assert.deepStrictEqual(v.list, [{ me: false, text: "role ouvert cafe resume", att: false }]);
});
t("messageView: which messages have an attachment", () => {
  const msgs = [
    m("a", false, "Here is my resume", 1, { files: ["Resume.pdf"], attachments: 1, attached: 1 }),
    m("b", true, "", 2, { attachments: 1, attached: 1 }), // a picture: no file name
    m("c", false, "Ha", 3, { attachments: 1, attached: 0 }), // a GIF or a quoted message
    m("d", true, "", 4, { attachments: 1 }), // kept from before `attached`: counts
    m("e", false, "", 5, { recalled: true, attachments: 1, attached: 1 }), // deleted
    m("f", true, "plain", 6, { attachments: 0 }),
    m("g", false, "", 7, { attachments: 1, media: [{ kind: "image" }] }), // the attachments one by one
    m("h", false, "Ha", 8, { attachments: 1, media: [{ kind: "gif" }] }),
    m("i", true, "See the post", 9, { attachments: 1, media: [] }), // a shared post
  ];
  const v = MV({ last: msgs[8] }, { fetchedAt: 9, messages: msgs });
  assert.deepStrictEqual(v.list.map((p) => p.att), [true, true, false, true, false, false, true, false, false]);
  assert.deepStrictEqual([v.latest.me.att, v.latest.them.att], [false, false]);
  assert.strictEqual(MV({ last: msgs[6] }).latest.them.att, true);
  // only the latest message is known
  assert.strictEqual(MV({ last: msgs[1] }).latest.me.att, true);
  assert.strictEqual(MV({ last: msgs[1] }).latest.them, undefined);
});
t("message filters match, miss, or wait for the messages", () => {
  const convs = {
    full: { urn: "full", group: false, last: m("m3", false, "Thanks", 30), lastActivityAt: 30 },
    part: { urn: "part", group: false, last: m("p2", false, "Can you send the deck?", 30), lastActivityAt: 30 },
    mine: { urn: "mine", group: true, last: m("q2", true, "Following up on the budget", 30), lastActivityAt: 30 },
    none: { urn: "none", group: false, last: null, lastActivityAt: 0 },
  };
  const threads = { full: thread };
  const views = {};
  for (const k in convs) views[k] = { blob: "", names: "", status: null, tags: [], hasNote: false, hasThread: !!threads[k], degree: null, msg: Q.messageView(convs[k], threads[k]) };
  const run = (q) => {
    const p = Q.parse(q);
    assert.strictEqual(p.errors.length, 0, q);
    const f = Q.compile(p, (c) => views[c.urn]);
    const out = { yes: [], maybe: [] };
    for (const k in convs) { const r = f.check(convs[k]); assert.strictEqual(f(convs[k]), r === true); if (r) out.yes.push(k); else if (r === null) out.maybe.push(k); }
    return out.yes.join(",") + " / " + out.maybe.join(",");
  };
  assert.strictEqual(run("message:budget"), "full,mine / part,none");
  assert.strictEqual(run('message:"SEND THE"'), "full,part / mine,none");
  assert.strictEqual(run("message:q3"), "full / part,mine,none"); // a file name
  assert.strictEqual(run("-message:budget"), " / part,none");
  assert.strictEqual(run("message:mine:budget"), "full,mine / part,none");
  assert.strictEqual(run("message:theirs:budget"), " / part,mine,none");
  assert.strictEqual(run("message:theirs:deck"), "full,part / mine,none");
  assert.strictEqual(run("message:last:thanks"), "full / none");
  assert.strictEqual(run("message:last:mine:budget"), "full,mine / part,none");
  assert.strictEqual(run("message:last:theirs:deck"), "part / mine,none");
  assert.strictEqual(run("-message:last:theirs:deck"), "full / mine,none");
  assert.strictEqual(run("message:last:theirs:?"), "part / mine,none");
  // another part that fails decides, even when the messages can't
  assert.strictEqual(run("is:group message:last:theirs:deck"), " / mine");
  assert.strictEqual(run("is:direct message:last:mine:budget"), "full / part,none");
  assert.strictEqual(run("message:budget message:deck"), "full / part,mine,none");
});
t("attachment filters match, miss, or wait for the messages", () => {
  const file = { files: ["Q3 plan.pdf"], attachments: 1, attached: 1 };
  const pic = { attachments: 1, attached: 1 };
  const quote = { attachments: 1, attached: 0 };
  const convs = {
    // downloaded: they sent a file early on, you sent a picture last; their latest has a quote
    full: { urn: "full", last: m("f4", true, "", 40, pic), lastActivityAt: 40 },
    // only the latest message (theirs, with a file) is known
    theirs: { urn: "theirs", last: m("t2", false, "Here you go", 30, file), lastActivityAt: 30 },
    // only the latest message (yours, plain) is known
    plain: { urn: "plain", last: m("p2", true, "Thanks", 30), lastActivityAt: 30 },
    // downloaded, nothing attached
    none: { urn: "none", last: m("n2", false, "Bye", 20, quote), lastActivityAt: 20 },
  };
  const threads = {
    full: { fetchedAt: 50, messages: [m("f1", false, "Deck", 10, file), m("f2", true, "Thanks", 20), m("f3", false, "Re: thanks", 30, quote), convs.full.last] },
    none: { fetchedAt: 50, messages: [m("n1", true, "Hi", 10), convs.none.last] },
  };
  const view = (c) => ({ blob: "", names: "", status: null, tags: [], hasNote: false, hasThread: !!threads[c.urn], degree: null, msg: Q.messageView(c, threads[c.urn]) });
  const run = (q) => {
    const p = Q.parse(q);
    assert.strictEqual(p.errors.length, 0, q);
    const f = Q.compile(p, view);
    const out = { yes: [], maybe: [] };
    for (const k in convs) { const r = f.check(convs[k]); assert.strictEqual(f(convs[k]), r === true); if (r) out.yes.push(k); else if (r === null) out.maybe.push(k); }
    return out.yes.join(",") + " / " + out.maybe.join(",");
  };
  // in the whole history
  assert.strictEqual(run("has:attachment"), "full,theirs / plain");
  assert.strictEqual(run("HAS:Attachment"), "full,theirs / plain");
  assert.strictEqual(run("has:mine:attachment"), "full / theirs,plain");
  assert.strictEqual(run("has:theirs:attachment"), "full,theirs / plain");
  assert.strictEqual(run("-has:attachment"), "none / plain");
  // in the latest message (anyone's, yours, theirs)
  assert.strictEqual(run("has:last:attachment"), "full,theirs / ");
  assert.strictEqual(run("has:last:mine:attachment"), "full / theirs");
  assert.strictEqual(run("Has:Last:Theirs:Attachment"), "theirs / plain");
  assert.strictEqual(run("-has:last:theirs:attachment"), "full,none / plain");
  // with text filters, and or
  assert.strictEqual(run("has:theirs:attachment message:theirs:deck"), "full / theirs,plain");
  assert.strictEqual(run("has:last:mine:attachment or has:last:theirs:attachment"), "full,theirs / plain");
  // has:tags still answers yes or no
  assert.strictEqual(run("has:tags"), " / ");
});
t("has:attachment: parsing, mistakes, descriptions and suggestions", () => {
  const toks = Q.tokenize("has:last:theirs:attachment -has:mine:attachment").filter((x) => x.type !== "ws");
  assert.deepStrictEqual(toks.map((x) => [x.key, x.sub, x.subs.map((w) => [w.word, w.start, w.end]), x.value]), [["has", "last:theirs", [["last", 4, 8], ["theirs", 9, 15]], "attachment"], ["has", "mine", [["mine", 32, 36]], "attachment"]]);
  assert.deepStrictEqual(Q.parse("has:last:theirs:attachment -has:mine:attachment has:notes").clauses.map((c) => [c.key, c.scope, c.value, !!c.attach, c.neg]), [["has", "last:theirs", "attachment", true, false], ["has", "mine", "attachment", true, true], ["has", null, "notes", false, false]]);
  // mistakes say what to write
  const err = (q) => Q.parse(q).errors.map((t) => t.diag.message);
  assert.deepStrictEqual(err("has:mine"), ["Add a colon and attachment: has:mine:attachment"]);
  assert.deepStrictEqual(err("has:last:theirs"), ["Add a colon and attachment: has:last:theirs:attachment"]);
  assert.deepStrictEqual(err("has:mine:tags"), ["has:mine: takes only attachment: has:mine:attachment"]);
  assert.deepStrictEqual(err("has:mine:last:attachment"), ["Only last: goes before mine: or theirs:, as in has:last:mine:attachment."]);
  assert.deepStrictEqual(err("has:thiers:attachment"), ["Did you mean has:theirs:?"]);
  assert.deepStrictEqual(err("has:last:mien:attachment"), ["Did you mean has:last:mine:?"]);
  assert.deepStrictEqual(err("has:attachments"), ["has: takes tags, notes, messages, attachment. Did you mean has:attachment?"]);
  assert.deepStrictEqual(err("has:mine:"), ["Add a value after has:mine:"]);
  // nothing to mark in the list
  assert.deepStrictEqual(Q.highlightTerms(Q.parse("has:attachment has:last:mine:attachment hello")), ["hello"]);
  // the line under the search bar
  assert.strictEqual(Q.describe("has:attachment", 3).text, "A message has an attachment");
  assert.strictEqual(Q.describe("has:mine:attachment", 3).text, "A message you sent has an attachment");
  assert.strictEqual(Q.describe("has:theirs:attachment", 3).text, "A message they sent has an attachment");
  assert.strictEqual(Q.describe("-has:last:mine:attachment", 3).text, "Excludes: Your latest message has an attachment");
  assert.strictEqual(Q.describe("has:last:theirs:attachment", 3).text, "Their latest message has an attachment");
  assert.strictEqual(Q.describe("has:last:attachment", 3).text, "The latest message has an attachment");
  assert.strictEqual(Q.describe("has:notes", 3).text, "A note");
  // suggested: the values, then last:, mine: and theirs:; after them, attachment
  let s = Q.suggest("has:", 4, {});
  assert.deepStrictEqual([s.items.map((i) => [i.insert, i.detail, !!i.keepOpen]), s.from, s.to], [[["tags", "At least one tag", false], ["notes", "A note", false], ["messages", "Full message text downloaded", false], ["attachment", "A message has an attachment", false], ["last:", "The latest message has an attachment", true], ["mine:", "A message you sent has an attachment", true], ["theirs:", "A message they sent has an attachment", true]], 4, 4]);
  s = Q.suggest("has:last:", 9, {});
  assert.deepStrictEqual([s.items.map((i) => [i.insert, i.detail]), s.from, s.to], [[["attachment", "The latest message has an attachment"], ["mine:", "Your latest message has an attachment"], ["theirs:", "Their latest message has an attachment"]], 9, 9]);
  s = Q.suggest("has:last:theirs:at x", 18, {});
  assert.deepStrictEqual([s.items.map((i) => [i.insert, i.detail]), s.from, s.to], [[["attachment", "Their latest message has an attachment"]], 16, 18]);
  s = Q.suggest("has:last:mi:attachment", 11, {});
  assert.deepStrictEqual([s.items.map((i) => i.insert), s.from, s.to], [["mine:"], 9, 12]);
  s = Q.suggest("has:la:mine:attachment", 6, {});
  assert.deepStrictEqual([s.items.map((i) => i.insert), s.from, s.to], [["last:"], 4, 7]);
  assert.deepStrictEqual(Q.suggest("has:m", 5, {}).items.map((i) => i.insert), ["messages", "mine:"]);
  assert.strictEqual(Q.suggest("has:mine:x", 10, {}), null);
});
t("message filters: last:, mine: and theirs:, values, warnings and descriptions", () => {
  const toks = Q.tokenize('message:mine:"a b" -message:last:theirs:x tag:event:DevDays').filter((x) => x.type !== "ws");
  assert.deepStrictEqual(toks.map((x) => [x.key, x.sub, x.value, x.neg]), [["message", "mine", "a b", false], ["message", "last:theirs", "x", true], ["tag", null, "event:DevDays", false]]);
  assert.deepStrictEqual([toks[0].subStart, toks[0].subEnd, toks[0].valueStart], [8, 12, 13]);
  assert.deepStrictEqual(Q.parse("MESSAGE:Last:Theirs:x").clauses.map((c) => [c.key, c.scope, c.value]), [["message", "last:theirs", "x"]]);
  assert.deepStrictEqual(Q.parse("message:last:x").clauses.map((c) => [c.key, c.scope, c.value]), [["message", "last", "x"]]);
  // other words before a colon are text; a word close to last, mine or theirs is a typo
  assert.deepStrictEqual(Q.parse("message:https://x.com/a").clauses.map((c) => [c.scope, c.value]), [[null, "https://x.com/a"]]);
  assert.deepStrictEqual(Q.parse('message:"mine:x"').clauses.map((c) => [c.scope, c.value]), [[null, "mine:x"]]);
  assert.deepStrictEqual(Q.parse("message:last:https://x.com/a").clauses.map((c) => [c.scope, c.value]), [["last", "https://x.com/a"]]);
  assert.strictEqual(Q.parse("message:thiers:x").errors[0].diag.message, 'Did you mean message:theirs:? To look for the text "thiers:x", put it in quotes.');
  assert.match(Q.parse("message:last:me:x").errors[0].diag.message, /Did you mean message:last:mine:/);
  assert.strictEqual(Q.parse("message:mine:last:x").errors[0].diag.message, 'Only last: goes before mine: or theirs:, as in message:last:mine:"…".');
  // the old names say what to use now: last: (0.14 to 0.20), and 0.13's
  assert.strictEqual(Q.parse('last:theirs:"next week"').errors[0].diag.message, 'Unknown filter "last:". Use message:last:theirs: instead.');
  assert.strictEqual(Q.parse('last:theirs:"next week"').tokens.length, 1); // read as one part
  assert.strictEqual(Q.parse("-LAST:Mine:x").errors[0].diag.message, 'Unknown filter "last:". Use message:last:mine: instead.');
  assert.strictEqual(Q.parse("last:thanks").errors[0].diag.message, 'Unknown filter "last:". Use message:last: instead.');
  assert.strictEqual(Q.parse("theirlast:x").errors[0].diag.message, 'Unknown filter "theirlast:". Use message:last:theirs: instead.');
  assert.match(Q.parse("mylast:x").errors[0].diag.message, /Use message:last:mine: instead/);
  assert.match(Q.parse("mine:x").errors[0].diag.message, /Use message:mine: instead/);
  assert.match(Q.parse("theirs:x").errors[0].diag.message, /Use message:theirs: instead/);
  // missing text
  assert.match(Q.parse("message:").errors[0].diag.message, /Add the text to look for after message:/);
  assert.match(Q.parse("message:mine:").errors[0].diag.message, /Add the text to look for after message:mine:/);
  assert.match(Q.parse('message:last:theirs:"  "').errors[0].diag.message, /Add the text to look for after message:last:theirs:/);
  // message:mine on its way to message:mine:text searches for "mine", and says so
  let p = Q.parse("message:last:mine");
  assert.deepStrictEqual(p.clauses.map((c) => [c.scope, c.value]), [["last", "mine"]]);
  assert.strictEqual(p.tokens[0].diag.message, 'Looks for the text "mine". For your latest message, add a colon and the text: message:last:mine:"…"');
  assert.strictEqual(Q.parse("message:last").tokens[0].diag.message, 'Looks for the text "last". For the latest message, add a colon and the text: message:last:"…"');
  assert.strictEqual(Q.parse("message:theirs").tokens[0].diag.message, 'Looks for the text "theirs". For a message they sent, add a colon and the text: message:theirs:"…"');
  assert.strictEqual(Q.parse('message:"theirs"').tokens[0].diag, undefined);
  assert.strictEqual(Q.parse("message:mine:theirs").tokens[0].diag, undefined); // nothing can follow mine:
  p = Q.parse("message:last:7d");
  assert.strictEqual(p.errors.length, 0);
  assert.strictEqual(p.clauses.length, 1);
  assert.match(p.tokens[0].diag.message, /To filter by date, use since:7d/);
  assert.match(Q.parse("message:last:theirs:2W").tokens[0].diag.message, /use since:2w/);
  assert.strictEqual(Q.parse("message:7d").tokens[0].diag, undefined);
  assert.strictEqual(Q.parse("message:last:mine:today").tokens[0].diag, undefined);
  assert.strictEqual(Q.describe('message:last:theirs:"next week"', 3).text, 'Their latest message contains "next week"');
  assert.strictEqual(Q.describe("message:last:x", 3).text, 'The latest message contains "x"');
  assert.strictEqual(Q.describe("-message:mine:deck", 3).text, 'Excludes: A message you sent contains "deck"');
  assert.strictEqual(Q.describe("message:theirs:deck", 3).text, 'A message they sent contains "deck"');
  assert.strictEqual(Q.describe("message:last:7d", 3).level, "warning");
  assert.deepStrictEqual(Q.highlightTerms(Q.parse('hello -bye message:last:theirs:"next week" -message:mine:deck tag:x')), ["hello", "next week"]);
});
t("message filters are suggested, then last:, mine: and theirs:", () => {
  assert.deepStrictEqual(Q.suggest("-mes", 4, {}).items.map((i) => i.insert), ["message:"]);
  assert.strictEqual(Q.suggest("la", 2, {}), null);
  let s = Q.suggest("message:", 8, {});
  assert.deepStrictEqual(s.items.map((i) => [i.insert, i.detail, i.keepOpen]), [["last:", "Text in the latest message", true], ["mine:", "Text in a message you sent", true], ["theirs:", "Text in a message they sent", true]]);
  assert.deepStrictEqual([s.from, s.to], [8, 8]);
  s = Q.suggest("message:last:", 13, {});
  assert.deepStrictEqual([s.items.map((i) => [i.insert, i.detail]), s.from, s.to], [[["mine:", "Text in your latest message"], ["theirs:", "Text in their latest message"]], 13, 13]);
  s = Q.suggest("message:last:th", 15, {});
  assert.deepStrictEqual([s.items.map((i) => i.insert), s.from, s.to], [["theirs:"], 13, 15]);
  s = Q.suggest("message:mi:x", 10, {});
  assert.deepStrictEqual([s.items.map((i) => i.insert), s.from, s.to], [["mine:"], 8, 11]);
  assert.strictEqual(Q.suggest("message:mine:", 13, {}), null); // nothing follows mine:
  assert.strictEqual(Q.suggest("message:last:mine:x", 19, {}), null);
  assert.strictEqual(Q.suggest("message:budget", 14, {}), null);
  assert.strictEqual(Q.suggest('message:"m', 10, {}), null);
  assert.ok(Q.suggest("", 0, {}).items.length <= 16);
  for (const k of Object.keys(Q.KEYS)) assert.ok(Q.KEYS[k].values || Q.KEYS[k].example, k + " has an example for the help");
});
// ---- and, or and parentheses
t("tokenize and, or and parentheses", () => {
  const types = (q) => Q.tokenize(q).filter((x) => x.type !== "ws").map((x) => x.type + (x.neg ? "-" : "") + (x.type === "filter" ? ":" + x.value : ""));
  assert.deepStrictEqual(types("folder:focused (is:unread or tag:vip)"), ["filter:focused", "open", "filter:unread", "op", "filter:vip", "close"]);
  assert.deepStrictEqual(types("-(a OR b) And c"), ["open-", "term", "op", "term", "close", "op", "term"]);
  // quoted, excluded or inside a word: text, not a join
  assert.deepStrictEqual(types('"or" -and order android'), ["phrase", "term-", "term", "term"]);
  assert.deepStrictEqual(types('tag:"(a) b" name:(x'), ['filter:(a) b', "filter:(x"]);
  assert.deepStrictEqual(types("x)) -)"), ["term", "close", "close", "term", "close"]);
});
t("filters next to each other all have to match; or and groups widen", () => {
  const convs = [
    { urn: "a", folder: "focused", unread: 1, read: false },
    { urn: "b", folder: "other", unread: 2, read: false },
    { urn: "c", folder: "focused", unread: 0, read: true },
    { urn: "d", folder: "other", unread: 0, read: true },
  ];
  const tags = { a: [], b: [], c: ["VIP"], d: ["vip"] };
  const view = (c) => ({ blob: c.urn, names: "", status: "you", tags: tags[c.urn], hasNote: false, hasThread: false, degree: 1 });
  const run = (q) => { const f = Q.compile(Q.parse(q), view); return convs.filter(f).map((c) => c.urn).join(","); };
  assert.strictEqual(run("folder:focused is:unread"), "a");
  assert.strictEqual(run("is:unread folder:focused"), "a");
  assert.strictEqual(run("folder:focused and is:unread"), "a");
  assert.strictEqual(run("folder:focused AND is:unread"), "a");
  assert.strictEqual(run("folder:focused or is:unread"), "a,b,c");
  assert.strictEqual(run("folder:focused is:unread or tag:vip"), "a,c,d"); // (focused and unread) or vip
  assert.strictEqual(run("folder:focused (is:unread or tag:vip)"), "a,c");
  assert.strictEqual(run("(folder:focused or tag:vip) -is:unread"), "c,d");
  assert.strictEqual(run("-(folder:focused or is:unread)"), "d");
  assert.strictEqual(run("-(-folder:other)"), "b,d");
  assert.strictEqual(run("((is:unread))"), "a,b");
  assert.strictEqual(run("is:unread or is:read"), "a,b,c,d");
  assert.strictEqual(run("is:unread or a"), "a,b");
});
t("and, or and parentheses out of place", () => {
  const errs = (q) => Q.parse(q).errors.map((t) => q.slice(t.start, t.end) + " " + t.diag.message);
  assert.deepStrictEqual(errs("is:unread or"), ["or Add a filter after or, or remove it."]);
  assert.deepStrictEqual(errs("and is:unread"), ["and Put a filter before and, or remove it."]);
  assert.deepStrictEqual(errs("is:unread or and tag:x"), ["and Put a filter between or and and, or remove one."]);
  assert.deepStrictEqual(errs("(is:unread"), ["( Add a closing ) to finish this group."]);
  assert.deepStrictEqual(errs("is:unread)"), [') There is no ( for this ) to close. To look for ")", put it in quotes.']);
  assert.deepStrictEqual(errs("a ()"), ["( Put a filter between ( and ), or remove them."]);
  assert.deepStrictEqual(errs("(a or)"), ["or Add a filter after or, or remove it."]);
  assert.deepStrictEqual(errs("(a or"), ["( Add a closing ) to finish this group.", "or Add a filter after or, or remove it."]);
  // a part with its own error is still a part: only it is marked
  assert.deepStrictEqual(errs("is:unred or tag:x"), ["is:unred is: takes unread, read, group, direct, inmail. Did you mean is:unread?"]);
  assert.deepStrictEqual(errs('"or" (a) or -(b and c)'), []);
  // the rest still filters, as it does around any part with an error
  const convs = [{ urn: "a", unread: 1 }, { urn: "b", unread: 0 }];
  const view = () => ({ blob: "", names: "", status: "you", tags: ["x"], hasNote: false, hasThread: false, degree: 1 });
  const run = (q) => { const f = Q.compile(Q.parse(q), view); return convs.filter(f).map((c) => c.urn).join(","); };
  assert.strictEqual(run("is:unread or"), "a");
  assert.strictEqual(run("(is:unread"), "a");
  assert.strictEqual(run("is:unread)"), "a");
  assert.strictEqual(run("is:unred or is:unread"), "a");
  assert.strictEqual(run("()"), "a,b");
  assert.strictEqual(run("-()"), "a,b");
});
t("or with message filters that cannot decide yet", () => {
  // Only the latest message (theirs) is known: whether you wrote "deck" is undecided.
  const convs = [
    { urn: "u", unread: 1, last: m("m1", false, "Thanks", 30) },
    { urn: "r", unread: 0, last: m("m2", false, "Thanks", 30) },
  ];
  const view = (c) => ({ blob: "", names: "", status: "you", tags: [], hasNote: false, hasThread: false, degree: 1, msg: Q.messageView(c, null) });
  const check = (q) => { const f = Q.compile(Q.parse(q), view); return convs.map((c) => f.check(c)); };
  assert.deepStrictEqual(check("message:mine:deck"), [null, null]);
  assert.deepStrictEqual(check("message:mine:deck or is:unread"), [true, null]);
  assert.deepStrictEqual(check("message:mine:deck is:unread"), [null, false]);
  assert.deepStrictEqual(check("-(message:mine:deck or is:unread)"), [false, null]);
  assert.deepStrictEqual(check("message:last:thanks or message:mine:deck"), [true, true]);
});
t("and, or and groups: highlights, descriptions, suggestions", () => {
  assert.deepStrictEqual(Q.highlightTerms(Q.parse("budget or -(lunch or message:last:x) -(-deck) is:unread")), ["budget", "deck"]);
  // a parsed filter from before groups (clauses only) still compiles and highlights
  const old = { clauses: Q.parse("hello -bye is:unread").clauses };
  assert.deepStrictEqual(Q.highlightTerms(old), ["hello"]);
  const f = Q.compile(old, () => ({ blob: "hello", tags: [] }));
  assert.deepStrictEqual([f({ unread: 1 }), f({ unread: 0 })], [true, false]);
  assert.match(Q.describe("a or b", 3).text, /^Either side can match/);
  assert.match(Q.describe("a and b", 3).text, /^Both sides have to match/);
  assert.match(Q.describe("(a)", 0).text, /^Starts a group/);
  assert.match(Q.describe("-(a)", 1).text, /^Excludes everything this group matches/);
  assert.match(Q.describe("(a)", 3).text, /^Ends the group/);
  assert.match(Q.describe("(hello)", 1).text, /contains "hello"/); // the part, not the (
  assert.match(Q.describe("(is:unread", 0).text, /Add a closing \)/);
  assert.ok(Q.suggest("(", 1, {}).items.some((i) => i.insert === "folder:"));
  assert.deepStrictEqual(Q.suggest("(fo", 3, {}).items.map((i) => [i.insert, Q.suggest("(fo", 3, {}).from]), [["folder:", 1]]);
  assert.strictEqual(Q.suggest("is:unread)", 9, {}).to, 9); // the ) stays
  assert.deepStrictEqual(Q.suggest("(is:un)", 6, {}).items.map((i) => i.insert), ["unread"]);
  assert.strictEqual(Q.suggest("a or", 4, {}), null);
});
console.log("ok", n, "tests");
