// The filter language used by the search bar, e.g.  folder:other from:them -tag:done "budget review"
// Tokenizing keeps character positions so the search bar can color each part and point at errors.
// The message filters (message: and last:, with mine: or theirs: for who wrote it, as in
// last:theirs:"next week") look at message text only. A conversation whose messages are not all
// downloaded can leave them undecided: see compile().
(function (LIM) {
  "use strict";

  const DAY = 86400000;

  const KEYS = {
    from: {
      help: "Who sent the latest message",
      values: { me: "You sent the latest message (waiting on them)", them: "They sent the latest message (waiting on you)" },
    },
    is: {
      help: "Conversation state",
      values: {
        unread: "Has unread messages",
        read: "Everything has been read",
        group: "Group conversation",
        direct: "One-to-one conversation",
        inmail: "InMail or sponsored message",
      },
    },
    folder: {
      help: "LinkedIn folder",
      values: { focused: "Focused inbox", other: "Other inbox", archived: "Archived", requests: "Message requests", spam: "Spam" },
    },
    tag: { help: "A tag you added in the Inbox Manager", values: null, example: 'tag:weekly  tag:"design review"' },
    has: {
      help: "Has something attached in the Inbox Manager",
      values: { tags: "At least one tag", notes: "A note", messages: "Full message text downloaded" },
    },
    since: { help: "Latest activity on or after a date: 7d, 2w, 3m, 1y, today, yesterday or 2026-12-01", values: "date" },
    before: { help: "Latest activity before a date: 7d, 2w, 3m, 1y, today, yesterday or 2026-12-01", values: "date" },
    degree: { help: "Connection degree of the other person", values: { 1: "1st-degree connection", 2: "2nd-degree", 3: "3rd-degree or more" } },
    name: { help: "Match the person's name only", values: null, example: 'name:"Ana Ruiz"' },
    // Message filters. msg.latest: only the latest message counts. scopes: the words that can go
    // between the key and the text to say whose messages count, as in message:mine:resume.
    message: {
      help: "Text in a message (mine: or theirs: for who sent it)",
      values: null,
      example: 'message:"budget review"  message:mine:resume  message:theirs:"call me"',
      msg: { latest: false },
      scopes: { mine: "Text in a message you sent", theirs: "Text in a message they sent" },
      says: { any: "A message contains", me: "A message you sent contains", them: "A message they sent contains" },
    },
    last: {
      help: "Text in the latest message (mine: your latest, theirs: their latest)",
      values: null,
      example: 'last:thanks  last:mine:"follow up"  last:theirs:"next week"',
      msg: { latest: true },
      scopes: { mine: "Text in your latest message", theirs: "Text in their latest message" },
      says: { any: "The latest message contains", me: "Your latest message contains", them: "Their latest message contains" },
    },
  };

  const SCOPE_WHO = { mine: "me", theirs: "them" };
  // The message filters' names in 0.13, and what to write now.
  const RENAMED = { mine: "message:mine:", theirs: "message:theirs:", mylast: "last:mine:", theirlast: "last:theirs:" };

  const DATE_HINTS = { "7d": "Last 7 days", "30d": "Last 30 days", "3m": "Last 3 months", "1y": "Last year", today: "Today", yesterday: "Since yesterday" };

  function norm(s) {
    return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  }

  // Message text as the message filters compare it: accents and case ignored, and any run of
  // spaces or line breaks counts as one space, so "follow up" finds "follow\nup".
  const squash = (s) => norm(s).replace(/\s+/g, " ").trim();

  function levenshtein(a, b) {
    const m = a.length, n = b.length;
    const d = Array.from({ length: m + 1 }, (_, i) => [i].concat(new Array(n).fill(0)));
    for (let j = 1; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return d[m][n];
  }

  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const keySpec = (key) => (has(KEYS, key) ? KEYS[key] : null);

  function closest(word, options) {
    let best = null, bestD = Infinity;
    for (const o of options) {
      const dist = levenshtein(word, o);
      if (dist < bestD) { bestD = dist; best = o; }
    }
    return bestD <= Math.max(2, Math.floor(word.length / 3)) ? best : null;
  }

  // Parses "7d", "2w", "3m", "1y", "today", "yesterday" or "YYYY-MM-DD" into a timestamp.
  function parseDate(v, now) {
    const t = now || Date.now();
    const lower = v.toLowerCase();
    if (lower === "today") { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
    if (lower === "yesterday") { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() - DAY; }
    const rel = lower.match(/^(\d+)([dwmy])$/);
    if (rel) {
      const n = parseInt(rel[1], 10);
      const mult = { d: DAY, w: 7 * DAY, m: 30 * DAY, y: 365 * DAY }[rel[2]];
      if (n * mult > 200 * 365 * DAY) return null;
      return t - n * mult;
    }
    const abs = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (abs) {
      const d = new Date(+abs[1], +abs[2] - 1, +abs[3]);
      if (!isNaN(d.getTime()) && d.getFullYear() === +abs[1] && d.getMonth() === +abs[2] - 1) return d.getTime();
    }
    return null;
  }

  // Splits the query into tokens with positions. Token types: ws, term, phrase, filter.
  function tokenize(q) {
    const tokens = [];
    let i = 0;
    while (i < q.length) {
      const start = i;
      if (/\s/.test(q[i])) {
        while (i < q.length && /\s/.test(q[i])) i++;
        tokens.push({ type: "ws", start, end: i, raw: q.slice(start, i) });
        continue;
      }
      let neg = false;
      if (q[i] === "-" && i + 1 < q.length && !/\s/.test(q[i + 1])) { neg = true; i++; }
      if (q[i] === '"') {
        const close = q.indexOf('"', i + 1);
        const end = close < 0 ? q.length : close + 1;
        tokens.push({ type: "phrase", start, end, raw: q.slice(start, end), neg, value: q.slice(i + 1, close < 0 ? q.length : close), unterminated: close < 0 });
        i = end;
        continue;
      }
      // a word, possibly key:value or key:"quoted value"
      let j = i;
      while (j < q.length && !/\s/.test(q[j]) && q[j] !== ":" && q[j] !== '"') j++;
      if (q[j] === ":" && j > i && /^[a-zA-Z]+$/.test(q.slice(i, j))) {
        const key = q.slice(i, j).toLowerCase();
        const keyStart = i, keyEnd = j;
        let k = j + 1;
        // message:mine:text. A word close to mine or theirs counts too, so a typo is pointed out;
        // other words before a colon are text (message:https://...).
        let sub = null, subStart = -1, subEnd = -1;
        const spec = keySpec(key);
        if (spec && spec.scopes) {
          let m = k;
          while (m < q.length && /[a-zA-Z]/.test(q[m])) m++;
          const word = q.slice(k, m).toLowerCase();
          if (q[m] === ":" && m > k && (has(spec.scopes, word) || closest(word, Object.keys(spec.scopes)))) {
            sub = word; subStart = k; subEnd = m; k = m + 1;
          }
        }
        let value, valueStart = k, unterminated = false;
        if (q[k] === '"') {
          const close = q.indexOf('"', k + 1);
          value = q.slice(k + 1, close < 0 ? q.length : close);
          unterminated = close < 0;
          k = close < 0 ? q.length : close + 1;
        } else {
          while (k < q.length && !/\s/.test(q[k])) k++;
          value = q.slice(valueStart, k);
        }
        tokens.push({ type: "filter", start, end: k, raw: q.slice(start, k), neg, key, keyStart, keyEnd, sub, subStart, subEnd, value, valueStart, valueEnd: k, unterminated });
        i = k;
        continue;
      }
      while (j < q.length && !/\s/.test(q[j])) j++;
      tokens.push({ type: "term", start, end: j, raw: q.slice(start, j), neg, value: q.slice(neg ? start + 1 : start, j) });
      i = j;
    }
    return tokens;
  }

  // Checks each token and attaches a diagnostic: { level: "error"|"warning", message }.
  function parse(q, ctx) {
    const tokens = tokenize(q || "");
    const knownTags = (ctx && ctx.tags) || [];
    const clauses = [];
    for (const t of tokens) {
      if (t.type === "ws") continue;
      if (t.type === "phrase") {
        if (t.unterminated) t.diag = { level: "error", message: "Add a closing quote to finish this phrase." };
        if (t.value) clauses.push({ kind: "text", value: t.value, neg: t.neg, token: t });
        continue;
      }
      if (t.type === "term") {
        if (t.value && t.value !== "-") clauses.push({ kind: "text", value: t.value, neg: t.neg, token: t });
        continue;
      }
      // filter
      const spec = keySpec(t.key);
      if (!spec) {
        if (has(RENAMED, t.key)) { t.diag = { level: "error", message: "Unknown filter \"" + t.key + ":\". Use " + RENAMED[t.key] + " instead." }; continue; }
        const guess = closest(t.key, Object.keys(KEYS));
        t.diag = { level: "error", message: "Unknown filter \"" + t.key + ":\"." + (guess ? " Did you mean " + guess + ":?" : " Type a letter to see the filters.") };
        continue;
      }
      const v = t.value;
      const lead = t.key + ":" + (t.sub ? t.sub + ":" : "");
      if (t.sub && !has(spec.scopes, t.sub)) {
        const guess = closest(t.sub, Object.keys(spec.scopes));
        t.diag = { level: "error", message: "Did you mean " + t.key + ":" + guess + ":? To look for the text \"" + q.slice(t.subStart, t.end) + "\", put it in quotes." };
        continue;
      }
      if (t.unterminated) { t.diag = { level: "error", message: "Add a closing quote to finish this value." }; continue; }
      if (!v) { t.diag = { level: "error", message: spec.msg ? "Add the text to look for after " + lead : "Add a value after " + t.key + ":" }; continue; }
      if (spec.values === "date") {
        const ts = parseDate(v, ctx && ctx.now);
        if (ts == null) { t.diag = { level: "error", message: "Use a date like 7d, 2w, 3m, 1y, today or 2026-12-01." }; continue; }
        clauses.push({ kind: "filter", key: t.key, value: v, ts, neg: t.neg, token: t });
        continue;
      }
      if (spec.values && typeof spec.values === "object") {
        const lv = v.toLowerCase();
        if (!has(spec.values, lv)) {
          const opts = Object.keys(spec.values);
          const guess = closest(lv, opts);
          t.diag = { level: "error", message: t.key + ": takes " + opts.join(", ") + "." + (guess ? " Did you mean " + t.key + ":" + guess + "?" : "") };
          continue;
        }
        clauses.push({ kind: "filter", key: t.key, value: lv, neg: t.neg, token: t });
        continue;
      }
      if (spec.msg) {
        if (!squash(v)) { t.diag = { level: "error", message: "Add the text to look for after " + lead }; continue; }
        const lv = v.toLowerCase();
        // last:7d reads like "in the last 7 days"; it still searches, but says how to filter by date.
        if (spec.msg.latest && /^\d+[dwmy]$/.test(lv)) t.diag = { level: "warning", message: "Looks for the text \"" + v + "\" in messages. To filter by date, use since:" + lv + "." };
        // message:mine with no text: probably on the way to message:mine:text.
        if (!t.sub && t.value === t.raw.slice(t.valueStart - t.start) && has(spec.scopes, lv)) t.diag = { level: "warning", message: "Looks for the text \"" + v + "\". For " + spec.scopes[lv].replace(/^Text in /, "") + ", add a colon and the text: " + t.key + ":" + lv + ":\"…\"" };
        clauses.push({ kind: "filter", key: t.key, scope: t.sub, value: v, neg: t.neg, token: t });
        continue;
      }
      if (t.key === "tag" && knownTags.length && !knownTags.some((x) => norm(x) === norm(v))) {
        t.diag = { level: "warning", message: "No conversation has the tag \"" + v + "\" yet." };
      }
      clauses.push({ kind: "filter", key: t.key, value: v, neg: t.neg, token: t });
    }
    return { tokens, clauses, errors: tokens.filter((t) => t.diag && t.diag.level === "error") };
  }

  // What the message filters know about a conversation's messages, from its downloaded thread
  // (if any) and the latest message, which every sync brings. Returns
  //   { complete, list: [{ me, text }], latest: { any, me, them } }
  // `list` holds the messages people wrote (not LinkedIn's own notes), oldest first, with their
  // text, InMail subject and file names squashed for matching. `complete` is true when every
  // message up to the latest is there. Each `latest` entry is the text of the newest message
  // (from anyone, from you, from them), null when there is no such message, or undefined when it
  // may be one that is not downloaded: without the whole thread, only the latest message is sure.
  function messageView(conv, thread) {
    const latest = conv && conv.last && typeof conv.last === "object" ? conv.last : null;
    const stored = thread && Array.isArray(thread.messages) ? thread.messages.filter((m) => m && typeof m === "object") : null;
    const at = (m) => Number(m.at) || 0;
    let all = stored ? stored.slice() : [];
    let complete = false;
    if (stored) {
      const newest = all.reduce((t, m) => Math.max(t, at(m)), 0);
      const seen = !!latest && all.length > 0 && ((!!latest.urn && all.some((m) => m.urn === latest.urn)) || at(latest) <= newest);
      if (latest && !seen) all.push(latest);
      // With the latest message in the thread, nothing can be missing before it. Without one,
      // the thread is whole if it was read after the conversation's latest activity.
      complete = latest ? seen : (Number(thread.fetchedAt) || 0) >= (Number(conv.lastActivityAt) || 0);
    } else if (latest) {
      all = [latest];
    }
    all.sort((a, b) => at(a) - at(b));
    const text = (m) => squash([m.subject, m.text].concat(Array.isArray(m.files) ? m.files : []).filter((x) => typeof x === "string" && x).join(" "));
    const list = all.filter((m) => !m.system).map((m) => ({ me: !!m.fromMe, text: text(m) }));
    const newestOf = (pick) => {
      if (!complete) return latest && !latest.system && pick({ me: !!latest.fromMe }) ? text(latest) : undefined;
      for (let i = list.length - 1; i >= 0; i--) if (pick(list[i])) return list[i].text;
      return null;
    };
    return {
      complete,
      list,
      latest: { any: newestOf(() => true), me: newestOf((p) => p.me), them: newestOf((p) => !p.me) },
    };
  }

  const WHO = { any: () => true, me: (p) => p.me, them: (p) => !p.me };

  // Builds a predicate (conversation) => boolean. `view(conv)` supplies derived data:
  // { blob, names, status, tags, hasNote, hasThread, degree, msg } (msg: messageView()).
  // predicate.check(conv) tells more: true (matches), false (doesn't) or null (can't tell yet,
  // because a message filter needs messages that are not downloaded). Each part is true, false or
  // null; -part turns true and false around and leaves null; the whole is false if any part is
  // false, else null if any is null.
  function compile(parsed, view) {
    const tests = parsed.clauses.map((c) => {
      let fn;
      const spec = c.kind === "filter" ? keySpec(c.key) : null;
      if (c.kind === "text") {
        const needle = norm(c.value);
        fn = (conv) => view(conv).blob.includes(needle);
      } else if (spec && spec.msg) {
        const needle = squash(c.value);
        const who = c.scope ? SCOPE_WHO[c.scope] : "any";
        if (spec.msg.latest) {
          fn = (conv) => {
            const t = view(conv).msg.latest[who];
            return t === undefined ? null : t !== null && t.includes(needle);
          };
        } else {
          const pick = WHO[who];
          fn = (conv) => {
            const m = view(conv).msg;
            return m.list.some((p) => pick(p) && p.text.includes(needle)) ? true : m.complete ? false : null;
          };
        }
      } else {
        const v = c.value;
        switch (c.key) {
          case "from": fn = (conv) => view(conv).status === (v === "me" ? "them" : "you"); break;
          case "is":
            fn = {
              unread: (conv) => conv.unread > 0 || conv.read === false,
              read: (conv) => !(conv.unread > 0 || conv.read === false),
              group: (conv) => conv.group,
              direct: (conv) => !conv.group,
              inmail: (conv) => !!conv.inmail,
            }[v];
            break;
          case "folder": fn = (conv) => conv.folder === v; break;
          case "tag": { const nv = norm(v); fn = (conv) => view(conv).tags.some((t) => norm(t) === nv); break; }
          case "has":
            fn = { tags: (conv) => view(conv).tags.length > 0, notes: (conv) => view(conv).hasNote, messages: (conv) => view(conv).hasThread }[v];
            break;
          case "since": fn = (conv) => conv.lastActivityAt >= c.ts; break;
          case "before": fn = (conv) => conv.lastActivityAt < c.ts; break;
          case "degree": fn = (conv) => view(conv).degree === Number(v); break;
          case "name": { const nv = norm(v); fn = (conv) => view(conv).names.includes(nv); break; }
          default: fn = () => true;
        }
      }
      const part = spec && spec.msg ? fn : (conv) => !!fn(conv);
      return c.neg ? (conv) => { const r = part(conv); return r === null ? null : !r; } : part;
    });
    const check = (conv) => {
      let open = false;
      for (const t of tests) {
        const r = t(conv);
        if (r === false) return false;
        if (r === null) open = true;
      }
      return open ? null : true;
    };
    const pred = (conv) => check(conv) === true;
    pred.check = check;
    return pred;
  }

  // Words to mark in the results: positive text terms, and the text message filters look for.
  function highlightTerms(parsed) {
    return parsed.clauses.filter((c) => !c.neg && (c.kind === "text" || (c.kind === "filter" && keySpec(c.key) && keySpec(c.key).msg))).map((c) => c.value).filter(Boolean);
  }

  // Autocomplete for the token under the caret.
  function suggest(q, caret, ctx) {
    const tokens = tokenize(q);
    const tok = tokens.find((t) => t.type !== "ws" && caret >= t.start && caret <= t.end);
    const tags = (ctx && ctx.tags) || [];
    if (!tok) {
      return { from: caret, to: caret, items: Object.keys(KEYS).map((k) => ({ insert: k + ":", label: k + ":", detail: KEYS[k].help, keepOpen: true })) };
    }
    if (tok.type === "filter" && caret > tok.keyEnd) {
      const spec = keySpec(tok.key);
      if (!spec) return null;
      if (spec.scopes) {
        // Only the word that says whose messages: message:mi -> message:mine:
        if (tok.sub ? caret > tok.subEnd : q[tok.valueStart] === '"') return null;
        const from = tok.sub ? tok.subStart : tok.valueStart;
        const prefix = q.slice(from, caret).toLowerCase();
        const items = Object.keys(spec.scopes).filter((s) => s.startsWith(prefix)).map((s) => ({ insert: s + ":", label: s + ":", detail: spec.scopes[s], keepOpen: true }));
        return items.length ? { from, to: tok.sub ? tok.subEnd + 1 : tok.valueEnd, items } : null;
      }
      const prefix = norm(q.slice(tok.valueStart, caret).replace(/^"/, ""));
      let items = [];
      if (spec.values === "date") {
        items = Object.keys(DATE_HINTS).map((v) => ({ insert: v, label: v, detail: DATE_HINTS[v] }));
      } else if (spec.values && typeof spec.values === "object") {
        items = Object.keys(spec.values).map((v) => ({ insert: v, label: v, detail: spec.values[v] }));
      } else if (tok.key === "tag") {
        items = tags.map((t) => ({ insert: /\s/.test(t) ? '"' + t + '"' : t, label: t, detail: "Tag" }));
      }
      items = items.filter((it) => norm(it.label).startsWith(prefix));
      return items.length ? { from: tok.valueStart, to: tok.valueEnd, items } : null;
    }
    if (tok.type === "term" || (tok.type === "filter" && caret <= tok.keyEnd)) {
      const wordStart = tok.start + (tok.neg ? 1 : 0);
      const prefix = q.slice(wordStart, caret).toLowerCase();
      if (!prefix || !/^[a-z]+$/.test(prefix)) return null;
      const items = Object.keys(KEYS).filter((k) => k.startsWith(prefix) && k !== prefix).map((k) => ({ insert: k + ":", label: k + ":", detail: KEYS[k].help, keepOpen: true }));
      const end = tok.type === "filter" ? tok.keyEnd + 1 : tok.end;
      return items.length ? { from: wordStart, to: end, items } : null;
    }
    return null;
  }

  // Short description of the token under the caret, shown under the search bar.
  function describe(q, caret, ctx) {
    const parsed = parse(q, ctx);
    const tok = parsed.tokens.find((t) => t.type !== "ws" && caret >= t.start && caret <= t.end);
    if (!tok) return null;
    if (tok.diag) return { level: tok.diag.level, text: tok.diag.message };
    const not = tok.neg ? "Excludes: " : "";
    if (tok.type === "filter") {
      const spec = keySpec(tok.key);
      if (!spec) return null;
      const lv = tok.value.toLowerCase();
      const vals = spec.values && typeof spec.values === "object" && has(spec.values, lv) ? spec.values[lv] : null;
      if (spec.values === "date") {
        const ts = parseDate(tok.value, ctx && ctx.now);
        const d = new Date(ts).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
        return { level: "info", text: not + (tok.key === "since" ? "Latest activity on or after " : "Latest activity before ") + d };
      }
      if (tok.key === "tag") return { level: "info", text: not + "Tagged \"" + tok.value + "\"" };
      if (spec.msg) return { level: "info", text: not + spec.says[tok.sub ? SCOPE_WHO[tok.sub] : "any"] + " \"" + tok.value + "\"" };
      if (tok.key === "name") return { level: "info", text: not + "Name contains \"" + tok.value + "\"" };
      return { level: "info", text: not + (vals || spec.help) };
    }
    return { level: "info", text: not + "Name, headline, notes, tags or message text contains \"" + tok.value + "\"" };
  }

  LIM.query = { KEYS, tokenize, parse, compile, suggest, describe, highlightTerms, messageView, norm, parseDate };
})(window.LIM = window.LIM || {});
