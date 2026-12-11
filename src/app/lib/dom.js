// Small DOM helpers. Everything that came from LinkedIn is inserted as text, never as HTML.
(function (LIM) {
  "use strict";

  // h("div", { class: "row", onclick: fn, dataset: { id: 1 }, "aria-label": "x" }, child, "text", ...)
  function h(tag, attrs) {
    const el = document.createElement(tag);
    const a = attrs || {};
    for (const k of Object.keys(a)) {
      const v = a[k];
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "value") el.value = v;
      else if (k === "checked") el.checked = !!v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (let i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function append(el, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { child.forEach((c) => append(el, c)); return; }
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }

  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  // Writes `text` into `el`, wrapping matches of any term in <mark>. Case- and accent-insensitive.
  function highlightInto(el, text, terms) {
    clear(el);
    const s = String(text || "");
    if (!terms || !terms.length || !s) { el.textContent = s; return el; }
    const folded = foldWithMap(s);
    const ranges = [];
    for (const term of terms) {
      const needle = LIM.query.norm(term);
      if (!needle) continue;
      let from = 0;
      for (;;) {
        const i = folded.text.indexOf(needle, from);
        if (i < 0) break;
        ranges.push([folded.map[i], folded.map[i + needle.length - 1] + 1]);
        from = i + needle.length;
      }
    }
    if (!ranges.length) { el.textContent = s; return el; }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push(r.slice());
    }
    let pos = 0;
    for (const [a, b] of merged) {
      if (a > pos) el.appendChild(document.createTextNode(s.slice(pos, a)));
      el.appendChild(h("mark", { text: s.slice(a, b) }));
      pos = b;
    }
    if (pos < s.length) el.appendChild(document.createTextNode(s.slice(pos)));
    return el;
  }

  // Lowercase, accent-free copy of `s`, plus a map from each folded index back to `s`.
  function foldWithMap(s) {
    let text = "";
    const map = [];
    for (let i = 0; i < s.length; i++) {
      const f = s[i].normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
      for (let k = 0; k < f.length; k++) { text += f[k]; map.push(i); }
    }
    return { text, map };
  }

  // First letters of the first and last words that have one. Emoji in a name are skipped, and
  // a letter outside the basic plane is kept whole.
  function initials(name) {
    const letters = String(name || "").split(/\s+/).map((w) => (w.match(/[\p{L}\p{N}]/u) || [""])[0]).filter(Boolean);
    if (!letters.length) return "?";
    return (letters[0] + (letters.length > 1 ? letters[letters.length - 1] : "")).toUpperCase();
  }

  function avatar(person, size) {
    const s = size || 32;
    const box = h("span", { class: "avatar", style: { width: s + "px", height: s + "px", fontSize: Math.round(s * 0.38) + "px" }, "aria-hidden": "true" }, initials(person && person.name));
    if (person && person.photo) {
      const img = h("img", { src: person.photo, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
      img.addEventListener("error", () => img.remove());
      box.appendChild(img);
    }
    return box;
  }

  const MIN = 60000, HOUR = 3600000, DAY = 86400000;
  function relTime(ts, now) {
    if (!ts) return "";
    const t = now || Date.now();
    const d = t - ts;
    if (d < MIN) return "now";
    if (d < HOUR) return Math.floor(d / MIN) + "m";
    const date = new Date(ts), today = new Date(t);
    if (d < DAY && date.getDate() === today.getDate()) return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    if (d < 6 * DAY) return date.toLocaleDateString(undefined, { weekday: "short" });
    if (date.getFullYear() === today.getFullYear()) return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function fullTime(ts) {
    if (!ts) return "";
    return new Date(ts).toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  LIM.dom = { h, append, clear, highlightInto, initials, avatar, relTime, fullTime };
})(window.LIM = window.LIM || {});
