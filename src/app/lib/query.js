// The filter language used by the search bar, e.g.  folder:other from:them -tag:done "budget review"
// Tokenizing keeps character positions so the search bar can color each part and point at errors.
// Parts next to each other all have to match (and). "or" between parts lets either side match, and
// parentheses group parts: folder:focused (is:unread or tag:vip). Parts next to each other group
// before "or" does, so  a b or c  means  (a and b) or c.
// message: looks at message text only, has:attachment at attachments. Both can say which messages
// count with the same words: last: for only the latest message, mine: or theirs: for who wrote
// it, or both (message:last:theirs:"next week", has:mine:attachment). A conversation whose
// messages are not all downloaded can leave them undecided: see compile().
(function (LIM) {
  "use strict";

  const DAY = 86400000;

  // The words that can go between message: or has: and the value, to say which messages count:
  // last: for only the latest, mine: or theirs: for who wrote it. last: can be followed by mine:
  // or theirs: (message:last:mine:...). In a group, theirs: means anyone but you.
  const SCOPES = { last: "Only the latest message", mine: "Messages you sent", theirs: "Messages they sent" };
  const SCOPE_NEXT = { last: ["mine", "theirs"] };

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
    tag: { help: "A tag you added", values: null, example: 'tag:weekly  tag:"design review"' },
    // has:attachment: a file, picture, video or voice message in a message. The scope words go only
    // with attachment, as in has:last:theirs:attachment.
    has: {
      help: "Has tags, a note, downloaded messages or an attachment",
      values: { tags: "At least one tag", notes: "A note", messages: "Full message text downloaded", attachment: "A message has an attachment" },
      scopes: SCOPES,
      scopeValue: "attachment",
    },
    since: { help: "Active on or after a date: 7d, 2w, 3m, 1y, today, yesterday or 2026-12-01", values: "date" },
    before: { help: "Active before a date, written as for since:", values: "date" },
    degree: { help: "Connection degree", values: { 1: "1st-degree connection", 2: "2nd-degree", 3: "3rd-degree or more" } },
    name: { help: "Text in the person's name only", values: null, example: 'name:"Ana Ruiz"' },
    // Text in messages: message:"budget review", message:mine:resume, message:last:theirs:"next week".
    message: {
      help: "Text in a message",
      values: null,
      example: 'message:"budget review"  message:mine:resume',
      msg: true,
      scopes: SCOPES,
    },
  };

  const SCOPE_WHO = { mine: "me", theirs: "them" };
  // The words between a key and its value, as the tokenizer found them: has:last:mine: -> ["last", "mine"].
  const subWords = (t) => (t.subs || []).map((x) => x.word);
  // Which messages the scope words pick: { latest, who }, who being any, me or them.
  function scopeOf(words) {
    return { latest: words[0] === "last", who: SCOPE_WHO[words[words.length - 1]] || "any" };
  }
  const WHICH = {
    any: { any: "A message", me: "A message you sent", them: "A message they sent" },
    latest: { any: "The latest message", me: "Your latest message", them: "Their latest message" },
  };
  // What a filter with these scope words looks for, as the line under the search bar says it.
  function scopeSays(key, words) {
    const s = scopeOf(words);
    const which = WHICH[s.latest ? "latest" : "any"][s.who];
    return KEYS[key].scopeValue ? which + " has an attachment" : "Text in " + which.charAt(0).toLowerCase() + which.slice(1);
  }
  // Names the message filters had before, and what to write now: 0.13's, and last: (0.14 to 0.21).
  const RENAMED = { mine: "message:mine:", theirs: "message:theirs:", mylast: "message:last:mine:", theirlast: "message:last:theirs:", last: "message:last:" };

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

  // The words that join parts: and, or (any case). Quote them to look for the word itself.
  const OPS = { and: "and", or: "or" };

  // Splits the query into tokens with positions. Token types: ws, term, phrase, filter, op (and,
  // or), open and close (parentheses). "(" opens a group at the start of a part (-( excludes the
  // group); ")" outside quotes always closes one, so  is:unread)  is a filter and a ")".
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
      if (q[i] === ")") {
        tokens.push({ type: "close", start, end: i + 1, raw: ")", neg: false });
        i++;
        continue;
      }
      let neg = false;
      if (q[i] === "-" && i + 1 < q.length && !/[\s)]/.test(q[i + 1])) { neg = true; i++; }
      if (q[i] === "(") {
        tokens.push({ type: "open", start, end: i + 1, raw: q.slice(start, i + 1), neg });
        i++;
        continue;
      }
      if (q[i] === '"') {
        const close = q.indexOf('"', i + 1);
        const end = close < 0 ? q.length : close + 1;
        tokens.push({ type: "phrase", start, end, raw: q.slice(start, end), neg, value: q.slice(i + 1, close < 0 ? q.length : close), unterminated: close < 0 });
        i = end;
        continue;
      }
      // a word, possibly key:value or key:"quoted value"
      let j = i;
      while (j < q.length && !/\s/.test(q[j]) && q[j] !== ":" && q[j] !== '"' && q[j] !== ")") j++;
      if (q[j] === ":" && j > i && /^[a-zA-Z]+$/.test(q.slice(i, j))) {
        const key = q.slice(i, j).toLowerCase();
        const keyStart = i, keyEnd = j;
        let k = j + 1;
        // message:mine:text, has:last:mine:attachment. A word close to mine, theirs or last counts
        // too, so a typo is pointed out; other words before a colon are text (message:https://...).
        // At most two: last: then mine: or theirs:.
        const subs = [];
        // An old name (last:theirs:"next week") reads like the filter it became, to say what to write.
        const spec = keySpec(key) || (has(RENAMED, key) ? KEYS.message : null);
        if (spec && spec.scopes) {
          while (subs.length < 2) {
            let m = k;
            while (m < q.length && /[a-zA-Z]/.test(q[m])) m++;
            const word = q.slice(k, m).toLowerCase();
            if (!(q[m] === ":" && m > k && (has(spec.scopes, word) || closest(word, Object.keys(spec.scopes))))) break;
            subs.push({ word, start: k, end: m });
            k = m + 1;
          }
        }
        const sub = subs.length ? subs.map((x) => x.word).join(":") : null;
        const subStart = subs.length ? subs[0].start : -1, subEnd = subs.length ? subs[subs.length - 1].end : -1;
        let value, valueStart = k, unterminated = false;
        if (q[k] === '"') {
          const close = q.indexOf('"', k + 1);
          value = q.slice(k + 1, close < 0 ? q.length : close);
          unterminated = close < 0;
          k = close < 0 ? q.length : close + 1;
        } else {
          while (k < q.length && !/\s/.test(q[k]) && q[k] !== ")") k++;
          value = q.slice(valueStart, k);
        }
        tokens.push({ type: "filter", start, end: k, raw: q.slice(start, k), neg, key, keyStart, keyEnd, sub, subs, subStart, subEnd, value, valueStart, valueEnd: k, unterminated });
        i = k;
        continue;
      }
      while (j < q.length && !/\s/.test(q[j]) && q[j] !== ")") j++;
      const word = q.slice(neg ? start + 1 : start, j);
      if (!neg && has(OPS, word.toLowerCase())) tokens.push({ type: "op", start, end: j, raw: word, neg: false, value: OPS[word.toLowerCase()] });
      else tokens.push({ type: "term", start, end: j, raw: q.slice(start, j), neg, value: word });
      i = j;
    }
    return tokens;
  }

  // Checks each token and attaches a diagnostic: { level: "error"|"warning", message }.
  function parse(q, ctx) {
    const tokens = tokenize(q || "");
    const knownTags = (ctx && ctx.tags) || [];
    const clauses = [];
    // Each part that tests something keeps its clause on its token, for buildTree().
    const add = (t, c) => { clauses.push(c); t.clause = c; };
    for (const t of tokens) {
      if (t.type === "ws" || t.type === "op" || t.type === "open" || t.type === "close") continue;
      if (t.type === "phrase") {
        if (t.unterminated) t.diag = { level: "error", message: "Add a closing quote to finish this phrase." };
        if (t.value) add(t, { kind: "text", value: t.value, neg: t.neg, token: t });
        continue;
      }
      if (t.type === "term") {
        if (t.value && t.value !== "-") add(t, { kind: "text", value: t.value, neg: t.neg, token: t });
        continue;
      }
      // filter
      const spec = keySpec(t.key);
      if (!spec) {
        if (has(RENAMED, t.key)) {
          // last:theirs:x -> message:last:theirs:
          const now = RENAMED[t.key] + (t.key === "last" && t.subs.length === 1 && has(SCOPE_WHO, t.subs[0].word) ? t.subs[0].word + ":" : "");
          t.diag = { level: "error", message: "Unknown filter \"" + t.key + ":\". Use " + now + " instead." };
          continue;
        }
        const guess = closest(t.key, Object.keys(KEYS));
        t.diag = { level: "error", message: "Unknown filter \"" + t.key + ":\"." + (guess ? " Did you mean " + guess + ":?" : " Type a letter to see the filters.") };
        continue;
      }
      const v = t.value;
      const lead = t.key + ":" + (t.sub ? t.sub + ":" : "");
      const bad = t.subs.findIndex((x) => !has(spec.scopes, x.word));
      if (bad >= 0) {
        const guess = closest(t.subs[bad].word, Object.keys(spec.scopes));
        const before = subWords(t).slice(0, bad).map((w) => w + ":").join("");
        t.diag = { level: "error", message: "Did you mean " + t.key + ":" + before + guess + ":?" + (spec.msg ? " To look for the text \"" + q.slice(t.subs[bad].start, t.end) + "\", put it in quotes." : "") };
        continue;
      }
      // has:mine:last:... or has:last:last:...: only last: goes before mine: or theirs:.
      if (t.subs.length > 1 && !(SCOPE_NEXT[t.subs[0].word] || []).includes(t.subs[1].word)) {
        t.diag = { level: "error", message: "Only last: goes before mine: or theirs:, as in " + t.key + ":last:mine:" + (spec.scopeValue || "\"…\"") + "." };
        continue;
      }
      if (t.unterminated) { t.diag = { level: "error", message: "Add a closing quote to finish this value." }; continue; }
      if (!v) { t.diag = { level: "error", message: spec.msg ? "Add the text to look for after " + lead : "Add a value after " + lead }; continue; }
      if (spec.values === "date") {
        const ts = parseDate(v, ctx && ctx.now);
        if (ts == null) { t.diag = { level: "error", message: "Use a date like 7d, 2w, 3m, 1y, today or 2026-12-01." }; continue; }
        add(t, { kind: "filter", key: t.key, value: v, ts, neg: t.neg, token: t });
        continue;
      }
      if (spec.values && typeof spec.values === "object") {
        const lv = v.toLowerCase();
        if (!has(spec.values, lv)) {
          const opts = Object.keys(spec.values);
          const guess = closest(lv, opts);
          let message = t.key + ": takes " + opts.join(", ") + "." + (guess ? " Did you mean " + t.key + ":" + guess + "?" : "");
          // has:mine on its way to has:mine:attachment
          if (spec.scopeValue && has(spec.scopes, lv)) message = "Add a colon and " + spec.scopeValue + ": " + lead + lv + ":" + spec.scopeValue;
          t.diag = { level: "error", message };
          continue;
        }
        // mine:, theirs: and last: go only with attachment.
        if (t.subs.length && lv !== spec.scopeValue) {
          t.diag = { level: "error", message: lead + " takes only " + spec.scopeValue + ": " + lead + spec.scopeValue };
          continue;
        }
        add(t, { kind: "filter", key: t.key, scope: t.sub, value: lv, attach: !!spec.scopeValue && lv === spec.scopeValue, neg: t.neg, token: t });
        continue;
      }
      if (spec.msg) {
        if (!squash(v)) { t.diag = { level: "error", message: "Add the text to look for after " + lead }; continue; }
        const lv = v.toLowerCase();
        // message:last:7d reads like "in the last 7 days"; it still searches, but says how to filter by date.
        if (scopeOf(subWords(t)).latest && /^\d+[dwmy]$/.test(lv)) t.diag = { level: "warning", message: "Looks for the text \"" + v + "\" in messages. To filter by date, use since:" + lv + "." };
        // message:mine with no text: probably on the way to message:mine:text.
        const next = t.subs.length ? SCOPE_NEXT[t.subs[t.subs.length - 1].word] || [] : Object.keys(spec.scopes);
        if (t.value === t.raw.slice(t.valueStart - t.start) && next.includes(lv)) t.diag = { level: "warning", message: "Looks for the text \"" + v + "\". For " + scopeSays(t.key, subWords(t).concat(lv)).replace(/^Text in /, "") + ", add a colon and the text: " + lead + lv + ":\"…\"" };
        add(t, { kind: "filter", key: t.key, scope: t.sub, value: v, neg: t.neg, token: t });
        continue;
      }
      if (t.key === "tag" && knownTags.length && !knownTags.some((x) => norm(x) === norm(v))) {
        t.diag = { level: "warning", message: "No conversation has the tag \"" + v + "\" yet." };
      }
      add(t, { kind: "filter", key: t.key, value: v, neg: t.neg, token: t });
    }
    const tree = buildTree(tokens);
    return { tokens, clauses, tree, errors: tokens.filter((t) => t.diag && t.diag.level === "error") };
  }

  // Puts the parts together, following and, or and parentheses. A node is { clause },
  // { op: "and" | "or", parts: [nodes] } or { op: "not", part }; null tests nothing. A part with
  // an error drops out, as before. An "and" or "or" with nothing on one side, a group with
  // nothing in it, and a parenthesis without its partner get an error on that token; the rest
  // still filters (a group left open closes at the end).
  function buildTree(tokens) {
    const OPEN = "Add a closing ) to finish this group.";
    const frame = (tok) => ({ tok, branches: [[]], last: "start", opTok: null });
    const stack = [frame(null)];
    const top = () => stack[stack.length - 1];
    // An and or or with nothing after it, at the end of a group or of the whole filter.
    const dangling = (f) => {
      if (f.last === "op" && !f.opTok.diag) f.opTok.diag = { level: "error", message: "Add a filter after " + f.opTok.value + ", or remove it." };
    };
    const finish = (f) => {
      const ands = f.branches.filter((b) => b.length).map((b) => (b.length === 1 ? b[0] : { op: "and", parts: b }));
      const node = !ands.length ? null : ands.length === 1 ? ands[0] : { op: "or", parts: ands };
      return node && f.tok && f.tok.neg ? { op: "not", part: node } : node;
    };
    for (const t of tokens) {
      if (t.type === "ws") continue;
      const f = top();
      if (t.type === "op") {
        if (f.last === "start") t.diag = { level: "error", message: "Put a filter before " + t.value + ", or remove it." };
        else if (f.last === "op") t.diag = { level: "error", message: "Put a filter between " + f.opTok.value + " and " + t.value + ", or remove one." };
        else if (t.value === "or") f.branches.push([]);
        if (f.last !== "op") { f.last = "op"; f.opTok = t; }
        continue;
      }
      if (t.type === "open") { stack.push(frame(t)); continue; }
      if (t.type === "close") {
        if (stack.length === 1) { t.diag = { level: "error", message: "There is no ( for this ) to close. To look for \")\", put it in quotes." }; continue; }
        stack.pop();
        dangling(f);
        if (f.last === "start" && !f.tok.diag) f.tok.diag = { level: "error", message: "Put a filter between ( and ), or remove them." };
        const node = finish(f);
        const parent = top();
        if (node) parent.branches[parent.branches.length - 1].push(node);
        parent.last = "part";
        continue;
      }
      // filter, term or phrase. One with an error still counts as a part here, so the and or or
      // next to it is not blamed as well.
      if (t.clause) f.branches[f.branches.length - 1].push({ clause: t.clause });
      f.last = "part";
    }
    while (stack.length > 1) {
      const f = stack.pop();
      dangling(f);
      if (!f.tok.diag) f.tok.diag = { level: "error", message: OPEN };
      const node = finish(f);
      const parent = top();
      if (node) parent.branches[parent.branches.length - 1].push(node);
      parent.last = "part";
    }
    dangling(stack[0]);
    return finish(stack[0]);
  }

  // What the message filters know about a conversation's messages, from its downloaded thread
  // (if any) and the latest message, which every sync brings. Returns
  //   { complete, list: [{ me, text, att }], latest: { any, me, them } }
  // `list` holds the messages people wrote (not LinkedIn's own notes), oldest first, with their
  // text, InMail subject and file names squashed for matching, and att: whether it has an
  // attachment. `complete` is true when every message up to the latest is there. Each `latest`
  // entry is the newest message's entry (from anyone, from you, from them), null when there is no
  // such message, or undefined when it may be one that is not downloaded: without the whole
  // thread, only the latest message is sure.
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
    // A file, picture, video or voice message, not a GIF: from `media` (the attachments one by
    // one) or `attached` (their count), whichever linkedin.js gave the message. Messages kept from
    // before either only have `attachments`, which also counted what LinkedIn shows with a message
    // but is no attachment, such as a quoted message; the next download corrects them.
    const att = (m) => {
      if (m.recalled) return false;
      if (Array.isArray(m.media)) return m.media.some((x) => x && typeof x === "object" && x.kind !== "gif");
      if (Array.isArray(m.files) && m.files.length) return true;
      return (typeof m.attached === "number" ? m.attached : Number(m.attachments) || 0) > 0;
    };
    const entry = (m) => ({ me: !!m.fromMe, text: text(m), att: att(m) });
    const list = all.filter((m) => !m.system).map(entry);
    const newestOf = (pick) => {
      if (!complete) return latest && !latest.system && pick({ me: !!latest.fromMe }) ? entry(latest) : undefined;
      for (let i = list.length - 1; i >= 0; i--) if (pick(list[i])) return list[i];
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
  // null; -part turns true and false around and leaves null. Parts joined by and: false if any is
  // false, else null if any is null. Joined by or: true if any is true, else null if any is null.
  function compile(parsed, view) {
    const leaf = (c) => {
      let fn;
      const spec = c.kind === "filter" ? keySpec(c.key) : null;
      if (c.kind === "text") {
        const needle = norm(c.value);
        fn = (conv) => view(conv).blob.includes(needle);
      } else if (spec && spec.msg) {
        const needle = squash(c.value);
        const s = scopeOf(c.scope ? c.scope.split(":") : []);
        fn = messageTest(s.latest, s.who, (p) => p.text.includes(needle));
      } else if (c.attach) {
        const s = scopeOf(c.scope ? c.scope.split(":") : []);
        fn = messageTest(s.latest, s.who, (p) => p.att);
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
      const part = (spec && spec.msg) || c.attach ? fn : (conv) => !!fn(conv);
      return c.neg ? not(part) : part;
    };
    // Whether a message from `who` passes `hit`: the newest one only (latest), or any of them.
    // null when that depends on messages that are not downloaded.
    const messageTest = (latest, who, hit) => {
      if (latest) {
        return (conv) => {
          const p = view(conv).msg.latest[who];
          return p === undefined ? null : p !== null && hit(p);
        };
      }
      const pick = WHO[who];
      return (conv) => {
        const m = view(conv).msg;
        return m.list.some((p) => pick(p) && hit(p)) ? true : m.complete ? false : null;
      };
    };
    const not = (f) => (conv) => { const r = f(conv); return r === null ? null : !r; };
    // and stops at the first false, or at the first true.
    const join = (fs, stop) => (conv) => {
      let open = false;
      for (const f of fs) {
        const r = f(conv);
        if (r === stop) return stop;
        if (r === null) open = true;
      }
      return open ? null : !stop;
    };
    const build = (node) => {
      if (node.clause) return leaf(node.clause);
      if (node.op === "not") return not(build(node.part));
      return join(node.parts.map(build), node.op === "or");
    };
    // A parsed filter from before and and or: every clause has to match.
    const tree = parsed.tree !== undefined ? parsed.tree : (parsed.clauses || []).length ? { op: "and", parts: parsed.clauses.map((clause) => ({ clause })) } : null;
    const check = tree ? build(tree) : () => true;
    const pred = (conv) => check(conv) === true;
    pred.check = check;
    return pred;
  }

  // Words to mark in the results: text terms and the text message filters look for, unless they
  // are excluded (by - in front of them or of a group around them).
  function highlightTerms(parsed) {
    const out = [];
    const isText = (c) => c.kind === "text" || (c.kind === "filter" && keySpec(c.key) && keySpec(c.key).msg);
    const walk = (node, neg) => {
      if (!node) return;
      if (node.clause) { if (neg === !!node.clause.neg && isText(node.clause) && node.clause.value) out.push(node.clause.value); return; }
      if (node.op === "not") return walk(node.part, !neg);
      node.parts.forEach((p) => walk(p, neg));
    };
    if (parsed.tree !== undefined) walk(parsed.tree, false);
    else (parsed.clauses || []).forEach((clause) => walk({ clause }, false));
    return out;
  }

  // Autocomplete for the token under the caret.
  function suggest(q, caret, ctx) {
    const tokens = tokenize(q);
    // Right after ( the filters are offered as on an empty spot.
    const tok = tokens.find((t) => t.type !== "ws" && t.type !== "open" && t.type !== "close" && caret >= t.start && caret <= t.end);
    const tags = (ctx && ctx.tags) || [];
    if (tok && tok.type === "op") return null;
    if (!tok) {
      return { from: caret, to: caret, items: Object.keys(KEYS).map((k) => ({ insert: k + ":", label: k + ":", detail: KEYS[k].help, keepOpen: true })) };
    }
    if (tok.type === "filter" && caret > tok.keyEnd) {
      const spec = keySpec(tok.key);
      if (!spec) return null;
      if (spec.scopes) {
        // The words between the key and the value (message:mi -> message:mine:, has:last:th ->
        // has:last:theirs:), and the values, if the filter has a list of them. Text gets none.
        const at = tok.subs.findIndex((x) => caret >= x.start && caret <= x.end);
        if (at < 0 && q[tok.valueStart] === '"') return null;
        const before = subWords(tok).slice(0, at < 0 ? tok.subs.length : at);
        const from = at < 0 ? tok.valueStart : tok.subs[at].start;
        const to = at < 0 ? tok.valueEnd : tok.subs[at].end + 1;
        const prefix = q.slice(from, caret).toLowerCase();
        const next = !before.length ? Object.keys(spec.scopes) : SCOPE_NEXT[before[before.length - 1]] || [];
        let items = next.map((s) => ({ insert: s + ":", label: s + ":", detail: scopeSays(tok.key, before.concat(s)), keepOpen: true }));
        if (at < 0 && spec.values && typeof spec.values === "object") {
          const vals = before.length ? [spec.scopeValue] : Object.keys(spec.values);
          items = vals.map((v) => ({ insert: v, label: v, detail: before.length ? scopeSays(tok.key, before) : spec.values[v] })).concat(items);
        }
        items = items.filter((it) => it.insert.startsWith(prefix));
        return items.length ? { from, to, items } : null;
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
    const at = (t) => t.type !== "ws" && caret >= t.start && caret <= t.end;
    // A part next to a parenthesis says what it is; the parenthesis speaks when it is alone.
    const tok = parsed.tokens.find((t) => at(t) && t.type !== "open" && t.type !== "close") || parsed.tokens.find(at);
    if (!tok) return null;
    if (tok.diag) return { level: tok.diag.level, text: tok.diag.message };
    if (tok.type === "op") return { level: "info", text: tok.value === "or" ? "Either side can match. Parts next to each other group first: a b or c means (a b) or c." : "Both sides have to match, as when parts are next to each other." };
    if (tok.type === "open") return { level: "info", text: tok.neg ? "Excludes everything this group matches" : "Starts a group: what is inside counts as one part" };
    if (tok.type === "close") return { level: "info", text: "Ends the group" };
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
      if (spec.msg) {
        const s = scopeOf(subWords(tok));
        return { level: "info", text: not + WHICH[s.latest ? "latest" : "any"][s.who] + " contains \"" + tok.value + "\"" };
      }
      if (tok.key === "name") return { level: "info", text: not + "Name contains \"" + tok.value + "\"" };
      if (spec.scopeValue && lv === spec.scopeValue) return { level: "info", text: not + scopeSays(tok.key, subWords(tok)) };
      return { level: "info", text: not + (vals || spec.help) };
    }
    return { level: "info", text: not + "Name, headline, notes, tags or message text contains \"" + tok.value + "\"" };
  }

  LIM.query = { KEYS, tokenize, parse, compile, suggest, describe, highlightTerms, messageView, norm, parseDate };
})(window.LIM = window.LIM || {});
