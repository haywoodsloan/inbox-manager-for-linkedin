// Runs inside linkedin.com tabs. The Inbox Manager page sends LinkedIn API requests here so
// they go out from linkedin.com itself, with your normal session, exactly like the LinkedIn
// website's own requests. It also notes which version of LinkedIn's messaging API the
// website is using, so the Inbox Manager keeps working after LinkedIn updates.
(function () {
  "use strict";

  // Firefox can load this file twice in one tab (once from the manifest, once on demand).
  // A second copy would answer every request a second time, which would send messages twice.
  if (globalThis.__limBridgeLoaded) return;
  globalThis.__limBridgeLoaded = true;

  const API_PREFIX = "/voyager/api/";
  const METHODS = ["GET", "POST"];
  // The only request that changes anything on LinkedIn: sending a message.
  const WRITE_PATH = "/voyager/api/voyagerMessagingDashMessengerMessages";
  const WRITE_ACTION = "createMessage";
  const hasBrowser = typeof browser !== "undefined" && browser && browser.runtime;

  function csrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)JSESSIONID="?([^";]+)/);
    return m ? m[1] : null;
  }

  // LinkedIn sets this cookie while you are signed in. Only a hint: the API has the final say.
  function looksSignedIn() {
    return /(?:^|;\s*)liap=true/.test(document.cookie);
  }

  // Accepts only same-origin LinkedIn API paths. "/voyager/api/../x" and similar are rejected.
  function apiUrl(path) {
    if (typeof path !== "string" || !path.startsWith(API_PREFIX)) return null;
    let u;
    try { u = new URL(path, location.origin); } catch (e) { return null; }
    if (u.origin !== location.origin || !u.pathname.startsWith(API_PREFIX)) return null;
    return u.href;
  }

  // In Firefox, content.fetch sends the request as the page itself (same origin, same cookies).
  const hasContentFetch = () => typeof content !== "undefined" && content && typeof content.fetch === "function";

  function viaPage(url, init) {
    // cloneInto hands the page a copy of the options that it is allowed to read.
    const pageInit = typeof cloneInto === "function" ? cloneInto(init, window) : init;
    return content.fetch(url, pageInit);
  }

  // Reads fall back to the content script's own fetch if the page's fetch fails, and remember
  // when the page's fetch has never worked. Requests that change something are sent once only.
  let pageWorked = false;
  let pageBroken = false;
  async function apiFetch(url, init, isRead) {
    if (!hasContentFetch() || pageBroken) return fetch(url, init);
    if (!isRead) return viaPage(url, init);
    try {
      const res = await viaPage(url, init);
      pageWorked = true;
      return res;
    } catch (e) {
      const res = await fetch(url, init);
      if (!pageWorked) pageBroken = true;
      return res;
    }
  }

  async function staticFetch(url) {
    const init = { method: "GET", credentials: "omit", cache: "force-cache" };
    if (!hasContentFetch()) return fetch(url, init);
    try { return await viaPage(url, init); } catch (e) { return fetch(url, init); }
  }

  async function handleApi(msg) {
    const url = apiUrl(msg && msg.path);
    if (!url) return { status: 0, sent: false, error: "Only LinkedIn API paths are allowed." };
    const method = String(msg.method || "GET").toUpperCase();
    if (!METHODS.includes(method)) return { status: 0, sent: false, error: "This kind of request is not allowed." };
    const token = csrfToken();
    if (!token) return { status: 401, sent: false, error: "Not signed in to LinkedIn in this tab." };
    const headers = {
      "csrf-token": token,
      "accept": typeof msg.accept === "string" ? msg.accept : "application/graphql",
      "x-restli-protocol-version": "2.0.0",
    };
    const init = { method, credentials: "include", headers };
    const isRead = method === "GET";
    if (!isRead) {
      const target = new URL(url);
      if (target.pathname !== WRITE_PATH || target.searchParams.get("action") !== WRITE_ACTION) return { status: 0, sent: false, error: "This kind of request is not allowed." };
      if (typeof msg.body !== "string") return { status: 0, sent: false, error: "The request has no content." };
      headers["content-type"] = typeof msg.contentType === "string" ? msg.contentType : "text/plain;charset=UTF-8";
      init.body = msg.body;
    }
    let res;
    try {
      res = await apiFetch(url, init, isRead);
    } catch (e) {
      // A request that changes something may have reached LinkedIn before the connection failed.
      return { status: 0, sent: isRead ? false : "unknown", error: String((e && e.message) || e) };
    }
    let finalPath = "";
    try { finalPath = new URL(res.url || url).pathname; } catch (e) {}
    let text = "";
    try { text = await res.text(); } catch (e) {}
    return {
      status: res.status,
      text,
      // LinkedIn answers signed-out API calls by redirecting to a sign-in page.
      redirected: !!res.redirected && !finalPath.startsWith(API_PREFIX),
      contentType: (res.headers && res.headers.get && res.headers.get("content-type")) || "",
    };
  }

  // ---------- which query versions is LinkedIn using? ----------

  // 1. From requests the LinkedIn page has already made.
  function fromRequests(entries) {
    const found = {};
    for (const e of entries || []) {
      const url = (e && e.name) || "";
      if (url.indexOf("voyagerMessagingGraphQL") < 0) continue;
      const q = (url.match(/queryId=([A-Za-z]+\.[0-9a-f]+)/) || [])[1];
      if (!q) continue;
      let vars = "";
      try { vars = decodeURIComponent((url.match(/variables=([^&]*)/) || [])[1] || ""); } catch (err) {}
      if (q.startsWith("messengerConversations.") && vars.startsWith("(query:")) found.conversationsByCategory = q;
      else if (q.startsWith("messengerMessages.") && vars.startsWith("(conversationUrn:")) found.messages = q;
    }
    return found;
  }

  // 2. From LinkedIn's own script, which lists every query by name next to its current ID.
  const QUERY_NAMES = {
    conversationsByCategory: ["find-conversations-by-category-v2"],
    messages: ["sync-messages"],
  };

  function fromScriptText(text, found) {
    for (const key of Object.keys(QUERY_NAMES)) {
      if (found[key]) continue;
      for (const name of QUERY_NAMES[key]) {
        const needle = 'name:"' + name + '"';
        for (let at = text.indexOf(needle); at >= 0 && !found[key]; at = text.indexOf(needle, at + needle.length)) {
          const m = text.slice(Math.max(0, at - 220), at).match(/id:"(messenger[A-Za-z]+\.[0-9a-f]{32})",typeName:"[^"]*",$/);
          if (m) found[key] = m[1];
        }
        if (found[key]) break;
      }
    }
    return found;
  }

  function resourceEntries() {
    try { return performance.getEntriesByType("resource"); } catch (e) { return []; }
  }

  async function fromScripts() {
    const found = {};
    const want = Object.keys(QUERY_NAMES).length;
    const seen = new Set();
    const urls = [];
    for (const e of resourceEntries()) {
      const u = (e && e.name) || "";
      if (!/^https:\/\/static\.licdn\.com\//.test(u) || /\.(png|jpe?g|gif|svg|webp|avif|woff2?|ttf|css|ico)(\?|$)/i.test(u)) continue;
      if (!seen.has(u)) { seen.add(u); urls.push(u); }
    }
    const deadline = Date.now() + 25000;
    const large = [];
    const scan = async (url, sizeLimit) => {
      let res;
      try { res = await staticFetch(url); } catch (e) { return; }
      if (!res || !res.ok) return;
      const size = Number(res.headers.get("content-length") || 0);
      if (sizeLimit && size > sizeLimit) { large.push(url); return; }
      let text = "";
      try { text = await res.text(); } catch (e) { return; }
      if (text.indexOf("messengerConversations.") >= 0) fromScriptText(text, found);
    };
    for (const url of urls.slice(0, 200)) {
      if (Object.keys(found).length >= want || Date.now() > deadline) break;
      await scan(url, 6000000);
    }
    for (const url of large) {
      if (Object.keys(found).length >= want || Date.now() > deadline) break;
      await scan(url, 0);
    }
    return found;
  }

  async function saveQueryIds(found) {
    if (!hasBrowser || !found || !Object.keys(found).length) return;
    const { queryIds = {} } = await browser.storage.local.get("queryIds");
    let changed = false;
    for (const k of Object.keys(found)) {
      if (queryIds[k] !== found[k]) { queryIds[k] = found[k]; changed = true; }
    }
    if (changed) await browser.storage.local.set({ queryIds });
  }

  async function discover(deep) {
    const found = fromRequests(resourceEntries());
    if (deep && Object.keys(found).length < Object.keys(QUERY_NAMES).length) {
      const more = await fromScripts();
      for (const k of Object.keys(more)) if (!found[k]) found[k] = more[k];
    }
    try { await saveQueryIds(found); } catch (e) {}
    return found;
  }

  function ping() {
    return { ok: true, signedIn: !!csrfToken(), looksSignedIn: looksSignedIn(), href: location.href };
  }

  const api = { handleApi, discover, fromRequests, fromScriptText, apiUrl, csrfToken, ping };

  if (!hasBrowser) {
    // Loaded outside the extension (tests): expose the handlers only.
    globalThis.__LIM_bridge = api;
    return;
  }

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || typeof msg !== "object") return undefined;
    if (sender && sender.id && sender.id !== browser.runtime.id) return undefined;
    if (msg.kind === "li-api") return handleApi(msg);
    if (msg.kind === "li-ping") return Promise.resolve(ping());
    if (msg.kind === "li-discover") return discover(true);
    return undefined;
  });

  // Note the query versions as the LinkedIn page uses them.
  setTimeout(() => { discover(false); }, 5000);
  try {
    let timer = null;
    const obs = new PerformanceObserver((list) => {
      const found = fromRequests(list.getEntries());
      if (!Object.keys(found).length) return;
      clearTimeout(timer);
      timer = setTimeout(() => { saveQueryIds(found).catch(() => {}); }, 500);
    });
    obs.observe({ type: "resource", buffered: false });
  } catch (e) {}
})();
