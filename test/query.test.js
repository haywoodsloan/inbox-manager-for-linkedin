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
console.log("ok", n, "tests");
