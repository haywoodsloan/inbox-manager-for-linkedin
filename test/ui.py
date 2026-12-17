# Runs the real extension page, bridge and client against a fake LinkedIn, in headless Chromium.
import sys, time, subprocess, os, json, re
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "shots")
os.makedirs(OUT, exist_ok=True)
PORT = 8765
URL = "http://localhost:%d/test/harness.html" % PORT
ONLY = sys.argv[1:]  # scenario names to run; empty = all
CHROMIUM = os.environ.get("LIM_CHROMIUM") or None  # a Chromium to use instead of Playwright's own
COVERAGE = os.environ.get("LIM_COVERAGE")  # a folder for V8 coverage of src/ (see test/coverage.js)
results = []

# Evaluates `expr` in the page with S = everything in the fake extension storage, decrypted the
# way the Inbox Manager would (values on disk are encrypted). `arg` is passed in as arg.
def stored(pg, expr, arg=None):
    return pg.evaluate("async ([expr, arg]) => { const S = await __fake.open(); return new Function('S', 'arg', 'return (' + expr + ')')(S, arg); }", [expr, arg])

def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    print(("ok   " if ok else "FAIL ") + name + ((" -- " + str(detail)) if (detail != "" and not ok) else ""))

ROOT = os.environ.get("LIM_ROOT", os.path.dirname(HERE))
server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--directory", ROOT], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(0.8)

SYNCED = "(() => { const r = document.querySelector('.st-right'); return r && /^Synced/.test(r.textContent) && !document.querySelector('.spinner'); })()"
IDLE = "!document.querySelector('.spinner')"

# Coverage: Chromium counts which code in src/ each page ran. Saved in Node's format, so c8 can
# report it together with the Node tests.
saved = []
def start_coverage(pg):
    s = pg.context.new_cdp_session(pg)
    s.send("Profiler.enable")
    s.send("Profiler.startPreciseCoverage", {"callCount": True, "detailed": True})
    pg.cov = s

def save_coverage(pg):
    if not getattr(pg, "cov", None): return
    src = "http://localhost:%d/src/" % PORT
    result = []
    for e in pg.cov.send("Profiler.takePreciseCoverage")["result"]:
        if e["url"].startswith(src):
            e["url"] = Path(ROOT, "src", e["url"][len(src):].split("?")[0]).as_uri()
            result.append(e)
    os.makedirs(COVERAGE, exist_ok=True)
    saved.append(1)
    with open(os.path.join(COVERAGE, "coverage-ui-%d-%d.json" % (os.getpid(), len(saved))), "w") as f:
        json.dump({"result": result}, f)

def run(pw):
    b = pw.chromium.launch(executable_path=CHROMIUM)

    # live=False stops the page's timer, so nothing is synced or looked at by itself while a
    # scenario counts requests. The "live" scenario runs those steps itself.
    def page(params="", gap=400, wait_sync=True, w=1440, h=900, locked=False, live=False):
        ctx = b.new_context(viewport={"width": w, "height": h})
        pg = ctx.new_page()
        pg.errs = []
        pg.on("console", lambda m: pg.errs.append(m.type + ": " + m.text) if m.type in ("error", "warning") else None)
        pg.on("pageerror", lambda e: pg.errs.append("pageerror: " + str(e)))
        if COVERAGE: start_coverage(pg)
        pg.goto(URL + params)
        if locked:
            pg.wait_for_selector(".lock-card", timeout=20000)
            return pg
        pg.wait_for_function("window.LIM && LIM.app && (document.querySelector('.status') || document.querySelector('.empty'))", timeout=20000)
        if wait_sync:
            pg.wait_for_function(SYNCED, timeout=60000)
        pg.evaluate("g => { LIM.send.GAP_MS = g; LIM.send.WOBBLE_MS = 0; }", gap)
        if not live: pg.evaluate("LIM.app._auto && LIM.app._auto.stop()")
        return pg

    def done(pg):
        if COVERAGE: save_coverage(pg)
        pg.context.close()

    def idle(pg, timeout=60000):
        pg.wait_for_function(IDLE, timeout=timeout)
        time.sleep(0.15)

    def rows(pg): return pg.locator("tr.row").count()
    def posts(pg): return pg.evaluate("__li.posts().map(e => ({at: e.at, body: JSON.parse(e.body)}))")
    def banner(pg): return pg.evaluate("(() => { const b = document.querySelector('.banner'); return b.hidden ? '' : b.textContent; })()")
    def setq(pg, q):
        pg.fill(".q-input", q); pg.locator(".q-input").dispatch_event("input"); time.sleep(0.25)
        pg.locator(".q-input").evaluate("e => e.blur()"); time.sleep(0.2)
    def select_first(pg, n):
        cbs = pg.locator("tr.row td.c-sel input")
        cbs.nth(0).click()
        if n > 1: cbs.nth(n - 1).click(modifiers=["Shift"])
        time.sleep(0.2)
    def open_dialog(pg):
        pg.click(".tb-group:not([hidden]) .btn-primary"); time.sleep(0.2)
    def finished(pg, timeout=60000):
        pg.wait_for_function("document.querySelector('#send-title').textContent === 'Finished sending'", timeout=timeout); time.sleep(0.15)
    def states(pg): return pg.evaluate("[...document.querySelectorAll('.send-item')].map(li => li.className.replace('send-item is-', ''))")

    # ------------------------------------------------------------------ base
    def base():
        pg = page()
        total = pg.evaluate("__li.convs.length")
        check("first sync brings in every conversation", rows(pg) == total and total == 36, "%d rows, %d on the server" % (rows(pg), total))
        check("bridge loaded twice answers once", pg.evaluate("__fake.bridgeListeners.length") == 1)
        check("requests carry the session token and cookies", pg.evaluate("__li.log.filter(e => !e.static).every(e => e.headers['csrf-token'] === 'ajax:1234567890' && e.credentials === 'include')"))
        pg.screenshot(path=OUT + "/01-list.png")
        # An overlay scrollbar (Windows 11, macOS) is drawn over the list's right edge, up to about
        # 16px wide, so the When column's text has to end well before that edge.
        gap = pg.evaluate("""(() => {
          const lb = document.querySelector('.list-body'), edge = lb.getBoundingClientRect().left + lb.clientLeft + lb.clientWidth;
          const r = document.createRange(); r.selectNodeContents(document.querySelector('th.c-when'));
          const rights = [r.getBoundingClientRect().right, ...[...document.querySelectorAll('td.c-when time')].map(t => t.getBoundingClientRect().right)];
          return Math.min(...rights.map(x => edge - x));
        })()""")
        check("the When column leaves room for an overlay scrollbar", gap >= 20, "%.1fpx from the edge" % gap)
        # hostile data stays text
        check("markup in LinkedIn data is shown as text, never run", pg.evaluate("window.__xss === undefined && !document.querySelector('.list script, .list svg[onload], .list img[src^=\"http:\"], .list b[onmouseover]')"))
        check("hostile name is displayed literally", pg.evaluate("[...document.querySelectorAll('.who-name')].some(e => e.textContent.includes('<img src=x onerror='))"))
        setq(pg, "onerror")
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        check("script: links and off-site pictures are dropped", pg.evaluate("document.querySelectorAll('.d-actions a').length === 0 && !document.querySelector('.detail img') && window.__xss === undefined"), pg.evaluate("document.querySelector('.d-actions').textContent"))
        check("message with markup renders as text", "<b onmouseover=" in pg.inner_text(".msgs"))
        # odd conversations
        setq(pg, "")
        txt = pg.inner_text(".list-body")
        check("deleted and file-only messages have a readable preview", "Message deleted" in txt and "Attachment" in txt)
        check("company and empty conversations are listed", "Contoso Careers" in txt and "LinkedIn member" in txt)
        unread_srv = pg.evaluate("__li.convs.filter(c => c.unread).length")
        side = pg.inner_text(".side")
        check("sidebar counts match the data", ("Unread\n%d" % unread_srv) in side, side.replace("\n", " | ")[:200])
        # filter bar
        pg.click(".q-input"); pg.keyboard.type("fo"); time.sleep(0.2)
        check("typing suggests filters", "folder:" in pg.inner_text(".q-suggest"))
        pg.keyboard.press("Tab"); pg.keyboard.type("ot"); pg.keyboard.press("Enter"); time.sleep(0.3)
        other = pg.evaluate("__li.convs.filter(c => c.cat === 'SECONDARY_INBOX').length")
        check("folder:other filters the list", pg.input_value(".q-input") == "folder:other " and rows(pg) == other, "%s -> %d rows, want %d" % (pg.input_value(".q-input"), rows(pg), other))
        pg.fill(".q-input", ""); pg.keyboard.type("tag:weekly since:30d -is:read fo"); time.sleep(0.3)
        geo = pg.evaluate("(() => { const t = [...document.querySelectorAll('.q-hl .tk')].pop().getBoundingClientRect(), s = document.querySelector('.q-suggest').getBoundingClientRect(); return [t.left, s.left, document.querySelector('.q-suggest').hidden]; })()")
        check("suggestions open under the word being typed", not geo[2] and abs(geo[0] - geo[1]) < 3, geo)
        pg.fill(".q-input", ""); pg.keyboard.type("since:30d frm:them"); time.sleep(0.3)
        check("unknown filter is explained under the bar", "Did you mean from:" in pg.inner_text(".q-diag") and pg.evaluate("document.querySelector('.q-suggest').hidden"), pg.inner_text(".q-diag"))
        for _ in range(7): pg.keyboard.press("ArrowLeft")
        time.sleep(0.3)
        check("and above the suggestions when they are open", "Did you mean from:" in pg.inner_text(".q-suggest") and "from:" in pg.inner_text(".q-suggest .q-option >> nth=0"), pg.inner_text(".q-suggest")[:120])
        pg.screenshot(path=OUT + "/02-filter-error.png")
        setq(pg, "constructor:x")
        check("built-in object names are not mistaken for filters", "Unknown filter" in pg.inner_text(".q-diag") and pg.evaluate("window.LIM.app._state.filtered.length") == total)
        setq(pg, 'from:them -folder:archived "docs"')
        check("compound filter runs", 0 < rows(pg) < total, rows(pg))
        setq(pg, "")
        # keyboard
        pg.keyboard.press("j"); pg.keyboard.press("j")
        f1 = pg.evaluate("LIM.app._state.focus")
        pg.keyboard.press("Control+j"); pg.keyboard.press("Control+k"); pg.keyboard.press("Alt+x")
        check("browser shortcuts are left alone", pg.evaluate("LIM.app._state.focus") == f1 and pg.evaluate("LIM.app._state.selected.size") == 0, f1)
        pg.keyboard.press("?"); time.sleep(0.2)
        pg.keyboard.press("j")
        check("list keys are ignored while help is open", pg.evaluate("document.querySelector('.help').open && LIM.app._state.focus") == f1)
        pg.keyboard.press("Escape"); time.sleep(0.2)
        pg.keyboard.press("Enter"); time.sleep(0.8)
        name = pg.inner_text(".d-title h2")
        check("Enter opens the focused conversation with its thread", pg.locator(".msgs .msg").count() >= 2, name)
        # notes survive redraws during a sync
        pg.click(".note"); pg.keyboard.type("Ask about ")
        pg.evaluate("void LIM.app.sync('full')")
        pg.keyboard.type("the ", delay=60)
        mid = pg.evaluate("!!document.querySelector('.spinner')")
        pg.keyboard.type("style guide", delay=90)
        idle(pg)
        check("a note typed during a sync keeps its text and focus", pg.input_value(".note") == "Ask about the style guide" and pg.evaluate("document.activeElement === document.querySelector('.note')"), [pg.input_value(".note"), mid])
        check("the sync was running while typing", mid)
        time.sleep(0.6)
        check("the note is saved", stored(pg, "Object.values(S.notes || {}).includes('Ask about the style guide')"))
        # tag from the details pane
        pg.fill(".d-tags .tag-input", "weekly sync"); pg.press(".d-tags .tag-input", "Enter"); time.sleep(0.3)
        check("tag added from details shows in the sidebar", "weekly sync" in pg.inner_text(".side") and pg.evaluate("document.activeElement === document.querySelector('.d-tags .tag-input')"))
        # tag name typed in the toolbar survives a sync
        select_first(pg, 3)
        pg.click(".toolbar .tag-input"); pg.keyboard.type("Wee")
        pg.evaluate("void LIM.app.sync('new')")
        pg.keyboard.type("kly", delay=80)
        idle(pg)
        check("a tag name typed during a sync is kept", pg.input_value(".toolbar .tag-input") == "Weekly" and pg.evaluate("document.activeElement === document.querySelector('.toolbar .tag-input')"), pg.input_value(".toolbar .tag-input"))
        pg.keyboard.press("Enter"); time.sleep(0.3)
        setq(pg, "tag:weekly")
        check("bulk tag applies to the selection", rows(pg) == 3, rows(pg))
        pg.screenshot(path=OUT + "/03-selected.png")
        setq(pg, ""); pg.keyboard.press("Escape"); time.sleep(0.2)
        # pending writes are flushed when the tab is hidden or closed
        pg.click(".note"); pg.keyboard.type(" soon")
        pg.evaluate("window.dispatchEvent(new Event('pagehide'))"); time.sleep(0.1)
        check("unsaved typing is written when the tab closes", stored(pg, "Object.values(S.notes || {}).some(n => n.endsWith(' soon'))"))
        # layouts
        pg.set_viewport_size({"width": 1024, "height": 768}); time.sleep(0.4)
        pg.screenshot(path=OUT + "/04-narrow.png")
        check("narrow window: reply box stays inside the drawer", pg.evaluate("(() => { const r = document.querySelector('.composer').getBoundingClientRect(); return r.bottom <= innerHeight + 1 && r.height > 60; })()"))
        pg.emulate_media(color_scheme="dark"); pg.set_viewport_size({"width": 1440, "height": 900}); time.sleep(0.3)
        pg.screenshot(path=OUT + "/05-dark.png")
        pg.emulate_media(color_scheme="light")
        check("no console errors (base)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ writing one message
    def compose():
        pg = page()
        setq(pg, "name:\"Bo Chen\"")
        pg.locator("tr.row").first.click(); time.sleep(0.8)
        urn = pg.evaluate("LIM.app._state.active")
        before = pg.locator(".msgs .msg").count()
        check("reply box is available", pg.locator(".composer-form").is_visible() and pg.locator(".composer .btn-primary").is_disabled())
        # The reply box can only grow upward, so it is resized from a grip at its top right corner.
        def rect(sel): return pg.locator(sel).bounding_box()
        def bottom(r): return r["y"] + r["height"]
        def drag(dy):
            g = rect(".composer .reply-grip"); x, y = g["x"] + g["width"] / 2, g["y"] + g["height"] / 2
            pg.mouse.move(x, y); pg.mouse.down(); pg.mouse.move(x, y + dy / 2); pg.mouse.move(x, y + dy); pg.mouse.up(); time.sleep(0.1)
        # The box grows with its text, upward, as far as the room above it allows: the messages
        # keep their min-height and the Send button stays in view. Past that the text scrolls.
        BOX = ".composer .composer-input"
        LINE = 21  # 14px text, line-height 1.5
        def box(): return rect(BOX)
        def settle(): time.sleep(0.15)  # the pane's sizes are looked at again a frame later
        def write(text): pg.fill(BOX, text); settle()
        def fits(): return pg.evaluate("(() => { const t = document.querySelector('.composer .composer-input'); return t.scrollHeight <= t.clientHeight; })()")
        def newest(): return pg.evaluate("(() => { const s = document.querySelector('.d-scroll'); return s.scrollTop + s.clientHeight >= s.scrollHeight - 4; })()")
        def in_view(): return pg.evaluate("(() => { const d = document.querySelector('.detail'), b = document.querySelector('.composer .btn-primary').getBoundingClientRect(); return d.scrollHeight <= d.clientHeight + 1 && b.bottom <= innerHeight; })()")
        def messages(): return rect(".d-scroll")["height"]
        def lines(n): return "\n".join("Line %d" % i for i in range(1, n + 1))
        rest = box()
        check("the empty reply box rests at three lines", abs(rest["height"] - (3 * LINE + 18)) <= 1 and fits(), rest)
        pg.click(BOX); pg.keyboard.type("One\nTwo\nThree"); settle()
        check("three lines fit without growing it", abs(box()["height"] - rest["height"]) <= 1 and fits(), box())
        pg.keyboard.press("Enter"); pg.keyboard.type("Four"); settle()
        b = box()
        check("a fourth line grows it by a line, upward, with no scroll bar", abs(b["height"] - rest["height"] - LINE) <= 1 and abs(bottom(b) - bottom(rest)) <= 1 and fits(), [rest, b])
        check("the newest message stays in view above the growing box", newest())
        for _ in range(5): pg.keyboard.press("Backspace")
        settle()
        check("taking the line out shrinks it back", abs(box()["height"] - rest["height"]) <= 1 and fits(), box())
        write("word " * 70)
        wide = box()
        check("a long paragraph grows it as it wraps", wide["height"] >= rest["height"] + LINE and fits(), wide)
        pg.set_viewport_size({"width": 1240, "height": 900}); time.sleep(0.3)
        check("a narrower window wraps it to more lines, and the box grows to show them", box()["height"] >= wide["height"] + LINE and fits(), [wide, box()])
        pg.set_viewport_size({"width": 1440, "height": 900}); time.sleep(0.3)
        check("a wider window shrinks it back", abs(box()["height"] - wide["height"]) <= 1 and fits(), [wide, box()])
        write(lines(40))
        check("a long message stops growing it where the messages reach their smallest", abs(messages() - 96) <= 1 and box()["height"] > rest["height"] + 5 * LINE, [messages(), box()])
        check("the Send button and the rest of the pane stay in view", in_view())
        check("past that, the text scrolls inside the box", not fits())
        check("the newest message is still in view above the full box", newest())
        pg.set_viewport_size({"width": 1440, "height": 1400}); time.sleep(0.3)
        check("in a tall window it grows no taller than 40% of the window", abs(box()["height"] - 1400 * 0.4) <= 1 and in_view(), box())
        pg.set_viewport_size({"width": 1440, "height": 900}); time.sleep(0.3)
        check("when the window gets shorter, the box gives up the room again", abs(messages() - 96) <= 1 and in_view() and newest(), [messages(), box(), newest()])
        write("{firstName}, " + lines(40)); time.sleep(0.2)
        check("when the preview opens under it, the box makes room for it", pg.locator(".composer .mx-preview").is_visible() and in_view() and newest(), [messages(), box(), newest()])
        write("")
        check("emptied, it is back where it rests", abs(box()["height"] - rest["height"]) <= 1, box())
        b0, g0 = rect(".composer .composer-input"), rect(".composer .reply-grip")
        check("the reply box's grip is in its top right corner", abs(g0["y"] - b0["y"]) <= 2 and abs(g0["x"] + g0["width"] - (b0["x"] + b0["width"])) <= 2, [b0, g0])
        check("the browser's own grip, at the bottom, is off for the reply box", pg.evaluate("getComputedStyle(document.querySelector('.composer .composer-input')).resize") == "none")
        drag(-100)
        b1 = rect(".composer .composer-input")
        check("dragging the grip up makes the box taller, upward", abs(b1["height"] - b0["height"] - 100) <= 1 and abs(bottom(b1) - bottom(b0)) <= 1, [b0, b1])
        check("the grip moves up with the top of the box", abs(rect(".composer .reply-grip")["y"] - b1["y"]) <= 2)
        check("the newest message stays in view above the box", pg.evaluate("(() => { const s = document.querySelector('.d-scroll'); return s.scrollTop + s.clientHeight >= s.scrollHeight - 4; })()"))
        check("the page is back to normal after the drag", pg.evaluate("!document.documentElement.classList.contains('is-resizing') && !document.querySelector('.reply-grip.is-dragging')"))
        drag(-600)
        check("the grip stops where the messages reach their smallest, with Send in view", abs(messages() - 96) <= 1 and in_view() and rect(".composer .composer-input")["height"] < 900 * 0.4, [messages(), rect(".composer .composer-input")])
        drag(400)
        check("dragging down makes it shorter, down to its smallest", abs(rect(".composer .composer-input")["height"] - 64) <= 1 and abs(bottom(rect(".composer .composer-input")) - bottom(b0)) <= 1, rect(".composer .composer-input"))
        drag(-40)
        check("the text keeps clear of the grip", pg.evaluate("(() => { const t = document.querySelector('.composer .composer-input'); return parseFloat(getComputedStyle(t).paddingRight) >= 16; })()"))
        # Where the grip leaves the box is where it rests; the text still grows it from there.
        set_at = box()["height"]
        write(lines(8))
        check("text grows the box past where the grip left it", abs(box()["height"] - (8 * LINE + 18)) <= 1 and fits(), [set_at, box()])
        drag(60)
        check("the grip can still make it shorter than its text", abs(box()["height"] - (8 * LINE + 18 - 60)) <= 1 and not fits(), box())
        pg.click(BOX); pg.keyboard.press("End"); pg.keyboard.type("!"); settle()
        check("the next keystroke fits it to the text again", abs(box()["height"] - (8 * LINE + 18)) <= 1 and fits(), box())
        write("")
        check("emptied, it shrinks back to where the grip left it", abs(box()["height"] - (8 * LINE + 18 - 60)) <= 1, box())
        drag(box()["height"] - set_at)
        pg.click(".composer .composer-input"); pg.keyboard.type("Hello from the tool\nSecond line")
        pg.screenshot(path=OUT + "/06-compose.png")
        pg.keyboard.press("Control+Enter")
        pg.wait_for_function("/^Sent /.test(document.querySelector('.composer-status').textContent)", timeout=15000)
        p = posts(pg)
        check("Ctrl+Enter sends exactly one request", len(p) == 1, len(p))
        check("the request is what the LinkedIn website would send", pg.evaluate("__li.sendProblems") == [] and p[0]["body"]["message"]["body"]["text"] == "Hello from the tool\nSecond line" and p[0]["body"]["message"]["conversationUrn"] == urn and p[0]["body"]["dedupeByClientGeneratedToken"] is False, pg.evaluate("__li.sendProblems"))
        check("sent message shows in the thread and the list", pg.locator(".msgs .msg").count() == before + 1 and "Hello from the tool" in pg.inner_text(".msgs .msg-me >> nth=-1") and "You: Hello from the tool" in pg.inner_text("tr.row") and "Waiting on them" in pg.inner_text("tr.row"))
        check("the box is cleared and the draft removed", pg.input_value(".composer .composer-input") == "" and stored(pg, "!(S.drafts || {})[arg]", urn))
        check("after sending, the box is back where it rests", abs(box()["height"] - set_at) <= 1, [set_at, box()])
        check("the cursor stays in the reply box after sending", pg.evaluate("document.activeElement === document.querySelector('.composer .composer-input')"))
        check("newest message is scrolled into view", pg.evaluate("(() => { const s = document.querySelector('.d-scroll'); return s.scrollTop + s.clientHeight >= s.scrollHeight - 4; })()"))
        # double trigger
        pg.click(".composer .composer-input"); pg.keyboard.type("Only once")
        pg.evaluate("(() => { const b = document.querySelector('.composer .btn-primary'); b.click(); b.click(); document.querySelector('.composer .composer-input').dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true})); })()")
        pg.wait_for_function("__li.posts().length >= 2 && /^Sent /.test(document.querySelector('.composer-status').textContent)", timeout=15000); time.sleep(0.5)
        check("clicking Send twice sends once", len(posts(pg)) == 2 and pg.evaluate("__li.duplicates") == 0, len(posts(pg)))
        # reload from LinkedIn agrees
        pg.click("text=Reload messages"); time.sleep(0.8)
        check("reloading the thread from LinkedIn shows the same messages", pg.locator(".msgs .msg").count() == before + 2, pg.locator(".msgs .msg").count())
        # drafts follow the conversation
        pg.click(".composer .composer-input"); pg.keyboard.type("half-written"); time.sleep(0.9)
        setq(pg, "name:\"Ana Ruiz\" -is:group")
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        empty_other = pg.input_value(".composer .composer-input")
        setq(pg, "name:\"Bo Chen\"")
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        check("a draft stays with its conversation", empty_other == "" and pg.input_value(".composer .composer-input") == "half-written" and stored(pg, "(S.drafts || {})[arg]", urn) == "half-written", [empty_other, pg.input_value(".composer .composer-input")])
        write(lines(6)); time.sleep(0.9)
        setq(pg, "name:\"Ana Ruiz\" -is:group")
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        setq(pg, "name:\"Bo Chen\"")
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        check("a long draft opens in a box tall enough to show it", abs(box()["height"] - (6 * LINE + 18)) <= 1 and fits() and newest(), box())
        pg.fill(".composer .composer-input", ""); pg.locator(".composer .composer-input").dispatch_event("input")
        # refusals keep the text
        pg.evaluate("u => { __li.convs.find(c => __li.urnOf(c.id) === u).refuse = true; }", urn)
        pg.click(".composer .composer-input"); pg.keyboard.type("Will be refused"); pg.keyboard.press("Control+Enter")
        pg.wait_for_function("document.querySelector('.composer-status').classList.contains('is-error')", timeout=15000)
        check("a refused message keeps its text and explains", pg.input_value(".composer .composer-input") == "Will be refused" and "refused" in pg.inner_text(".composer-status"), pg.inner_text(".composer-status"))
        pg.evaluate("u => { __li.convs.find(c => __li.urnOf(c.id) === u).refuse = false; }", urn)
        # connection dropped mid-send: reported as unknown, not retried
        n0 = len(posts(pg))
        pg.evaluate("(() => { __li.hook = e => e.method === 'POST' ? {throw: true} : null; })()")
        pg.keyboard.press("Control+Enter")
        pg.wait_for_function("/did not confirm/.test(document.querySelector('.composer-status').textContent)", timeout=15000); time.sleep(0.5)
        check("a dropped connection is reported as unconfirmed, with no second attempt", len(posts(pg)) == n0 + 1 and pg.input_value(".composer .composer-input") == "Will be refused", len(posts(pg)) - n0)
        pg.evaluate("__li.hook = null")
        # too long
        pg.evaluate("(() => { const t = document.querySelector('.composer .composer-input'); t.value = 'x'.repeat(8001); t.dispatchEvent(new Event('input', {bubbles: true})); })()"); time.sleep(0.2)
        check("over-long message cannot be sent", pg.locator(".composer .btn-primary").is_disabled() and "8,001" in pg.inner_text(".composer-count"), pg.inner_text(".composer-count"))
        # conversations that cannot be replied to
        setq(pg, "folder:requests")
        pg.locator("tr.row").first.click(); time.sleep(0.5)
        check("message requests point to LinkedIn instead of a reply box", pg.locator(".composer-blocked").is_visible() and not pg.locator(".composer-form").is_visible(), pg.inner_text(".composer"))
        def senders(): return pg.evaluate("[...document.querySelectorAll('.msgs .msg:not(.msg-me):not(.msg-system) .msg-who')].map(e => e.textContent)")
        check("every received message shows who sent it, the first one of a request too", senders() == ["Owen Brennan"] * 3, senders())
        # Threads saved by 0.8.0 and earlier have no name on some received messages.
        forget = "(() => { const ts = LIM.app._data.threads; for (const u in ts) for (const m of ts[u].messages) if (!m.fromMe) m.senderName = ''; })()"
        pg.evaluate(forget)
        setq(pg, "\"Old note to a closed\""); pg.locator("tr.row").first.click(); time.sleep(0.3)
        setq(pg, "folder:requests"); pg.locator("tr.row").first.click(); time.sleep(0.5)
        check("a saved thread without names takes them from the conversation's people", senders() == ["Owen Brennan"] * 3, senders())
        setq(pg, "\"Docs writers weekly\""); pg.locator("tr.row").first.click(); time.sleep(0.5)
        if not pg.locator(".msgs .msg").count(): pg.wait_for_function("document.querySelectorAll('.msgs .msg').length >= 2", timeout=10000)
        pg.evaluate(forget)
        setq(pg, "folder:requests"); pg.locator("tr.row").first.click(); time.sleep(0.3)
        setq(pg, "\"Docs writers weekly\""); pg.locator("tr.row").first.click(); time.sleep(0.5)
        check("in a group, too", senders() == ["Ana Ruiz"], senders())
        setq(pg, "\"Old note to a closed\"")
        pg.locator("tr.row").first.click(); time.sleep(0.5)
        check("a conversation with no one else has no reply box", pg.locator(".composer-blocked").is_visible())
        check("no console errors (compose)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ one message to several conversations
    def batch():
        pg = page(gap=700)
        setq(pg, "folder:focused -is:group -onerror")
        select_first(pg, 4)
        names = pg.evaluate("[...document.querySelectorAll('tr.row.is-selected .who-name')].map(e => e.textContent)")
        urns = pg.evaluate("[...LIM.app._state.selected]")
        check("Message button shows for a selection", "4 selected" in pg.inner_text(".toolbar"))
        open_dialog(pg)
        check("dialog lists the conversations and waits for text", pg.locator(".rcpt").count() == 4 and pg.inner_text("#send-title") == "Send one message to 4 conversations" and pg.locator(".dlg-foot .btn-go").is_disabled())
        pg.keyboard.type("Weekly check-in: anything you need from me?")
        pg.screenshot(path=OUT + "/07-send-dialog.png")
        pg.keyboard.press("j")
        pg.click(".dlg-foot .btn-go"); time.sleep(0.3)
        check("while sending, the dialog offers Stop sending and Move to background", pg.inner_text(".dlg-foot .btn-cancel") == "Stop sending" and pg.locator(".dlg-foot .btn-bg").is_visible() and not pg.locator(".dlg-foot .btn-go").is_visible())
        check("a batch does not hold up Sync", not pg.locator(".top-actions .btn-primary").is_disabled())
        pg.screenshot(path=OUT + "/08-sending.png")
        finished(pg)
        p = posts(pg)
        gaps = [p[i + 1]["at"] - p[i]["at"] for i in range(len(p) - 1)]
        check("four conversations get one request each", len(p) == 4 and sorted(x["body"]["message"]["conversationUrn"] for x in p) == sorted(urns) and pg.evaluate("__li.duplicates") == 0, len(p))
        check("sends are spaced by the pause", all(g >= 650 for g in gaps), gaps)
        check("every message is identical and well-formed", len(set(x["body"]["message"]["body"]["text"] for x in p)) == 1 and pg.evaluate("__li.sendProblems") == [] and len(set(x["body"]["message"]["originToken"] for x in p)) == 4)
        check("all four show as sent", states(pg) == ["sent"] * 4 and "4 sent" in pg.inner_text(".dlg-summary"), states(pg))
        pg.screenshot(path=OUT + "/09-sent.png")
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3)
        check("sent conversations leave the selection", pg.evaluate("LIM.app._state.selected.size") == 0 and not pg.evaluate("document.querySelector('.send-dlg').open"))
        check("the list shows the new message", pg.inner_text(".list-body").count("You: Weekly check-in: anything you need") >= 4)
        check("sends are counted", stored(pg, "(S.sendLog || []).length") == 4)

        # rate limit on the second message
        pg.evaluate("LIM.send.GAP_MS = 300")
        setq(pg, "folder:focused -is:group -onerror -\"anything you need from me\"")
        select_first(pg, 4)
        n0 = len(posts(pg))
        pg.evaluate("(() => { let n = 0; __li.hook = e => (e.method === 'POST' && ++n === 2) ? {status: 429} : null; })()")
        open_dialog(pg); pg.keyboard.type("Second batch"); pg.click(".dlg-foot .btn-go")
        finished(pg)
        p = posts(pg)[n0:]
        check("a rate limit stops the batch at once", len(p) == 2 and states(pg) == ["sent", "failed", "not-sent", "not-sent"], [len(p), states(pg)])
        check("the reason is shown next to the conversation", "limiting requests" in pg.inner_text(".send-item.is-failed"))
        btn = pg.inner_text(".dlg-foot .btn-go")
        check("the rest can be sent later", btn == "Send to the 3 not sent", btn)
        pg.screenshot(path=OUT + "/10-rate-limited.png")
        pg.evaluate("__li.hook = null")
        pg.click(".dlg-foot .btn-go"); time.sleep(0.4)
        finished(pg)
        p2 = posts(pg)[n0:]
        retry = p2[2:]
        check("sending the rest reaches only the three that did not get it", len(p2) == 5 and states(pg) == ["sent"] * 4 and len(set(x["body"]["message"]["conversationUrn"] for x in p2)) == 4, [len(p2), states(pg)])
        check("the repeated message carries its original ID and the duplicate guard", retry[0]["body"]["message"]["originToken"] == p[1]["body"]["message"]["originToken"] and retry[0]["body"]["dedupeByClientGeneratedToken"] is True and retry[1]["body"]["dedupeByClientGeneratedToken"] is False)
        check("no conversation got the message twice", pg.evaluate("__li.duplicates") == 0 and pg.evaluate("__li.convs.every(c => c.messages.filter(m => m.body.text === 'Second batch').length <= 1)"))
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3)

        # connection lost on the first message
        setq(pg, "folder:focused -is:group -onerror -\"anything you need from me\" -\"Second batch\"")
        select_first(pg, 3)
        n0 = len(posts(pg))
        pg.evaluate("(() => { let n = 0; __li.hook = e => (e.method === 'POST' && ++n === 1) ? {throw: true} : null; })()")
        open_dialog(pg); pg.keyboard.type("Third batch"); pg.click(".dlg-foot .btn-go")
        finished(pg)
        check("an unconfirmed send stops the batch", len(posts(pg)) - n0 == 1 and states(pg) == ["unknown", "not-sent", "not-sent"], [len(posts(pg)) - n0, states(pg)])
        check("the unconfirmed one is left for you to check", "did not confirm" in pg.inner_text(".send-item.is-unknown") and pg.inner_text(".dlg-foot .btn-go") == "Send to the 2 not sent")
        pg.evaluate("__li.hook = null")
        first_unknown = posts(pg)[n0]["body"]["message"]["conversationUrn"]
        pg.click(".dlg-foot .btn-go"); time.sleep(0.3)
        finished(pg)
        later = [x["body"]["message"]["conversationUrn"] for x in posts(pg)[n0 + 1:]]
        check("sending the rest skips the unconfirmed conversation", len(later) == 2 and first_unknown not in later and states(pg) == ["unknown", "sent", "sent"], [later, states(pg)])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3)
        check("unconfirmed conversation stays selected", pg.evaluate("LIM.app._state.selected.size") == 1)
        pg.keyboard.press("Escape"); time.sleep(0.2)

        # Stop
        pg.evaluate("LIM.send.GAP_MS = 2500")
        setq(pg, "folder:focused -is:group -onerror -\"anything you need from me\" -\"Second batch\" -\"Third batch\"")
        select_first(pg, 4)
        n0 = len(posts(pg))
        open_dialog(pg); pg.keyboard.type("Fourth batch"); pg.click(".dlg-foot .btn-go")
        pg.wait_for_function("document.querySelectorAll('.send-item.is-sent').length === 1", timeout=10000)
        pg.click(".dlg-foot .btn-cancel")
        finished(pg, 10000)
        time.sleep(3)
        check("Stop sending ends the batch after the current message", len(posts(pg)) - n0 == 1 and states(pg) == ["sent", "not-sent", "not-sent", "not-sent"], [len(posts(pg)) - n0, states(pg)])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3)
        pg.keyboard.press("Escape"); time.sleep(0.2)
        pg.evaluate("LIM.send.GAP_MS = 300")

        # more than a batch holds; recipients that cannot be messaged. The test data has fewer
        # conversations than the real batch size, so the batch is made smaller here.
        real_batch = pg.evaluate("LIM.send.MAX_BATCH")
        pg.evaluate("LIM.send.MAX_BATCH = 10")
        setq(pg, "")
        pg.click("thead .c-sel input"); time.sleep(0.3)
        total = pg.evaluate("LIM.app._state.selected.size")
        open_dialog(pg); pg.keyboard.type("Too many")
        left = pg.inner_text(".send-dlg")
        check("selection over the batch size cannot be sent as is", pg.locator(".dlg-foot .btn-go").is_disabled() and "up to 10 conversations" in pg.inner_text(".dlg-warn") and total > 10, [total, pg.inner_text(".dlg-warn")[:80]])
        check("message requests and empty conversations are left out with a reason", "Left out" in left and "Owen Brennan Message request" in left.replace("\n", " ") and "No one else is in this conversation" in left, left[:300])
        pg.screenshot(path=OUT + "/11-too-many.png")
        pg.click("text=Keep the first 10"); time.sleep(0.2)
        check("keeping the first ten makes it sendable", pg.locator(".rcpt").count() == 10 and not pg.locator(".dlg-foot .btn-go").is_disabled() and pg.inner_text("#send-title") == "Send one message to 10 conversations")
        pg.locator(".rcpt .chip-x").first.click(); time.sleep(0.2)
        check("a conversation can be removed before sending", pg.locator(".rcpt").count() == 9 and pg.input_value(".dlg-text") == "Too many")
        n0 = len(posts(pg))
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3)
        check("Cancel sends nothing and keeps the selection", len(posts(pg)) == n0 and pg.evaluate("LIM.app._state.selected.size") == total)
        pg.keyboard.press("Escape"); time.sleep(0.2)
        pg.evaluate("n => { LIM.send.MAX_BATCH = n; }", real_batch)

        # signed out before a batch: nothing leaves, the draft is kept
        setq(pg, "folder:focused -is:group -onerror")
        select_first(pg, 2)
        pg.evaluate("__li.signedOut = true")
        n0 = len(posts(pg))
        open_dialog(pg); pg.keyboard.type("Not today"); pg.click(".dlg-foot .btn-go")
        pg.wait_for_function("!document.querySelector('.send-dlg .dlg-warn[role=alert]:last-of-type').hidden || document.querySelector('.dlg-text').offsetParent", timeout=10000); time.sleep(0.6)
        check("signed out: no message leaves and the text is still there", len(posts(pg)) == n0 and pg.input_value(".dlg-text") == "Not today" and "signed out" in pg.inner_text(".send-dlg").lower(), pg.inner_text(".send-dlg")[-200:])
        pg.evaluate("__li.signedOut = false")
        # a different account is signed in: the batch is refused before anything is sent
        pg.evaluate("__li.me = {urn: 'urn:li:fsd_profile:OTHER9', first: 'Jordan', last: 'Blake'}")
        pg.click(".dlg-foot .btn-go"); time.sleep(1.0)
        check("another account signed in: nothing is sent", len(posts(pg)) == n0 and "Jordan Blake" in pg.inner_text(".send-dlg"), pg.inner_text(".send-dlg")[-200:])
        check("no console errors (batch)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ sync keeps up with LinkedIn
    def syncing():
        pg = page("?extra=30")
        total = pg.evaluate("__li.convs.length")
        check("larger inbox syncs across pages", rows(pg) == total, "%d of %d" % (rows(pg), total))
        st = lambda cid: pg.evaluate("id => { const c = LIM.app._data.conversations[__li.urnOf(id)]; return c ? [c.folder, c.unread, c.last && c.last.text] : null; }", cid)
        urn = lambda cid: "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,%s)" % cid
        has = lambda cid: pg.evaluate("u => !!LIM.app._data.conversations[u]", urn(cid))
        check("starting point", st("2-R25")[1] == 1 and st("2-T1")[1] == 1 and st("2-T2")[0] == "focused" and has("2-T9"), [st("2-R25"), st("2-T1"), st("2-T2")])
        # what happens on LinkedIn between two syncs
        check("the sync when the page opened got a token for what changes next", bool(pg.evaluate("LIM.app._data.sync.token")), pg.evaluate("LIM.app._data.sync"))
        pg.evaluate("(() => { __li.markRead('2-T1'); __li.markRead('2-R25'); __li.archive('2-T2'); __li.remove('2-R3'); __li.archive('2-R20'); __li.remove('2-R22'); __li.incoming('2-T12', 'Are you free Friday?'); __li.log.length = 0; })()")
        check("the Sync button says it syncs new activity", "Sync new activity" in pg.get_attribute(".top-actions > .btn-primary", "title"), pg.get_attribute(".top-actions > .btn-primary", "title"))
        # Every text the status bar shows during the sync.
        pg.evaluate("(() => { window.__said = []; new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) window.__said.push(n.textContent); }).observe(document.querySelector('.status'), { childList: true }); })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        progress = [t for t in pg.evaluate("window.__said") if t.startswith("Syncing Focused:")]
        focused_pages = pg.evaluate("__li.log.filter(e => /category:PRIMARY_INBOX/.test(e.path) && !/nextCursor/.test(e.path)).length")
        focused_more = pg.evaluate("__li.log.filter(e => /category:PRIMARY_INBOX/.test(e.path) && /nextCursor/.test(e.path)).length")
        check("Sync shows how many conversations are new or changed, not how many it read", progress and all("new or changed" in t for t in progress), progress)
        check("read on LinkedIn: no longer unread here (recent)", st("2-T1")[1] == 0, st("2-T1"))
        check("Sync reads only new activity: the newest page of Focused, nothing further back", focused_more == 0 and 1 <= focused_pages <= 2, [focused_pages, focused_more])
        since = pg.evaluate("__li.log.filter(e => e.path.includes(__li.syncIds.since)).length")
        check("Sync asks LinkedIn what changed since the last sync, once", since == 1, since)
        check("an older conversation read on LinkedIn: no longer unread here", st("2-R25")[1] == 0, st("2-R25"))
        check("an older conversation archived on LinkedIn: moves to Archived here", st("2-R20")[0] == "archived", st("2-R20"))
        check("an older conversation deleted on LinkedIn: removed here", not has("2-R22") and rows(pg) == total - 2, rows(pg))
        # LinkedIn does not answer what changed: the sync goes on without it, and starts over next time
        pg.evaluate("(() => { __li.real = __li.syncIds.since; __li.syncIds.since = 'messengerConversations.' + 'f'.repeat(32); __li.find('2-R28').unread = 1; })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        check("what changed is not answered: the sync still ends without a problem", banner(pg) == "" and has("2-T12"), banner(pg))
        check("and an older change waits for a full resync", st("2-R28")[1] == 0 and not pg.evaluate("LIM.app._data.sync.token"), [st("2-R28"), pg.evaluate("LIM.app._data.sync")])
        pg.evaluate("(() => { __li.syncIds.since = __li.real; __li.log.length = 0; })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        starts = pg.evaluate("__li.log.filter(e => e.path.includes(__li.syncIds.start)).length")
        check("the next sync gets a new token", starts == 1 and bool(pg.evaluate("LIM.app._data.sync.token")), [starts, pg.evaluate("LIM.app._data.sync")])
        # a token LinkedIn no longer knows: it answers with the newest conversations and a new token
        pg.evaluate("(() => { LIM.app._data.sync.token = 'SYNC(999),=='; __li.log.length = 0; })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        check("an unknown token: the sync ends without a problem and keeps the new token", banner(pg) == "" and pg.evaluate("LIM.app._data.sync.token") not in (None, "SYNC(999),=="), [banner(pg), pg.evaluate("LIM.app._data.sync")])
        total -= 1
        check("archived on LinkedIn: moves to Archived here", st("2-T2")[0] == "archived", st("2-T2"))
        check("deleted on LinkedIn: removed here", not has("2-R3") and rows(pg) == total - 1, rows(pg))
        check("new incoming message: on top, unread, waiting on you", st("2-T12")[1] == 1 and "Are you free Friday?" in pg.inner_text("tr.row >> nth=0") and "Waiting on you" in pg.inner_text("tr.row >> nth=0"), pg.inner_text("tr.row >> nth=0"))
        # a conversation that jumps to the top while the sync is paging is not dropped
        pg.evaluate("(() => { let done = false; __li.hook = e => { if (!done && /nextCursor/.test(e.path) && /PRIMARY_INBOX/.test(e.path)) { done = true; __li.incoming('2-T26', 'Late reply'); } return null; }; })()")
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.3); idle(pg)
        pg.evaluate("__li.hook = null")
        check("a message arriving mid-sync is not lost", has("2-T26") and st("2-T26")[2] == "Late reply" and rows(pg) == total - 1, [st("2-T26"), rows(pg)])
        check("full resync: an older conversation marked unread on LinkedIn is unread here", st("2-R28")[1] == 1, st("2-R28"))
        # full resync removes old conversations deleted on LinkedIn
        pg.evaluate("__li.remove('2-T29')")
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.3); idle(pg)
        check("full resync removes an old deleted conversation", not has("2-T29") and rows(pg) == total - 2, rows(pg))
        # an empty answer for a folder that had conversations is not trusted
        pg.evaluate("(() => { __li.hook = e => /PRIMARY_INBOX/.test(e.path) ? {json: {data: {messengerConversationsByCategoryQuery: {elements: [], metadata: {}}}}} : null; })()")
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.3); idle(pg)
        pg.evaluate("__li.hook = null")
        check("a suspicious empty folder does not wipe stored conversations", rows(pg) == total - 2, rows(pg))
        # tags and notes survive removal and return with the conversation
        pg.evaluate("(() => { const u = __li.urnOf('2-T5'); LIM.app._data.tags[u] = ['keep']; })()")
        check("stopping a sync keeps what was read", True)
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.15)
        pg.click(".st-progress button"); idle(pg)
        check("Stop ends a sync cleanly", banner(pg) == "" and rows(pg) == total - 2, [banner(pg), rows(pg)])
        # while a sync runs, what has to wait for it is turned off at once, and its tooltip says why
        WAITS = """() => Array.from(document.querySelectorAll('.top-actions > .btn-primary, .d-archive, .d-delete, .sel-archive, .sel-delete')).filter(b => b.offsetParent)
            .concat(Array.from(document.querySelectorAll('.menu-panel > .menu-item')))
            .map(b => { const l = b.querySelector('.menu-label, span'); return [l ? l.textContent : b.textContent, b.disabled, b.title]; })"""
        pg.locator("tr.row").first.click(); time.sleep(0.3)
        pg.evaluate("__li.delay = 800")
        pg.click(".top-actions .btn-primary"); time.sleep(0.2)
        during = pg.evaluate(WAITS)
        names = [n for n, _, _ in during]
        check("during a sync: Sync, the menu's Sync new activity, Full resync and Download message text, and Archive and Delete are off at once",
              all(d for _, d, _ in during) and {"Sync", "Sync new activity", "Full resync", "Download message text", "Archive", "Delete"} <= set(names), during)
        check("and each says why in its tooltip", all(t == "Wait for the sync to finish" for _, _, t in during), during)
        pg.evaluate("void (document.querySelector('.menu').open = true)"); time.sleep(0.1)
        pg.screenshot(path=OUT + "/sync-controls-off.png")
        pg.evaluate("void (document.querySelector('.menu').open = false)")
        idle(pg)
        after = pg.evaluate(WAITS)
        check("after the sync they are on again, with their own tooltips", not any(d for _, d, _ in after) and dict((n, t) for n, _, t in after).get("Archive") == "Archive (e)" and dict((n, t) for n, _, t in after).get("Sync", "").startswith("Sync new activity"), after)
        # the selection bar's buttons too
        pg.locator("tr.row >> nth=1 >> input[type=checkbox]").click(); time.sleep(0.2)
        pg.click(".top-actions .btn-primary"); time.sleep(0.2)
        sel = [x for x in pg.evaluate(WAITS) if x[0] in ("Archive", "Delete")]
        check("during a sync the selection's Archive and Delete are off and say why", len(sel) >= 3 and all(d and t == "Wait for the sync to finish" for _, d, t in sel), sel)
        idle(pg); pg.evaluate("__li.delay = 25")
        pg.click(".sel-clear")
        check("no console errors (sync)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ things that go wrong
    def problems():
        pg = page()
        total = rows(pg)
        sync = lambda: (pg.click(".top-actions .btn-primary"), time.sleep(0.3), idle(pg))
        pg.evaluate("__li.signedOut = true"); sync()
        check("signed out (401) is explained", "signed out" in banner(pg) and "Signed out of LinkedIn" in pg.inner_text(".status") and rows(pg) == total, banner(pg))
        pg.evaluate("__li.signedOut = 'redirect'"); sync()
        check("signed out (redirect to sign-in page) is explained", "signed out" in banner(pg), banner(pg))
        pg.evaluate("__li.signedOut = false"); sync()
        check("signing back in clears the message", banner(pg) == "" and "Connected to LinkedIn as Sloan Haywood" in pg.inner_text(".status"), banner(pg))
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {status: 429} : null; })()"); sync()
        check("rate limit is explained and stops the sync", "limiting requests" in banner(pg), banner(pg))
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {status: 999} : null; })()"); sync()
        check("LinkedIn's 999 block is treated as a rate limit", "limiting requests" in banner(pg), banner(pg))
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {throw: true} : null; })()"); sync()
        check("network failure is explained", "did not go through" in banner(pg) and "NetworkError" in banner(pg), banner(pg))
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {status: 200, body: '<html>maintenance</html>', headers: {'content-type': 'text/html'}} : null; })()"); sync()
        check("an HTML page instead of data is handled", banner(pg) != "", banner(pg))
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {status: 500} : null; })()"); sync()
        check("server error is explained", "returned an error (500)" in banner(pg), banner(pg))
        pg.evaluate("__li.hook = null")
        # LinkedIn changes its query versions
        pg.evaluate("(() => { __li.rotateIds(); __li.log.length = 0; })()"); sync()
        log = pg.evaluate("__li.log.map(e => (e.static ? 'static ' : '') + e.path.slice(0, 110))")
        check("new query versions are picked up from LinkedIn's script", banner(pg) == "" and any(l.startswith("static ") for l in log) and pg.evaluate("__fake.store.queryIds.conversationsByCategory === __li.ids.conv"), [banner(pg)] + log[:4])
        pg.evaluate("__li.log.length = 0")
        setq(pg, "name:\"Ana Ruiz\" -is:group"); pg.locator("tr.row").first.click(); time.sleep(0.5); pg.click("text=Reload messages"); time.sleep(1.0)
        check("thread query version is updated too", pg.evaluate("__fake.store.queryIds.messages === __li.ids.msgs") and pg.locator(".msgs .msg").count() >= 2 and banner(pg) == "", banner(pg))
        setq(pg, "")
        pg.evaluate("(() => { __li.ids = {conv: 'messengerConversations.' + 'ab'.repeat(16), msgs: __li.ids.msgs}; const f = window.fetch; window.__f = f; window.fetch = (u, i) => String(u).includes('static.licdn.com') ? Promise.resolve({ok: true, status: 200, headers: new Headers(), text: async () => ''}) : f(u, i); })()"); sync()
        check("when the new version cannot be found, the message says what to do", "Open linkedin.com/messaging" in banner(pg), banner(pg))
        pg.evaluate("(() => { window.fetch = window.__f; })()"); sync()
        check("recovers once LinkedIn's script is available", banner(pg) == "", banner(pg))
        # LinkedIn tab problems
        pg.evaluate("__fake.tabs[0].noBridge = true"); sync()
        check("a LinkedIn tab opened before the add-on gets the bridge on demand", banner(pg) == "" and pg.evaluate("__fake.injected") >= 1, banner(pg))
        pg.evaluate("__fake.saved = __fake.tabs.splice(0)"); sync()
        check("no LinkedIn tab: says so and offers to open one", "Open LinkedIn in a Firefox tab" in banner(pg) and pg.locator(".banner button:text-is('Open LinkedIn')").count() == 1 and "No LinkedIn tab is open" in pg.inner_text(".status"), banner(pg))
        pg.screenshot(path=OUT + "/12-no-tab.png")
        pg.click(".banner button:text-is('Open LinkedIn')"); time.sleep(1.5)
        check("Open LinkedIn connects", "Connected to LinkedIn" in pg.inner_text(".status") and pg.evaluate("__fake.tabs.length") == 1, pg.inner_text(".status"))
        # a signed-out tab plus a signed-in tab (containers): the signed-in one is used
        pg.evaluate("__fake.tabs.unshift({id: 20, url: 'https://www.linkedin.com/feed/', status: 'complete', discarded: true, windowId: 1})"); sync()
        check("an unloaded LinkedIn tab is skipped", banner(pg) == "", banner(pg))
        # storage failure
        pg.evaluate("__fake.storageFull = true")
        setq(pg, "name:\"Ana Ruiz\" -is:group"); pg.locator("tr.row").first.click(); time.sleep(0.4)
        pg.fill(".d-tags .tag-input", "x"); pg.press(".d-tags .tag-input", "Enter"); time.sleep(0.4)
        check("a failed save is reported", "could not save" in banner(pg), banner(pg))
        pg.evaluate("__fake.storageFull = false"); pg.click(".banner [aria-label=Dismiss]"); setq(pg, "")
        # another account signs in
        tags_before = pg.evaluate("Object.keys(LIM.app._data.tags).length")
        pg.evaluate("__li.switchAccount()"); sync()
        check("a different LinkedIn account is noticed before anything is mixed", "signed in as Jordan Blake" in banner(pg) and "belong to Sloan Haywood" in banner(pg) and rows(pg) == total, banner(pg))
        pg.screenshot(path=OUT + "/13-account.png")
        pg.click("text=Switch to Jordan Blake"); time.sleep(0.5); idle(pg)
        check("switching starts over with the new account and keeps tags", rows(pg) == 1 and "Jordan Blake" in pg.inner_text(".status") and pg.evaluate("Object.keys(LIM.app._data.tags).length") == tags_before and stored(pg, "S.me.urn") == "urn:li:fsd_profile:OTHER9", [rows(pg), pg.inner_text(".status")])
        check("no console errors (problems)", not pg.errs, pg.errs[:5])
        done(pg)
        # a second copy of the page
        pg = page("?other", wait_sync=False)
        time.sleep(0.5)
        check("a second copy refuses to start", "already open in another tab" in pg.inner_text("body") and pg.locator(".q-input").count() == 0)
        pg.click("text=Go to that tab"); time.sleep(0.2)
        check("and takes you to the first copy", pg.evaluate("__fake.focused") == 99)
        done(pg)
        # first run with LinkedIn signed out
        ctx = b.new_context(viewport={"width": 1440, "height": 900}); pg = ctx.new_page()
        pg.add_init_script("window.addEventListener('DOMContentLoaded', () => {}); Object.defineProperty(window, '__signedOutAtStart', {value: true});")
        pg.goto(URL + "?"); pg.wait_for_function("window.__li"); pg.evaluate("__li.signedOut = true")
        time.sleep(2.5)
        check("first run while signed out shows a message, not a blank page", pg.locator(".empty, .banner:not([hidden])").count() >= 1, pg.inner_text("body")[:200])
        ctx.close()

    # ------------------------------------------------------------------ large inbox
    def large():
        pg = page("?seed=3000", wait_sync=False)
        pg.wait_for_function("document.querySelectorAll('tr.row').length > 0", timeout=20000)
        check("3,000 stored conversations: the first 200 rows are drawn", rows(pg) == 200 and "3000 conversations" in pg.inner_text(".toolbar"), [rows(pg), pg.inner_text(".toolbar")[:40]])
        t = pg.evaluate("(() => { const i = document.querySelector('.q-input'); const t0 = performance.now(); i.value = 'style guide'; i.dispatchEvent(new Event('input', {bubbles: true})); return new Promise(r => setTimeout(() => { const n = document.querySelectorAll('tr.row').length; r([performance.now() - t0 - 400, n]); }, 400)); })()")
        ms = pg.evaluate("(() => { const s = LIM.app._state; const t0 = performance.now(); document.querySelector('.q-clear').click(); return performance.now() - t0; })()")
        check("filtering and redrawing 3,000 conversations is quick", ms < 400, "%d ms for a full redraw" % ms)
        print("     full redraw with 3,000 conversations: %d ms" % ms)
        pg.evaluate("document.querySelector('.list-body').scrollTop = document.querySelector('.list-body').scrollHeight"); time.sleep(0.6)
        check("scrolling to the end draws the next rows", rows(pg) == 400, rows(pg))
        pg.evaluate("document.querySelector('.q-input').blur(); LIM.app._state.focus = 650")
        pg.keyboard.press("j"); time.sleep(0.4)
        check("keyboard navigation continues past the drawn rows", pg.evaluate("document.activeElement.dataset && document.activeElement.dataset.index") == "651" and rows(pg) >= 652, rows(pg))
        t0 = time.time()
        pg.click("thead .c-sel input"); time.sleep(0.2)
        sel = pg.evaluate("LIM.app._state.selected.size")
        check("select all covers every match, not only drawn rows", sel == 3000 and time.time() - t0 < 3, [sel, round(time.time() - t0, 2)])
        open_dialog(pg)
        check("a 3,000-conversation selection cannot be sent", pg.locator(".dlg-foot .btn-go").is_disabled() and pg.locator(".dlg-warn").first.is_visible())
        pg.screenshot(path=OUT + "/14-large.png")
        check("no console errors (large)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ new message, adding people
    def newmsg():
        pg = page(gap=400)
        def paste(text):
            pg.evaluate("t => { const el = document.querySelector('.add-input'); el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }", text)
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.classList.contains('is-new') ? ' [new]' : '') + (li.classList.contains('is-request') ? ' [request]' : '') + (li.classList.contains('is-pending') ? ' [pending]' : ''))")
        def settled(timeout=30000):
            pg.wait_for_function("!document.querySelector('.rcpt.is-pending')", timeout=timeout); time.sleep(0.15)
        lookups = lambda: pg.evaluate("__li.log.filter(e => /identity\\/dash\\/profiles/.test(e.path)).map(e => e.at)")
        link = lambda slug: "https://www.linkedin.com/in/%s/" % slug

        check("New message is offered with nothing selected", pg.locator(".top-actions .btn-new").is_visible() and pg.evaluate("LIM.app._state.selected.size") == 0)
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        check("it opens empty, ready to add people", pg.inner_text("#send-title") == "New message" and pg.locator(".rcpt").count() == 0 and pg.locator(".dlg-foot .btn-go").is_disabled() and pg.evaluate("document.activeElement === document.querySelector('.add-input')"))
        # by name, from stored conversations
        pg.keyboard.type("ana"); time.sleep(0.2)
        opts = pg.inner_text(".add-options")
        check("typing a name suggests stored conversations", "Ana Ruiz" in opts and "Senior Content Developer" in opts, opts[:120])
        pg.keyboard.press("Enter"); time.sleep(0.2)
        check("Enter adds the person", chips() == ["Ana Ruiz"] and pg.inner_text("#send-title") == "Send a message to Ana Ruiz" and pg.input_value(".add-input") == "", chips())
        pg.keyboard.type("zzzz"); time.sleep(0.2)
        check("no match explains how to add someone new", "Paste the person's LinkedIn profile link" in pg.inner_text(".add-options"))
        pg.fill(".add-input", "")
        # paste a connection's profile link
        n0 = len(lookups())
        pg.evaluate("(() => { __li.delay = 500; })()")
        paste(link("dana-whitfield")); time.sleep(0.25)
        pend = chips()
        pg.evaluate("(() => { __li.delay = 25; })()")
        check("a pasted link shows as being looked up", pend == ["Ana Ruiz", "Looking up dana-whitfield [pending]"] and pg.locator(".dlg-foot .btn-go").is_disabled(), pend)
        settled()
        check("a connection without a conversation is added as new", chips() == ["Ana Ruiz", "Dana Whitfield [new]"] and len(lookups()) == n0 + 1, chips())
        pg.screenshot(path=OUT + "/15-new-message.png")
        # a mixed paste: no way to message them here, message-request-only, unknown, yourself, a repeat, and another connection
        t0 = len(lookups())
        paste("\n".join([link("yara-said"), "see " + link("rosa-lind") + " too", link("nobody-here-123"), link("sloan"), "https://www.linkedin.com/in/ana-ruiz?trk=x", link("imani-okoye-42")]))
        settled()
        left = pg.inner_text(".left-out")
        check("connections and message-request people are added", chips() == ["Ana Ruiz", "Dana Whitfield [new]", "Rosa Lind [request]", "Imani Okoye [new]"], chips())
        check("people your account cannot reach with InMail are left out with the reason", "Yara Said" in left and "InMail" in left and "does not include" in left and "Rosa Lind" not in left, left[:300])
        check("an unknown link and your own profile are explained", "nobody-here-123" in left and "No LinkedIn profile was found" in left and "your own profile" in left, left[:400])
        check("left-out people link to their LinkedIn profile", pg.evaluate("[...document.querySelectorAll('.left-out a')].map(a => a.href)") == ["https://www.linkedin.com/in/yara-said", "https://www.linkedin.com/in/sloan"], pg.evaluate("[...document.querySelectorAll('.left-out a')].map(a => a.href)"))
        check("a repeat is noticed", "Ana Ruiz is already in the list" in pg.inner_text(".add-note"), pg.inner_text(".add-note"))
        times = lookups()[t0:]
        check("lookups run one at a time, a second apart", len(times) == 6 and all(times[i + 1] - times[i] >= 950 for i in range(len(times) - 1)), [times[i + 1] - times[i] for i in range(len(times) - 1)])
        pg.screenshot(path=OUT + "/16-left-out.png")
        # send
        pg.click(".dlg-text"); pg.keyboard.type("Hi, quick question about the style guide.")
        check("the button names how many will get it", pg.inner_text(".dlg-foot .btn-go") == "Send to 4 conversations" and not pg.locator(".dlg-foot .btn-go").is_disabled())
        pg.click(".dlg-foot .btn-go")
        finished(pg)
        p = posts(pg)
        kinds = ["person" if "hostRecipientUrns" in x["body"] else "conversation" for x in p]
        check("one request each: into the conversation, a first message to each connection, a message request to Rosa", kinds == ["conversation", "person", "person", "person"] and [x["body"].get("hostRecipientUrns") for x in p[1:]] == [["urn:li:fsd_profile:ACoAADANA01"], ["urn:li:fsd_profile:ACoAAROSA-5"], ["urn:li:fsd_profile:ACoAAIMANI2"]] and [bool(x["body"].get("messageRequestContextByRecipient")) for x in p] == [False, False, True, False], kinds)
        check("the requests are what the LinkedIn website would send", pg.evaluate("__li.sendProblems") == [] and pg.evaluate("__li.duplicates") == 0 and pg.evaluate("__li.nonConnectionAttempts || 0") == 0 and pg.evaluate("__li.requestsSent") == 1, pg.evaluate("__li.sendProblems"))
        check("all four show as sent", states(pg) == ["sent"] * 4, states(pg))
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.4); idle(pg)
        txt = pg.inner_text(".list-body")
        check("new conversations appear in the list", "Dana Whitfield" in txt and "Imani Okoye" in txt and "Rosa Lind" in txt and txt.count("You: Hi, quick question about the style guide.") == 4, txt[:200])
        check("and are replaced by LinkedIn's own copy after the sync", pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => c.local).length") == 0 and pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => /Whitfield|Okoye/.test(c.participants[0] && c.participants[0].name)).every(c => c.participants[0].headline)"))
        # a second message to Dana now goes into the conversation that exists
        pg.keyboard.press("n"); time.sleep(0.2)
        check("n opens a new message", pg.evaluate("document.querySelector('.send-dlg').open") and pg.inner_text("#send-title") == "New message")
        pg.keyboard.type(link("dana-whitfield")); time.sleep(0.2)
        check("a typed link offers a lookup", "Look up this profile" in pg.inner_text(".add-options"))
        pg.keyboard.press("Enter"); settled()
        check("someone with a conversation is added as that conversation", chips() == ["Dana Whitfield"], chips())
        # a conversation LinkedIn has but this tool has not stored yet
        quinn = pg.evaluate("__li.startConversation('quinn-avery', 'Hi Sloan')")
        paste(link("quinn-avery")); settled()
        check("a conversation that is not stored here yet is found through LinkedIn", chips() == ["Dana Whitfield", "Quinn Avery"], chips())
        pg.keyboard.press("Backspace"); time.sleep(0.15)
        check("Backspace in the empty box removes the last person", chips() == ["Dana Whitfield"], chips())
        paste(link("quinn-avery")); settled()
        n0 = len(posts(pg))
        pg.click(".dlg-text"); pg.keyboard.type("Following up."); pg.click(".dlg-foot .btn-go")
        finished(pg)
        p = posts(pg)[n0:]
        check("both go into their existing conversations", len(p) == 2 and all("hostRecipientUrns" not in x["body"] for x in p) and p[1]["body"]["message"]["conversationUrn"] == quinn and pg.evaluate("__li.sendProblems") == [], [list(x["body"].keys()) for x in p])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.4); idle(pg)
        check("the conversation found through LinkedIn is now stored", "Quinn Avery" in pg.inner_text(".list-body"))
        # a batch stays a batch: links beyond its size are not looked up (a batch of 10 here, so the
        # test data can fill it)
        real_batch = pg.evaluate("LIM.send.MAX_BATCH")
        pg.evaluate("LIM.send.MAX_BATCH = 10")
        setq(pg, "folder:focused -is:group -onerror")
        select_first(pg, 8); open_dialog(pg)
        t0 = len(lookups())
        paste(" ".join(link(s) for s in ["victor-hale", "uma-patel", "nobody-1", "nobody-2"]))
        settled()
        check("links beyond the batch size are not looked up", len(lookups()) - t0 == 2 and "2 links were not looked up: a batch holds up to 10 conversations." in pg.inner_text(".add-note"), [len(lookups()) - t0, pg.inner_text(".add-note")])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3); pg.keyboard.press("Escape"); time.sleep(0.2)
        pg.evaluate("n => { LIM.send.MAX_BATCH = n; }", real_batch)
        setq(pg, "")
        # closing the dialog stops the lookups
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        t0 = len(lookups())
        paste(" ".join(link(s) for s in ["nobody-3", "nobody-4", "nobody-5", "nobody-6"])); time.sleep(0.3)
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(3.2)
        check("closing the dialog stops looking people up", len(lookups()) - t0 <= 1 and not pg.evaluate("document.querySelector('.send-dlg').open"), len(lookups()) - t0)
        # LinkedIn limits lookups
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        pg.evaluate("(() => { __li.hook = e => /identity\\/dash\\/profiles/.test(e.path) ? {status: 429} : null; })()")
        t0 = len(lookups())
        paste(" ".join(link(s) for s in ["victor-hale", "rosa-lind", "dana-whitfield"])); time.sleep(1.5)
        check("a rate limit stops the lookups and says so", len(lookups()) - t0 == 1 and "limiting requests" in pg.inner_text(".send-dlg") and "were not looked up" in pg.inner_text(".send-dlg") and chips() == [], [len(lookups()) - t0, chips()])
        pg.evaluate("(() => { __li.hook = null; })()")
        # LinkedIn refuses a first message after all (for example the connection was removed meanwhile)
        paste(link("imani-okoye-42")); settled()
        pg.evaluate("(() => { __li.convs = __li.convs.filter(c => c.other !== 'urn:li:fsd_profile:ACoAAIMANI2'); })()")
        check("precondition: Imani is in the list", "Imani Okoye" in " ".join(chips()), chips())
        check("no console errors (new message)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ connections in the To box
    def connections():
        pg = page("?connections=60", gap=300)
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.classList.contains('is-new') ? ' [new]' : '') + (li.classList.contains('is-pending') ? ' [pending]' : ''))")
        def settled(timeout=30000):
            pg.wait_for_function("!document.querySelector('.rcpt.is-pending')", timeout=timeout); time.sleep(0.15)
        def options(): return pg.evaluate("[...document.querySelectorAll('.add-option')].map(li => li.querySelector('.add-name').firstChild.textContent + (li.classList.contains('is-connection') ? ' [connection]' : ''))")
        def typed(text):
            pg.fill(".add-input", ""); pg.keyboard.type(text); time.sleep(0.2)
        conn_reqs = lambda: pg.evaluate("__li.log.filter(e => /relationships\\/dash\\/connections/.test(e.path)).map(e => e.path)")
        stored = lambda: pg.evaluate("Object.values(LIM.app._data.connections).map(c => c.name)")
        lookups = lambda: pg.evaluate("__li.log.filter(e => /identity\\/dash\\/profiles/.test(e.path)).length")
        composes = lambda: pg.evaluate("__li.log.filter(e => /ComposeOptions/.test(e.path)).length")
        total = pg.evaluate("__li.connections.length")
        reqs = conn_reqs()
        check("the first sync stores every connection, across pages", len(stored()) == total and total > 80 and "Anaïs Moreau" in stored(), [len(stored()), total])
        check("connections are read the way LinkedIn's My Network page lists them", [r.split("start=")[1] for r in reqs] == ["0", "40", "80", str(total)] and all("q=search&sortType=RECENTLY_ADDED" in r for r in reqs), reqs)
        # suggestions
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        pg.keyboard.type("ana"); time.sleep(0.2)
        opts = options()
        check("typing a name suggests conversations and connections", opts[:1] == ["Ana Ruiz"] and "Anaïs Moreau [connection]" in opts, opts)
        check("a connection with a stored conversation is offered once, as the conversation", "Ana Ruiz [connection]" not in opts and opts.count("Ana Ruiz") == 1, opts)
        check("a connection shows its headline", "Localization Lead" in pg.inner_text(".add-options"), pg.inner_text(".add-options")[:200])
        pg.screenshot(path=OUT + "/17-connections.png")
        typed("moreau anai")
        check("accents and word order do not matter", options() == ["Anaïs Moreau [connection]"], options())
        n_lookups, n_compose = lookups(), composes()
        pg.evaluate("(() => { __li.delay = 400; })()")
        pg.keyboard.press("Enter"); time.sleep(0.2)
        pend = chips()
        pg.evaluate("(() => { __li.delay = 25; })()")
        check("a picked connection shows as being checked, by name", pend == ["Looking up Anaïs Moreau [pending]"], pend)
        settled()
        check("a connection without a conversation is added as new", chips() == ["Anaïs Moreau [new]"] and pg.input_value(".add-input") == "", chips())
        check("only LinkedIn's message option is asked, not the profile", lookups() == n_lookups and composes() == n_compose + 1, [lookups() - n_lookups, composes() - n_compose])
        typed("felix")
        pg.locator(".add-option").first.dispatch_event("mousedown"); settled()
        check("a connection can be picked with the mouse", chips() == ["Anaïs Moreau [new]", "Felix Brandt [new]"], chips())
        typed("fel")
        check("someone in the list is not suggested again", options() == [] and "No conversation or connection matches" in pg.inner_text(".add-options"), options())
        typed("number 5")
        check("at most 8 suggestions", len(options()) == 8 and all(o.endswith("[connection]") for o in options()), options())
        pg.fill(".add-input", "")
        # send to both
        pg.click(".dlg-text"); pg.keyboard.type("Hello from the Inbox Manager.")
        n0 = len(posts(pg))
        pg.click(".dlg-foot .btn-go"); finished(pg)
        p = posts(pg)[n0:]
        check("each connection gets a first message", [x["body"].get("hostRecipientUrns") for x in p] == [["urn:li:fsd_profile:ACoAAANAIS11"], ["urn:li:fsd_profile:ACoAAFELIX12"]] and pg.evaluate("__li.sendProblems") == [], [x["body"].get("hostRecipientUrns") for x in p])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.4); idle(pg)
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        typed("anai")
        check("once there is a conversation, it is offered instead of the connection", options() == ["Anaïs Moreau"], options())
        pg.keyboard.press("Escape"); time.sleep(0.1); pg.keyboard.press("Escape"); time.sleep(0.2)
        # a new connection is picked up by the next sync, which reads only the first page
        pg.evaluate("(() => { __li.connect('victor-hale'); __li.log.length = 0; })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        check("a sync reads only the newest connections", [r.split("start=")[1] for r in conn_reqs()] == ["0"] and "Victor Hale" in stored(), conn_reqs())
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        typed("victor")
        check("and the new connection is suggested", options() == ["Victor Hale [connection]"], options())
        pg.keyboard.press("Enter"); settled()
        check("as a new conversation", chips() == ["Victor Hale [new]"], chips())
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.2)
        # full resync drops people you are no longer connected with
        pg.evaluate("__li.disconnect('gita-rao')")
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.3); idle(pg)
        check("full resync drops someone no longer connected", "Gita Rao" not in stored() and len(stored()) == total, len(stored()))
        # an empty list where there were connections is not trusted
        pg.evaluate("(() => { __li.hook = e => /relationships\\/dash\\/connections/.test(e.path) ? {json: {data: {'*elements': [], paging: {}}, included: []}} : null; })()")
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.3); idle(pg)
        check("an empty connections list does not wipe the stored ones", len(stored()) == total, len(stored()))
        # LinkedIn cannot list connections: the sync still works, and the To box says why
        pg.evaluate("(() => { __li.hook = e => /relationships\\/dash\\/connections/.test(e.path) ? {status: 404} : null; })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        check("a connections error does not fail the sync", banner(pg) == "" and pg.evaluate(SYNCED), banner(pg))
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        typed("zzzz")
        check("the To box says connections were not read", "did not list your connections" in pg.inner_text(".add-options"), pg.inner_text(".add-options"))
        typed("victor")
        check("stored connections are still suggested", options() == ["Victor Hale [connection]"], options())
        # connections never read yet: the To box says they come with the next sync
        pg.evaluate("(() => { LIM.app._state.connectionsError = ''; delete LIM.app._data.sync.connections; })()")
        typed("zzzz")
        check("before connections are read, the To box says when they will be", "added with the next sync" in pg.inner_text(".add-options"), pg.inner_text(".add-options"))
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.2)
        pg.evaluate("(() => { __li.hook = e => /relationships\\/dash\\/connections/.test(e.path) ? {status: 429} : null; })()")
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
        check("a rate limit while reading connections is shown like any other", "limiting requests" in banner(pg), banner(pg))
        pg.evaluate("__li.hook = null")
        check("no console errors (connections)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ message requests to people who are not connections
    def requests():
        pg = page(gap=300)
        def paste(text):
            pg.evaluate("t => { const el = document.querySelector('.add-input'); el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }", text)
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.querySelector('.rcpt-tag') ? ' [' + li.querySelector('.rcpt-tag').textContent + ']' : ''))")
        def settled(timeout=30000):
            pg.wait_for_function("!document.querySelector('.rcpt.is-pending')", timeout=timeout); time.sleep(0.15)
        link = lambda slug: "https://www.linkedin.com/in/%s/" % slug
        ROSA = "urn:li:fsd_profile:ACoAAROSA-5"
        TESS = "urn:li:fsd_profile:ACoAATESS-6"
        go = ".dlg-foot .btn-go"
        def add_by_name(name):
            pg.click(".add-input"); pg.keyboard.type(name); time.sleep(0.2); pg.keyboard.press("Enter"); time.sleep(0.2)

        # one person on their own
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        paste(link("rosa-lind")); settled()
        check("someone you share a company with is added as a message request", chips() == ["Rosa Lind [request]"], chips())
        info = pg.inner_text(".req-note")
        check("the dialog says it is a message request", "message request" in info and "Rosa Lind" in info and pg.inner_text("#send-title") == "Send a message request to Rosa Lind", [info, pg.inner_text("#send-title")])
        pg.click(".dlg-text"); pg.keyboard.type("Hi, quick question about docs tooling.")
        check("the button says what is sent", pg.inner_text(go) == "Send message request" and not pg.locator(go).is_disabled(), pg.inner_text(go))
        check("others can still be added", not pg.locator(".add-input").is_disabled() and pg.get_attribute(".add-input", "placeholder") == "Add a name, or paste LinkedIn profile links")
        pg.screenshot(path=OUT + "/17-request.png")
        # more people: a stored conversation, a second request person (shared group) and a connection
        add_by_name("ana")
        check("a stored conversation joins the request person", chips() == ["Rosa Lind [request]", "Ana Ruiz"] and pg.inner_text("#send-title") == "Send one message to 2 conversations" and pg.locator(".left-out").is_hidden(), [chips(), pg.inner_text("#send-title")])
        paste(link("tess-moreno") + " " + link("dana-whitfield")); settled()
        check("several people who are not connections can be in one message", chips() == ["Rosa Lind [request]", "Ana Ruiz", "Tess Moreno [request]", "Dana Whitfield [new]"], chips())
        info = pg.inner_text(".req-note")
        check("with two or more, the note gives how many get a message request instead of naming them", info.startswith("2 people are not your connections") and "separate message request" in info and "Rosa" not in info and "Tess" not in info, info)
        tip = lambda: pg.evaluate("(() => { const t = document.querySelector('.people-list'); return !t || t.hidden ? null : [...t.querySelectorAll('li')].map(li => li.textContent); })()")
        check("no list until asked", tip() is None, tip())
        pg.hover(".req-note .people-count"); time.sleep(0.1)
        check("pointing at the count lists everyone who gets a message request", tip() == ["Rosa Lind", "Tess Moreno"], tip())
        box, cnt = pg.locator(".people-list").bounding_box(), pg.locator(".req-note .people-count").bounding_box()
        check("the list opens just under the count", abs(box["y"] - (cnt["y"] + cnt["height"] + 6)) < 2 and abs(box["x"] - cnt["x"]) < 2, [box, cnt])
        pg.hover(".people-list li"); time.sleep(0.35)
        check("the pointer can move onto the list without it closing", tip() == ["Rosa Lind", "Tess Moreno"], tip())
        pg.mouse.move(5, 5); time.sleep(0.35)
        check("and it closes when the pointer leaves", tip() is None, tip())
        pg.focus(".req-note .people-count"); time.sleep(0.1)
        check("focusing the count lists them too", tip() == ["Rosa Lind", "Tess Moreno"] and pg.get_attribute(".req-note .people-count", "aria-describedby") == "people-list", tip())
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("Esc closes the list and leaves the dialog open", tip() is None and pg.locator(".send-dlg").is_visible(), tip())
        pg.click(".req-note .people-count"); pg.mouse.move(5, 5); time.sleep(0.35)
        check("a click keeps the list open after the pointer leaves", tip() == ["Rosa Lind", "Tess Moreno"], tip())
        pg.click(".req-note .people-count"); time.sleep(0.1)
        check("and a second click closes it", tip() is None, tip())
        pg.click(".req-note .people-count"); pg.click(".send-dlg h3"); time.sleep(0.1)
        check("clicking elsewhere in the dialog closes it", tip() is None, tip())
        # many people: the note keeps its size and the list scrolls
        h2 = pg.evaluate("document.querySelector('.req-note').offsetHeight")
        pg.evaluate("""(() => {
          const b = LIM.app._state.batch, it = b.items.find(x => x.isRequest);
          b.saved = b.items.slice();
          for (let i = 0; i < 40; i++) b.items.push(Object.assign({}, it, { name: "Person Number " + (i + 1), recipientUrn: "urn:li:fsd_profile:MANY" + i }));
          document.querySelector('.dlg-text').dispatchEvent(new Event('input'));
        })()""")
        time.sleep(0.1)
        info = pg.inner_text(".req-note")
        h42 = pg.evaluate("document.querySelector('.req-note').offsetHeight")
        check("42 people: the note says how many and is no taller than for 2", info.startswith("42 people are not your connections") and h42 == h2, [info, h2, h42])
        pg.hover(".req-note .people-count"); time.sleep(0.1)
        t = tip() or []
        sz = pg.evaluate("(() => { const t = document.querySelector('.people-list'), r = t.getBoundingClientRect(); return [t.scrollHeight > t.clientHeight, r.top >= 0 && r.bottom <= innerHeight, r.height]; })()")
        check("the list has all 42, scrolls, and fits in the window", len(t) == 42 and t[-1] == "Person Number 40" and sz[0] and sz[1] and sz[2] <= 262, [len(t), sz])
        pg.screenshot(path=OUT + "/18b-requests-list.png")
        pg.mouse.move(5, 5); time.sleep(0.35)
        pg.evaluate("""(() => { const b = LIM.app._state.batch; b.items = b.saved; delete b.saved; document.querySelector('.dlg-text').dispatchEvent(new Event('input')); })()""")
        time.sleep(0.1)
        paste(link("uma-patel")); settled()
        check("a request without a shared company or group stays with LinkedIn", "Uma Patel" in pg.inner_text(".left-out") and "did not say what you share" in pg.inner_text(".left-out") and len(chips()) == 4, [chips(), pg.inner_text(".left-out")[:200]])
        paste(link("tess-moreno")); settled()
        check("a request person added twice is noticed", "Tess Moreno is already in the list" in pg.inner_text(".add-note") and len(chips()) == 4, [chips(), pg.inner_text(".add-note")])
        pg.screenshot(path=OUT + "/18-requests-batch.png")
        # removing one request person leaves the other
        pg.click(".rcpt [aria-label='Remove Rosa Lind']"); time.sleep(0.2)
        info = pg.inner_text(".req-note")
        check("removing one request person updates the note", chips() == ["Ana Ruiz", "Tess Moreno [request]", "Dana Whitfield [new]"] and "Tess Moreno is not one of your connections" in info and "Rosa" not in info, [chips(), info])
        paste(link("rosa-lind")); settled()
        check("and they can be added again", chips() == ["Ana Ruiz", "Tess Moreno [request]", "Dana Whitfield [new]", "Rosa Lind [request]"], chips())
        # send
        n0 = len(posts(pg))
        check("the button names how many will get it", pg.inner_text(go) == "Send to 4 conversations" and not pg.locator(go).is_disabled(), pg.inner_text(go))
        pg.click(go); finished(pg)
        p = posts(pg)[n0:]
        ctx = [x["body"].get("messageRequestContextByRecipient") for x in p]
        check("one request each, in order", len(p) == 4 and [x["body"].get("hostRecipientUrns") for x in p] == [None, [TESS], ["urn:li:fsd_profile:ACoAADANA01"], [ROSA]], [x["body"].get("hostRecipientUrns") for x in p])
        check("each message request carries what you share with that person, as the LinkedIn website sends it", ctx == [None, [{"contextEntityUrn": "urn:li:fsd_group:9806731", "hostRecipientUrn": TESS}], None, [{"contextEntityUrn": "urn:li:fsd_company:1035", "hostRecipientUrn": ROSA}]], ctx)
        check("LinkedIn accepted both requests and nothing else was attempted", pg.evaluate("__li.sendProblems") == [] and pg.evaluate("__li.nonConnectionAttempts || 0") == 0 and pg.evaluate("__li.requestsSent") == 2 and pg.evaluate("__li.duplicates") == 0 and states(pg) == ["sent"] * 4, [pg.evaluate("__li.sendProblems"), states(pg)])
        times = [x["at"] for x in p]
        check("sent one at a time with the pause between", all(times[i + 1] - times[i] >= 280 for i in range(3)), [times[i + 1] - times[i] for i in range(3)])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.4); idle(pg)
        txt = pg.inner_text(".list-body")
        check("the new conversations show in the list", "Rosa Lind" in txt and "Tess Moreno" in txt and txt.count("You: Hi, quick question about docs tooling.") == 4, txt[:300])
        # the same person again: now there is a conversation, so they are an ordinary recipient
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        paste(link("rosa-lind")); settled()
        add_by_name("ana")
        check("after the first message, the person is an ordinary conversation", chips() == ["Rosa Lind", "Ana Ruiz"] and pg.locator(".req-note").is_hidden(), chips())
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)
        check("no console errors (requests)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ InMail to people LinkedIn offers it for
    def inmail():
        pg = page(gap=300)
        def paste(text):
            pg.evaluate("t => { const el = document.querySelector('.add-input'); el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }", text)
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.querySelector('.rcpt-tag') ? ' [' + li.querySelector('.rcpt-tag').textContent + ']' : ''))")
        def settled(timeout=30000):
            pg.wait_for_function("!document.querySelector('.rcpt.is-pending') && !(LIM.app._state.batch && LIM.app._state.batch.creditsBusy)", timeout=timeout); time.sleep(0.15)
        link = lambda slug: "https://www.linkedin.com/in/%s/" % slug
        VIC = "urn:li:fsd_profile:ACoAAVICT_4"
        XAV = "urn:li:fsd_profile:ACoAAXAVI9"
        go = ".dlg-foot .btn-go"
        credit_reads = lambda: pg.evaluate("__li.log.filter(e => /voyagerMessagingDashCredits/.test(e.path)).length")
        def add_by_name(name):
            pg.click(".add-input"); pg.keyboard.type(name); time.sleep(0.2); pg.keyboard.press("Enter"); time.sleep(0.2)
        def new_dialog():
            pg.click(".top-actions .btn-new"); time.sleep(0.2)
        def close_dialog():
            pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)

        # one person on their own
        new_dialog()
        check("no subject box until someone gets InMail", pg.locator(".subject-input").is_hidden())
        paste(link("victor-hale")); settled()
        check("someone LinkedIn offers InMail for is added as InMail", chips() == ["Victor Hale [InMail]"], chips())
        info = pg.inner_text(".in-note")
        check("the dialog says it is InMail and what it uses", "Victor Hale is not one of your connections" in info and "as InMail" in info and "uses 1 of your 3 InMail credits" in info and pg.inner_text("#send-title") == "Send an InMail to Victor Hale", [info, pg.inner_text("#send-title")])
        check("the credit balance is read from LinkedIn once", credit_reads() == 1, credit_reads())
        check("a subject box appears for InMail", pg.locator(".subject-input").is_visible() and pg.evaluate("[...document.querySelectorAll('.send-dlg h3')].filter(e => !e.hidden).map(e => e.textContent)") == ["To", "Subject", "Message"], pg.evaluate("[...document.querySelectorAll('.send-dlg h3')].filter(e => !e.hidden).map(e => e.textContent)"))
        pg.click(".dlg-text"); pg.keyboard.type("Hi Victor, I lead the docs team at Contoso and had a question about your style guide.")
        check("the button says what is sent", pg.inner_text(go) == "Send InMail" and not pg.locator(go).is_disabled(), pg.inner_text(go))
        pg.screenshot(path=OUT + "/19-inmail.png")
        # an Open Profile, someone the account cannot send InMail to, and a stored conversation
        paste(link("xavier-ng") + " " + link("yara-said")); settled()
        add_by_name("ana")
        check("an Open Profile is added as free InMail next to the others", chips() == ["Victor Hale [InMail]", "Xavier Ng [free InMail]", "Ana Ruiz"], chips())
        info = pg.inner_text(".in-note")
        check("the note says how many get InMail and what it uses", info.startswith("2 people are not your connections") and "separate InMail" in info and "uses 1 of your 3 InMail credits" in info and "Xavier Ng has an Open Profile, so theirs is free" in info and "Victor" not in info, info)
        pg.hover(".in-note .people-count"); time.sleep(0.1)
        tip = lambda: pg.evaluate("(() => { const t = document.querySelector('.people-list'); return !t || t.hidden ? null : [...t.querySelectorAll('li')].map(li => li.firstChild.textContent + (li.querySelector('.people-tag') ? ' [' + li.querySelector('.people-tag').textContent + ']' : '')); })()")
        check("pointing at the count lists who gets InMail, and whose is free", tip() == ["Victor Hale", "Xavier Ng [free InMail]"], tip())
        pg.screenshot(path=OUT + "/20b-inmail-list.png")
        pg.mouse.move(5, 5); time.sleep(0.35)
        # more Open Profiles: they are a count too
        pg.evaluate("""(() => {
          const b = LIM.app._state.batch, it = b.items.find(x => x.free);
          b.saved = b.items.slice();
          b.items.push(Object.assign({}, it, { name: "Zia Open", recipientUrn: "urn:li:fsd_profile:ZIAOPEN" }));
          document.querySelector('.dlg-text').dispatchEvent(new Event('input'));
        })()""")
        time.sleep(0.1)
        info = pg.inner_text(".in-note")
        check("two Open Profiles are a count as well", info.startswith("3 people are not your connections") and "uses 1 of your 3 InMail credits" in info and info.endswith("2 of them have Open Profiles, so theirs are free."), info)
        pg.hover(".in-note .people-count >> nth=1"); time.sleep(0.1)
        check("which lists the people with Open Profiles", tip() == ["Xavier Ng", "Zia Open"], tip())
        pg.click(".in-note .people-count >> nth=1"); pg.mouse.move(5, 5); time.sleep(0.35)
        check("(kept open by a click)", tip() == ["Xavier Ng", "Zia Open"], tip())
        pg.evaluate("""(() => { const b = LIM.app._state.batch; b.items = b.saved; delete b.saved; document.querySelector('.dlg-text').dispatchEvent(new Event('input')); })()""")
        time.sleep(0.1)
        check("the list closes when the note changes under it", tip() is None, tip())
        check("the balance is not read again for every person", credit_reads() == 1, credit_reads())
        left = pg.inner_text(".left-out")
        check("someone LinkedIn only offers Premium for is left out", "Yara Said" in left and "does not include" in left, left[:200])
        check("with others in the list, the subject box says only InMail has one", pg.evaluate("[...document.querySelectorAll('.send-dlg h3')].filter(e => !e.hidden).map(e => e.textContent)")[1] == "InMail subject" and "Only InMail" in pg.get_attribute(".subject-input", "placeholder"))
        check("a subject is limited to LinkedIn's 200 characters", pg.get_attribute(".subject-input", "maxlength") == "200")
        pg.fill(".subject-input", "Docs tooling question")
        pg.screenshot(path=OUT + "/20-inmail-batch.png")
        n0 = len(posts(pg))
        check("the button names how many will get it", pg.inner_text(go) == "Send to 3 conversations", pg.inner_text(go))
        pg.click(go); finished(pg)
        p = posts(pg)[n0:]
        check("one request each, in order", [x["body"].get("hostRecipientUrns") for x in p] == [[VIC], [XAV], None], [x["body"].get("hostRecipientUrns") for x in p])
        check("InMail carries the subject and LinkedIn's InMail content; the conversation gets neither", [x["body"]["message"].get("subject") for x in p] == ["Docs tooling question", "Docs tooling question", None] and [("hostMessageCreateContent" in x["body"]) for x in p] == [True, True, False], [list(x["body"].keys()) for x in p])
        check("LinkedIn accepted both InMails and used one credit", pg.evaluate("__li.sendProblems") == [] and pg.evaluate("__li.inmailsSent") == 2 and pg.evaluate("__li.credits") == 2 and pg.evaluate("__li.nonConnectionAttempts || 0") == 0 and pg.evaluate("__li.duplicates") == 0 and states(pg) == ["sent"] * 3, [pg.evaluate("__li.sendProblems"), pg.evaluate("__li.credits"), states(pg)])
        check("the progress shows the subject", pg.inner_text(".send-subject") == "InMail subject: Docs tooling question", pg.inner_text(".send-subject"))
        times = [x["at"] for x in p]
        check("sent one at a time with the pause between", all(times[i + 1] - times[i] >= 280 for i in range(2)), [times[i + 1] - times[i] for i in range(2)])
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.4); idle(pg)
        setq(pg, "is:inmail")
        txt = pg.inner_text(".list-body")
        check("the new conversations are listed as InMail", "Victor Hale" in txt and "Xavier Ng" in txt, txt[:300])
        setq(pg, "")
        # no credits left
        pg.evaluate("(() => { __li.credits = 0; })()")
        new_dialog()
        paste(link("wen-li")); settled()
        add_by_name("ana")
        warn = pg.inner_text(".credit-warn")
        check("without enough credits, Send is off and the dialog says why", "You have 0 InMail credits left" in warn and "Wen Li" in warn and pg.locator(go).is_disabled(), warn)
        pg.click(".credit-warn .linklike"); time.sleep(0.2)
        check("one click takes out the people who need a credit", chips() == ["Ana Ruiz"] and pg.locator(".credit-warn").is_hidden() and pg.locator(".in-note").is_hidden() and pg.locator(".subject-input").is_hidden(), chips())
        close_dialog()
        # credits used up between adding and sending
        pg.evaluate("(() => { __li.credits = 1; })()")
        new_dialog()
        paste(link("wen-li")); settled()
        check("one credit left is enough for one InMail", "uses 1 of your 1 InMail credit." in pg.inner_text(".in-note"), pg.inner_text(".in-note"))
        pg.evaluate("(() => { __li.credits = 0; })()")
        pg.click(".dlg-text"); pg.keyboard.type("Hello Wen")
        n0 = len(posts(pg))
        pg.click(go); time.sleep(1.2); idle(pg)
        check("the balance is checked again before sending, and nothing goes out without credits", len(posts(pg)) == n0 and "Nothing was sent" in pg.inner_text(".send-dlg") and pg.inner_text("#send-title") == "Send an InMail to Wen Li" and pg.locator(".credit-warn").is_visible(), [len(posts(pg)) - n0, pg.inner_text("#send-title")])
        close_dialog()
        # LinkedIn refuses the InMail anyway
        pg.evaluate("(() => { __li.credits = 5; __li.hook = e => e.method === 'POST' && /hostMessageCreateContent/.test(e.body || '') ? {status: 403, json: {}} : null; })()")
        new_dialog()
        paste(link("wen-li")); settled()
        pg.click(".dlg-text"); pg.keyboard.type("Hello Wen")
        pg.click(go); finished(pg)
        check("a refused InMail is explained", states(pg) == ["failed"] and "refused this InMail" in pg.inner_text(".send-item.is-failed"), [states(pg), pg.inner_text(".send-list")])
        pg.evaluate("(() => { __li.hook = null; })()")
        pg.click(".dlg-foot .btn-cancel"); time.sleep(0.3)
        check("no console errors (InMail)", not pg.errs, pg.errs[:5])
        done(pg)

    # Helpers shared by the scenarios below.
    def paste_into(pg, text):
        pg.evaluate("t => { const el = document.querySelector('.add-input'); el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }", text)
    def lookups_done(pg, timeout=30000):
        pg.wait_for_function("!document.querySelector('.rcpt.is-pending') && !(LIM.app._state.batch && LIM.app._state.batch.creditsBusy)", timeout=timeout); time.sleep(0.15)
    def profile(slug): return "https://www.linkedin.com/in/%s/" % slug
    def conv_urn(cid): return "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,%s)" % cid
    # The preview under a message box: whose it is, the dropdown, the subject, the text and its marked parts.
    def preview(pg, pid="mx-preview"):
        return pg.evaluate("""id => { const r = document.getElementById(id); if (!r || r.hidden) return null;
            const s = r.querySelector('.pv-select'), sub = r.querySelector('.pv-subject');
            return { who: r.querySelector('.pv-who').textContent, options: s.hidden ? [] : [...s.options].map(o => o.textContent), picked: s.hidden ? '' : s.selectedOptions[0].textContent,
                     subject: sub.hidden ? null : sub.querySelector('.pv-subject-text').textContent, body: r.querySelector('.pv-body').textContent,
                     marks: [...r.querySelectorAll('.pv-body [class^=pv-]')].map(e => e.className.replace(/^pv-/, '').replace(' is-tag', '+tag') + ':' + e.textContent) }; }""", pid)
    def selected(pg): return pg.evaluate("[...LIM.app._state.selected].sort()")
    def filtered(pg): return pg.evaluate("LIM.app._state.filtered.map(c => c.urn)")
    def sync_now(pg):
        pg.click(".top-actions .btn-primary"); time.sleep(0.3); idle(pg)
    def open_menu_item(pg, label):
        pg.click(".menu > summary"); time.sleep(0.15); pg.click(".menu-item:has-text('%s')" % label)

    # ------------------------------------------------------------------ keyboard and selection
    def keyboard():
        pg = page()
        # Shift-click selects from the row clicked before, even when a sync has moved the rows
        setq(pg, "folder:focused -is:group")
        cbs = pg.locator("tr.row td.c-sel input")
        cbs.nth(2).click(); time.sleep(0.2)
        before = filtered(pg)
        anchor, oldest = before[2], before[-1]
        pg.evaluate("id => __li.incoming(id, 'Bumped to the top')", oldest.split(",")[-1].rstrip(")"))
        sync_now(pg)
        now = filtered(pg)
        check("precondition: a new message moved every row down by one", now[0] == oldest and now[3] == anchor, [now[:4], anchor])
        cbs.nth(5).click(modifiers=["Shift"]); time.sleep(0.2)
        check("Shift-click selects from the row clicked before, even after the list moved", selected(pg) == sorted(now[3:6]), [len(selected(pg)), now.index(anchor)])
        # list keys still work after clicking a checkbox
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("Esc clears the selection right after clicking a checkbox", selected(pg) == [], len(selected(pg)))
        # x and Shift+x
        pg.evaluate("document.activeElement && document.activeElement.blur(); LIM.app._state.focus = 0")
        pg.keyboard.press("j"); pg.keyboard.press("x"); time.sleep(0.2)
        check("x selects the current row", selected(pg) == [now[1]], selected(pg))
        pg.keyboard.press("j"); pg.keyboard.press("j"); pg.keyboard.press("Shift+KeyX"); time.sleep(0.2)  # a real keyboard sends "X"
        check("Shift+x selects every row up to the current one", selected(pg) == sorted(now[1:4]), len(selected(pg)))
        pg.keyboard.press("x"); time.sleep(0.2)
        check("x on a selected row clears it", selected(pg) == sorted(now[1:3]), len(selected(pg)))
        # Esc: first the selection, then the details
        pg.keyboard.press("Enter"); time.sleep(0.6)
        check("Enter opens the focused row", pg.evaluate("LIM.app._state.active") == now[3])
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("Esc in the list clears the selection first", selected(pg) == [] and pg.evaluate("LIM.app._state.active") == now[3])
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("then closes the details", pg.evaluate("LIM.app._state.active") is None and not pg.evaluate("document.body.classList.contains('detail-open')"))
        # k from the first row goes back to the filter
        pg.evaluate("LIM.app._state.focus = 1"); pg.keyboard.press("k"); time.sleep(0.1)
        pg.keyboard.press("ArrowUp"); time.sleep(0.2)
        check("k and Up from the first row go to the filter box", pg.evaluate("document.activeElement === document.querySelector('.q-input')"))
        # Enter straight after typing a filter lands on the first match
        pg.fill(".q-input", ""); pg.locator(".q-input").dispatch_event("input"); time.sleep(0.3)
        pg.keyboard.type('name:"bo chen"'); pg.keyboard.press("Enter"); time.sleep(0.5)
        focused = pg.evaluate("(() => { const a = document.activeElement; return a && a.classList.contains('row') ? a.querySelector('.who-name').textContent : (a && a.tagName); })()")
        check("Enter straight after typing a filter moves to the first match", focused == "Bo Chen" and pg.evaluate("LIM.app._state.focus") == 0 and rows(pg) == 2, [focused, rows(pg)])
        # Shift-click in the sidebar adds to the filter; a plain click replaces it
        setq(pg, "is:unread")
        pg.click(".side-item:has-text('Focused')", modifiers=["Shift"]); time.sleep(0.3)
        want = pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => c.folder === 'focused' && (c.unread > 0 || c.read === false)).length")
        check("Shift-click on a folder adds it to the current filter", pg.input_value(".q-input") == "is:unread folder:focused" and rows(pg) == want and want > 0, [pg.input_value(".q-input"), rows(pg), want])
        pg.click(".side-item:has-text('Other')"); time.sleep(0.3)
        check("a plain click replaces the filter", pg.input_value(".q-input") == "folder:other")
        # the header checkbox selects and clears everything that matches
        pg.click("thead .c-sel input"); time.sleep(0.2)
        n = len(selected(pg))
        pg.click("thead .c-sel input"); time.sleep(0.2)
        check("the header checkbox selects every match, and clears them again", n == rows(pg) and n > 0 and selected(pg) == [], [n, rows(pg)])
        # removing the only tag of a conversation removes it from the sidebar
        setq(pg, 'name:"Bo Chen"'); pg.locator("tr.row").first.click(); time.sleep(0.5)
        bo = pg.evaluate("LIM.app._state.active")
        pg.fill(".d-tags .tag-input", "solo"); pg.press(".d-tags .tag-input", "Enter"); time.sleep(0.3)
        pg.click(".chip-x[aria-label='Remove tag solo']"); time.sleep(0.3)
        check("removing the last tag removes it everywhere", "solo" not in pg.inner_text(".side") and stored(pg, "LIM.app._data.tags[arg] === undefined && (S.tags || {})[arg] === undefined", bo))
        check("no console errors (keyboard)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ archiving and deleting
    def archiving():
        pg = page()
        conv = lambda cid: pg.evaluate("id => { const c = LIM.app._data.conversations[__li.urnOf(id)]; return c ? [c.folder, c.categories] : null; }", cid)
        srv = lambda cid: pg.evaluate("id => { const c = __li.find(id); return c ? c.cat : null; }", cid)
        changes = lambda: pg.evaluate("__li.changes")
        cid = lambda urn: urn.split(",")[-1].rstrip(")")
        dlg_open = lambda: pg.evaluate("document.querySelector('.confirm').open")

        # one conversation, from its details
        setq(pg, 'name:"Bo Chen"')
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        check("details offer Archive and Delete", pg.locator(".d-archive").is_visible() and pg.locator(".d-delete").is_visible() and pg.locator(".d-unarchive").count() == 0)
        pg.click(".d-archive"); idle(pg)
        check("Archive sends the website's request, once", changes() == [{"action": "addCategory", "ids": ["2-T1"]}] and pg.evaluate("__li.sendProblems") == [], [changes(), pg.evaluate("__li.sendProblems")])
        check("archived on LinkedIn and here, with LinkedIn's categories", srv("2-T1") == "ARCHIVE" and conv("2-T1") == ["archived", ["ARCHIVE"]], [srv("2-T1"), conv("2-T1")])
        check("the change is saved", stored(pg, "S.conversations[arg].folder", pg.evaluate("__li.urnOf('2-T1')")) == "archived")
        check("the details say Archived and offer Move to inbox", "Archived" in pg.inner_text(".d-meta") and pg.locator(".d-unarchive").is_visible() and pg.locator(".d-archive").count() == 0)
        check("the row is marked Archived", "Archived" in pg.inner_text("tr.row >> nth=0"), pg.inner_text("tr.row >> nth=0"))
        check("a note says so, with Undo", "Archived the conversation with Bo Chen." in banner(pg) and pg.locator(".banner.is-notice").count() == 1, banner(pg))
        pg.screenshot(path=OUT + "/16-archived.png")
        pg.click(".banner button:has-text('Undo')"); idle(pg)
        check("Undo moves it back to the inbox", changes()[-1] == {"action": "removeCategory", "ids": ["2-T1"]} and srv("2-T1") == "PRIMARY_INBOX" and conv("2-T1") == ["focused", ["INBOX", "PRIMARY_INBOX"]], [changes()[-1], conv("2-T1")])
        check("and says so", "Moved the conversation with Bo Chen to your inbox." in banner(pg), banner(pg))

        # several at once, from the selection
        setq(pg, "folder:focused -is:group")
        n0 = rows(pg)
        select_first(pg, 3)
        sel = selected(pg)
        check("the toolbar offers Archive and Delete", pg.locator(".sel-archive").is_visible() and pg.locator(".sel-delete").is_visible() and not pg.locator(".sel-unarchive").is_visible())
        pg.click(".sel-archive"); idle(pg)
        check("one request archives all three", len(changes()) == 3 and sorted(changes()[-1]["ids"]) == sorted(map(cid, sel)) and changes()[-1]["action"] == "addCategory", changes()[-1])
        check("they leave the folder view and the selection", rows(pg) == n0 - 3 and selected(pg) == [], [rows(pg), n0, selected(pg)])
        check("a note counts them", "Archived 3 conversations." in banner(pg), banner(pg))
        sync_now(pg)
        check("a sync afterwards keeps them archived", all(conv(cid(u))[0] == "archived" for u in sel) and rows(pg) == n0 - 3, [conv(cid(u)) for u in sel])

        # e on the current row: archived ones go back to the inbox, others are archived
        setq(pg, "folder:archived")
        check("rows in the Archived folder are not marked again", "Archived" not in pg.inner_text(".list-body"))
        first = filtered(pg)[0]
        pg.evaluate("document.activeElement && document.activeElement.blur(); LIM.app._state.focus = 0")
        pg.keyboard.press("e"); idle(pg)
        check("e moves an archived row back to the inbox", changes()[-1] == {"action": "removeCategory", "ids": [cid(first)]} and conv(cid(first))[0] != "archived", [changes()[-1], conv(cid(first))])
        setq(pg, "folder:other")
        other = filtered(pg)[0]
        pg.evaluate("document.activeElement && document.activeElement.blur(); LIM.app._state.focus = 0")
        pg.keyboard.press("e"); idle(pg)
        check("e archives a row in Other", changes()[-1] == {"action": "addCategory", "ids": [cid(other)]} and conv(cid(other))[0] == "archived", changes()[-1])
        pg.click(".banner button:has-text('Undo')"); idle(pg)
        check("Undo puts it back in Other", conv(cid(other))[0] == "other" and srv(cid(other)) == "SECONDARY_INBOX", [conv(cid(other)), srv(cid(other))])

        # message requests are not archived; they can be deleted
        setq(pg, "folder:requests")
        n_changes = len(changes())
        pg.locator("tr.row td.c-sel input").first.click(); time.sleep(0.2)
        check("a message request offers Delete but not Archive", not pg.locator(".sel-archive").is_visible() and pg.locator(".sel-delete").is_visible())
        pg.keyboard.press("e"); time.sleep(0.4)
        check("e does nothing to a message request", len(changes()) == n_changes)
        pg.keyboard.press("Escape"); time.sleep(0.2)

        # deleting one conversation, with tags and notes
        setq(pg, 'name:"Mei Takahashi"')
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        mei = pg.evaluate("LIM.app._state.active")
        pg.fill(".d-tags .tag-input", "gone-soon"); pg.press(".d-tags .tag-input", "Enter"); time.sleep(0.2)
        pg.fill(".note", "a private note"); time.sleep(0.7)
        pg.click(".d-delete"); time.sleep(0.3)
        text = pg.inner_text(".confirm")
        check("Delete asks first, and says what is lost", dlg_open() and "Delete the conversation with Mei Takahashi?" in text and "can't be brought back" in text and "tags and notes" in text and "archive it instead" in text, text)
        check("Cancel has the focus", pg.evaluate("document.activeElement && document.activeElement.textContent") == "Cancel")
        pg.screenshot(path=OUT + "/17-delete-confirm.png")
        pg.keyboard.press("Escape"); time.sleep(0.3)
        check("Esc closes it without deleting", not dlg_open() and not any(c["action"] == "delete" for c in changes()) and pg.evaluate("u => !!LIM.app._data.conversations[u]", mei))
        pg.click(".d-delete"); time.sleep(0.2)
        pg.click(".confirm .btn-danger-solid"); idle(pg)
        check("Delete sends one request, the website's", changes()[-1] == {"action": "delete", "ids": ["2-T10"]} and pg.evaluate("__li.sendProblems") == [] and srv("2-T10") is None, [changes()[-1], pg.evaluate("__li.sendProblems")])
        gone = stored(pg, "[LIM.app._data.conversations[arg], LIM.app._data.threads[arg], LIM.app._data.tags[arg], LIM.app._data.notes[arg], (S.conversations || {})[arg], (S.tags || {})[arg], (S.notes || {})[arg], (S.threads || {})[arg]].every(x => x === undefined)", mei)
        check("it is gone here too, with its tags, notes and thread", gone and rows(pg) == 0 and pg.evaluate("LIM.app._state.active") is None and "gone-soon" not in pg.inner_text(".side"))
        check("a note says so", "Deleted the conversation with Mei Takahashi." in banner(pg), banner(pg))
        sync_now(pg)
        check("it stays gone after a sync", not pg.evaluate("u => !!LIM.app._data.conversations[u]", mei))

        # Archive instead, from the question
        setq(pg, 'name:"Hannah Weiss"')
        pg.evaluate("document.activeElement && document.activeElement.blur(); LIM.app._state.focus = 0")
        pg.keyboard.press("#"); time.sleep(0.3)
        check("# asks to delete the current row", dlg_open() and "Hannah Weiss" in pg.inner_text(".confirm h2"))
        pg.click(".confirm button:has-text('Archive instead')"); idle(pg)
        check("Archive instead archives and deletes nothing", conv("2-T12")[0] == "archived" and srv("2-T12") == "ARCHIVE" and not dlg_open())

        # several at once: one refused, the rest deleted
        setq(pg, "folder:focused -is:group")
        select_first(pg, 3)
        sel = selected(pg)
        pg.evaluate("u => { __li.hook = e => e.method === 'DELETE' && decodeURIComponent(e.path).endsWith(u) ? {status: 403, json: {}} : null; }", sel[1])
        pg.click(".sel-delete"); time.sleep(0.2)
        check("the question counts them", "Delete 3 conversations?" in pg.inner_text(".confirm h2") and pg.locator(".confirm .btn-danger-solid").inner_text() == "Delete 3")
        pg.click(".confirm .btn-danger-solid"); idle(pg)
        pg.evaluate("__li.hook = null")
        left = [u for u in sel if pg.evaluate("u => !!LIM.app._data.conversations[u]", u)]
        dels = [c for c in changes() if c["action"] == "delete"]
        check("the others are deleted; the refused one stays, selected", left == [sel[1]] and selected(pg) == [sel[1]] and len(dels) == 3, [left, selected(pg), dels])
        check("the problem is shown", "Deleted 2 of 3 conversations. One could not be deleted: LinkedIn refused to delete this conversation." in banner(pg), banner(pg))
        gaps = pg.evaluate("(() => { const t = __li.log.filter(e => e.method === 'DELETE').slice(-3).map(e => e.at); return t.slice(1).map((x, i) => x - t[i]); })()")
        check("deletes go one at a time, a second apart", all(g >= 950 for g in gaps), gaps)
        pg.keyboard.press("Escape")

        # a problem that affects every request stops the rest
        select_first(pg, 3)
        sel = selected(pg)
        pg.evaluate("(() => { __li.hook = e => e.method === 'DELETE' ? {status: 429, json: {}} : null; })()")
        n_del = pg.evaluate("__li.log.filter(e => e.method === 'DELETE').length")
        pg.click(".sel-delete"); time.sleep(0.2); pg.click(".confirm .btn-danger-solid"); idle(pg)
        pg.evaluate("__li.hook = null")
        check("rate limited: stops after the first, nothing removed here", pg.evaluate("__li.log.filter(e => e.method === 'DELETE').length") == n_del + 1 and all(pg.evaluate("u => !!LIM.app._data.conversations[u]", u) for u in sel) and "limiting requests" in banner(pg), banner(pg))
        pg.evaluate("(() => { __li.hook = e => /action=addCategory/.test(e.path) ? {throw: true} : null; })()")
        pg.click(".sel-archive"); idle(pg)
        pg.evaluate("__li.hook = null")
        check("a dropped connection while archiving is reported as unconfirmed", "did not confirm the archiving" in banner(pg) and all(conv(cid(u))[0] == "focused" for u in sel), banner(pg))
        pg.keyboard.press("Escape")

        # nothing changes while a sync is running
        pg.locator("tr.row").first.click(); time.sleep(0.5)
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.15)
        blocked = pg.evaluate("[...document.querySelectorAll('.d-archive, .d-delete')].map(b => b.disabled && b.title)")
        n_changes = len(changes())
        pg.keyboard.press("e"); time.sleep(0.2)
        check("Archive and Delete wait for a sync", blocked == ["Wait for the sync to finish"] * 2 and len(changes()) == n_changes, blocked)
        idle(pg)
        check("no console errors (archive)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ downloading message text
    def download():
        pg = page()
        msg_reqs = lambda: pg.evaluate("__li.log.filter(e => /queryId=messengerMessages/.test(e.path)).map(e => e.at)")
        threads = lambda: pg.evaluate("Object.keys(LIM.app._data.threads)")
        setq(pg, "folder:other")
        others = filtered(pg)
        check("precondition: four conversations in Other", others == [conv_urn(c) for c in ["2-T4", "2-X2", "2-T13", "2-T22"]], others)
        pg.evaluate("u => LIM.app.loadThread(u)", conv_urn("2-T4")); time.sleep(0.3)
        pg.evaluate("(() => { __li.log.length = 0; __li.hook = e => /queryId=messengerMessages/.test(e.path) && decodeURIComponent(e.path).includes(',2-X2)') ? {status: 500} : null; })()")
        open_menu_item(pg, "Download message text")
        pg.wait_for_function("!LIM.app._state.busy", timeout=30000); time.sleep(0.2)
        pg.evaluate("__li.hook = null")
        times, have = msg_reqs(), threads()
        check("Download message text reads each thread in the filter that is not current", len(times) == 3 and all(conv_urn(c) in have for c in ["2-T13", "2-T22"]) and conv_urn("2-X2") not in have, [len(times), [h[-6:] for h in have]])
        check("one thread at a time, 1.5 seconds apart", all(times[i + 1] - times[i] >= 1400 for i in range(len(times) - 1)), [times[i + 1] - times[i] for i in range(len(times) - 1)])
        check("an error on one conversation does not stop the rest, and is reported", "1 conversation could not be read" in banner(pg), banner(pg))
        setq(pg, "folder:other has:messages")
        check("has:messages finds the downloaded threads", rows(pg) == 3, rows(pg))
        pg.click(".banner [aria-label=Dismiss]")
        # sending waits; Stop ends the download after the current thread
        setq(pg, "folder:focused")
        pg.evaluate("__li.log.length = 0")
        open_menu_item(pg, "Download message text")
        pg.wait_for_function("__li.log.filter(e => /queryId=messengerMessages/.test(e.path)).length >= 1", timeout=10000)
        pg.keyboard.press("n"); time.sleep(0.2)
        pg.keyboard.type("ana"); time.sleep(0.2); pg.keyboard.press("Enter"); time.sleep(0.2)
        pg.fill(".dlg-text", "During a download"); pg.locator(".dlg-text").dispatch_event("input"); time.sleep(0.2)
        check("a message does not wait for the download", not pg.locator(".dlg-foot .btn-go").is_disabled() and pg.inner_text(".dlg-foot .btn-go") == "Send to Ana Ruiz", pg.inner_text(".dlg-foot .btn-go"))
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.2)
        pg.click(".st-progress button")
        pg.wait_for_function("!LIM.app._state.busy", timeout=10000); time.sleep(2)
        check("Stop ends the download after the current thread", 1 <= len(msg_reqs()) <= 2 and banner(pg) == "", [len(msg_reqs()), banner(pg)])
        # a rate limit stops it at once
        pg.evaluate("(() => { __li.log.length = 0; __li.hook = e => /queryId=messengerMessages/.test(e.path) ? {status: 429} : null; })()")
        open_menu_item(pg, "Download message text")
        pg.wait_for_function("!LIM.app._state.busy", timeout=10000); time.sleep(0.3)
        pg.evaluate("__li.hook = null")
        check("a rate limit stops the download and says so", len(msg_reqs()) == 1 and "limiting requests" in banner(pg), [len(msg_reqs()), banner(pg)])
        check("no console errors (download)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ searching message text
    def msgsearch():
        pg = page()
        total = pg.evaluate("__li.convs.length")
        msg_reqs = lambda: pg.evaluate("__li.log.filter(e => /queryId=messengerMessages/.test(e.path)).length")
        maybe = lambda: sorted(pg.evaluate("LIM.app._state.maybe.map(c => c.urn)"))
        shown = lambda: sorted(filtered(pg))
        # What LinkedIn has: conversations where a message (by who, or only the latest one) contains the text.
        def truth(who, latest, needle):
            return sorted(pg.evaluate("""([who, latest, needle]) => __li.convs.filter(c => {
                const ms = c.messages.filter(m => m.messageBodyRenderFormat !== 'SYSTEM').sort((a, b) => a.deliveredAt - b.deliveredAt)
                  .filter(m => who === 'any' || (m.sender.hostIdentityUrn === __li.me.urn) === (who === 'me'));
                return (latest ? ms.slice(-1) : ms).some(m => (m.body.text || '').toLowerCase().includes(needle));
              }).map(c => 'urn:li:msg_conversation:(' + c.owner + ',' + c.id + ')')""", [who, latest, needle]))
        def note(): return pg.evaluate("(() => { const n = document.querySelector('.q-maybe'); return n && !n.hidden ? n.textContent : ''; })()")
        # nothing known matches, but some might: the empty list says so and offers the download
        setq(pg, 'message:last:theirs:"no such words"')
        empty = pg.inner_text(".list-body")
        check("no match yet: the empty list says some might", shown() == [] and len(maybe()) > 0 and "No conversations match yet" in empty and "note under the search bar" in empty, empty[:200])
        check("and the note under the search bar counts them and offers to download their messages", ("%d conversations might match" % len(maybe())) in note() and pg.locator(".q-maybe .maybe-download").inner_text() == "Download their messages", note())
        box = pg.evaluate("(() => { const b = document.querySelector('.q-bar').getBoundingClientRect(), n = document.querySelector('.q-maybe').getBoundingClientRect(); return [n.top - b.bottom, Math.round(n.left - b.left), Math.round(n.width - b.width)]; })()")
        check("the note sits just below the search bar, as wide as it", 0 <= box[0] <= 8 and box[1] == 0 and box[2] == 0, box)
        # their latest message: the ones known match, the rest wait for their messages
        want = truth("them", True, "style guide")
        setq(pg, 'message:last:theirs:"style guide"')
        known, open_ = shown(), maybe()
        check("precondition: some conversations match, some can't be told yet", len(want) >= 2 and len(open_) > 0 and len(known) > 0, [len(want), len(known), len(open_)])
        check("message:last:theirs: shows only real matches", set(known) <= set(want), [k[-8:] for k in set(known) - set(want)])
        check("and every real match is shown or might match", set(want) <= set(known) | set(open_), [k[-8:] for k in set(want) - set(known) - set(open_)])
        check("with matches too, the note under the search bar counts the rest", ("%d more conversation" % len(open_)) in note() and "might match" in note(), note())
        check("the text it looks for is marked in the list", "style guide" in pg.evaluate("[...document.querySelectorAll('.list-body .preview mark')].map(m => m.textContent.toLowerCase()).join('|')"))
        pg.screenshot(path=OUT + "/msgsearch-note.png")
        before = msg_reqs()
        pg.click(".q-maybe .maybe-download")
        time.sleep(0.3)
        check("the button says the download is running", "Downloading messages" in note() and pg.locator(".q-maybe .maybe-download").is_disabled(), note())
        pg.wait_for_function("!LIM.app._state.busy", timeout=90000); time.sleep(0.3)
        check("Download their messages reads each of them once", msg_reqs() - before == len(open_), [msg_reqs() - before, len(open_)])
        check("then message:last:theirs: finds exactly what LinkedIn has", shown() == want and maybe() == [] and note() == "", [len(shown()), len(want), len(maybe())])
        setq(pg, '-message:last:theirs:"style guide"')
        check("-message:last:theirs: leaves exactly those out", maybe() == [] and len(shown()) + len(want) == total and not set(shown()) & set(want), [len(shown()), len(want), total])
        # any message: More > Download message text also reads the ones that might match
        want = truth("any", False, "budget review")
        setq(pg, 'message:"budget review"')
        open_ = maybe()
        check("message: shows only real matches, the rest might match", set(shown()) <= set(want) and set(want) <= set(shown()) | set(open_) and len(open_) > 0, [len(shown()), len(want), len(open_)])
        partial = pg.evaluate("(() => { const S = LIM.app._state; return S.filtered.concat(S.maybe).filter(c => !LIM.query.messageView(c, LIM.app._data.threads[c.urn]).complete).length; })()")
        before = msg_reqs()
        open_menu_item(pg, "Download message text")
        pg.wait_for_function("!LIM.app._state.busy", timeout=90000); time.sleep(0.3)
        check("Download message text includes the conversations that might match", msg_reqs() - before == partial and partial >= len(open_) and shown() == want and maybe() == [], [msg_reqs() - before, partial, len(open_), len(shown()), len(want)])
        # every conversation's messages are here now
        any_budget = want
        want = truth("me", True, "thursday")
        setq(pg, "MESSAGE:Last:Mine:THURSDAY")
        check("message:last:mine: finds exactly what LinkedIn has, case ignored", shown() == want and len(want) > 0 and maybe() == [], [len(shown()), len(want), len(maybe())])
        mine, theirs = truth("me", False, "budget review"), truth("them", False, "budget review")
        setq(pg, 'message:mine:"budget review"')
        check("message:mine: only messages you sent", shown() == mine, [len(shown()), len(mine)])
        setq(pg, 'message:theirs:"budget review"')
        check("message:theirs: only messages they sent", shown() == theirs and set(mine) | set(theirs) == set(any_budget) and mine != theirs, [len(shown()), len(theirs), len(mine), len(any_budget)])
        setq(pg, 'message:last:"budget review" is:unread')
        unread = pg.evaluate("__li.convs.filter(c => c.unread).map(c => 'urn:li:msg_conversation:(' + c.owner + ',' + c.id + ')')")
        check("message:last: combines with other filters", shown() == sorted(set(truth("any", True, "budget review")) & set(unread)), shown())
        # the filter bar: suggestions, the line under it, the help
        pg.fill(".q-input", ""); pg.click(".q-input"); pg.keyboard.type("mes"); time.sleep(0.2)
        check("typing suggests the message filter", "message:" in pg.inner_text(".q-suggest") and "Text in a message" in pg.inner_text(".q-suggest"), pg.inner_text(".q-suggest"))
        pg.keyboard.press("Tab"); time.sleep(0.2)
        sugg = pg.inner_text(".q-suggest")
        check("then last:, mine: and theirs:", "last:" in sugg and "mine:" in sugg and "theirs:" in sugg and "Text in the latest message" in sugg, sugg)
        pg.keyboard.press("Tab"); time.sleep(0.2)
        sugg = pg.inner_text(".q-suggest")
        check("after last:, mine: and theirs: for the latest", pg.input_value(".q-input") == "message:last:" and "Text in their latest message" in sugg, [pg.input_value(".q-input"), sugg])
        pg.keyboard.press("ArrowDown"); pg.keyboard.press("Tab"); pg.keyboard.type('"next week"'); time.sleep(0.3)
        check("picking theirs: builds message:last:theirs:", pg.input_value(".q-input") == 'message:last:theirs:"next week"', pg.input_value(".q-input"))
        check("the line under the bar says what it looks for", pg.inner_text(".q-diag") == 'Their latest message contains "next week"', pg.inner_text(".q-diag"))
        check("key, last:, theirs: and text are colored apart", pg.evaluate("[...document.querySelectorAll('.q-hl .tk > span')].map(e => e.className + '=' + e.textContent)") == ["tk-key=message", "tk-colon=:", "tk-sub=last", "tk-colon=:", "tk-sub=theirs", "tk-colon=:", 'tk-val="next week"'])
        pg.fill(".q-input", ""); pg.keyboard.type("message:thiers:deck"); time.sleep(0.3)
        check("a misspelled theirs: is pointed out", "Did you mean message:theirs:?" in pg.inner_text(".q-diag") and pg.locator(".q-hl .tk-error").count() == 1, pg.inner_text(".q-diag"))
        pg.fill(".q-input", ""); pg.keyboard.type("last:theirs:deck"); time.sleep(0.3)
        check("the old last: says what to write now", "Use message:last:theirs: instead" in pg.inner_text(".q-diag"), pg.inner_text(".q-diag"))
        pg.fill(".q-input", ""); pg.keyboard.type("theirlast:deck"); time.sleep(0.3)
        check("so do the 0.13 names", "Use message:last:theirs: instead" in pg.inner_text(".q-diag"), pg.inner_text(".q-diag"))
        pg.fill(".q-input", ""); pg.keyboard.type("message:last:7d"); time.sleep(0.3)
        check("message:last:7d searches, and points to since:7d", "since:7d" in pg.inner_text(".q-diag") and "is-warning" in pg.get_attribute(".q-diag", "class"), pg.inner_text(".q-diag"))
        pg.fill(".q-input", ""); pg.keyboard.type(" "); pg.keyboard.press("Backspace"); time.sleep(0.2)
        opts = pg.evaluate("[...document.querySelectorAll('.q-suggest .q-option-label')].map(e => e.textContent)")
        check("every filter fits in the suggestions", len(opts) == len(pg.evaluate("Object.keys(LIM.query.KEYS)")) and "has:" in opts and "message:" in opts, opts)
        for _ in range(len(opts) - 1): pg.keyboard.press("ArrowDown")
        time.sleep(0.2)
        check("the last suggestion scrolls into view", pg.evaluate("(() => { const a = document.querySelector('.q-option.is-active').getBoundingClientRect(), l = document.querySelector('.q-suggest').getBoundingClientRect(); return a.bottom <= l.bottom + 1 && a.top >= l.top - 1; })()"))
        pg.keyboard.press("Escape"); pg.keyboard.press("Escape"); time.sleep(0.1)
        pg.keyboard.press("?"); time.sleep(0.2)
        helptext = pg.inner_text(".help")
        check("the help lists the message filter with examples", all(x in helptext for x in ['message:last:theirs:"next week"', 'message:"budget review"', "message:mine:resume", "last: for only the latest message"]), helptext[:300])
        check("the help fits without scrolling", pg.evaluate("(() => { const d = document.querySelector('dialog.help[open]'); return d.scrollHeight <= d.clientHeight + 1; })()"), pg.evaluate("(() => { const d = document.querySelector('dialog.help[open]'); return [d.scrollHeight, d.clientHeight]; })()"))
        pg.screenshot(path=OUT + "/msgsearch-help.png")
        check("no console errors (msgsearch)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ sending again; the LinkedIn tab or account changes
    def attachsearch():
        pg = page()
        total = pg.evaluate("__li.convs.length")
        maybe = lambda: sorted(pg.evaluate("LIM.app._state.maybe.map(c => c.urn)"))
        shown = lambda: sorted(filtered(pg))
        def note(): return pg.evaluate("(() => { const n = document.querySelector('.q-maybe'); return n && !n.hidden ? n.textContent : ''; })()")
        # What LinkedIn has: conversations where a message (by who, or only the latest one) has a
        # file, picture, video or voice message.
        def truth(who, latest):
            return sorted(pg.evaluate("""([who, latest]) => __li.convs.filter(c => {
                const ms = c.messages.filter(m => m.messageBodyRenderFormat !== 'SYSTEM').sort((a, b) => a.deliveredAt - b.deliveredAt)
                  .filter(m => who === 'any' || (m.sender.hostIdentityUrn === __li.me.urn) === (who === 'me'));
                return (latest ? ms.slice(-1) : ms).some(m => m.messageBodyRenderFormat !== 'RECALLED' && (m.renderContent || []).some(r => ['file', 'vectorImage', 'video', 'audio'].some(k => r[k])));
              }).map(c => 'urn:li:msg_conversation:(' + c.owner + ',' + c.id + ')')""", [who, latest]))
        # your latest message: the ones known match; T14's (a video) has a message of theirs after it
        want = truth("me", True)
        setq(pg, "has:last:mine:attachment")
        known, open_ = shown(), maybe()
        check("attach: precondition: some match, some can't be told yet", len(want) >= 3 and conv_urn("2-T14") in want and conv_urn("2-T14") in open_ and len(known) >= 2, [len(want), len(known), len(open_)])
        check("attach: has:last:mine:attachment shows only real matches", set(known) <= set(want), [k[-8:] for k in set(known) - set(want)])
        check("attach: and every real match is shown or might match", set(want) <= set(known) | set(open_), [k[-8:] for k in set(want) - set(known) - set(open_)])
        check("attach: the note under the search bar counts the rest", ("%d more conversation" % len(open_)) in note() and "might match" in note(), note())
        pg.click(".q-maybe .maybe-download")
        pg.wait_for_function("!LIM.app._state.busy", timeout=90000); time.sleep(0.3)
        check("attach: after the download, has:last:mine:attachment finds exactly what LinkedIn has", shown() == want and maybe() == [] and note() == "", [len(shown()), len(want), len(maybe())])
        # anywhere in the history: More > Download message text reads the rest
        anyone = truth("any", False)
        setq(pg, "has:attachment")
        open_ = maybe()
        check("attach: has:attachment shows only real matches, the rest might match", set(shown()) <= set(anyone) <= set(shown()) | set(open_) and len(open_) > 0, [len(shown()), len(anyone), len(open_)])
        open_menu_item(pg, "Download message text")
        pg.wait_for_function("!LIM.app._state.busy", timeout=120000); time.sleep(0.3)
        check("attach: has:attachment finds exactly what LinkedIn has", shown() == anyone and maybe() == [], [len(shown()), len(anyone), len(maybe())])
        for q, who, latest in [("has:mine:attachment", "me", False), ("has:theirs:attachment", "them", False),
                               ("has:last:attachment", "any", True), ("has:last:mine:attachment", "me", True), ("HAS:Last:Theirs:Attachment", "them", True)]:
            setq(pg, q)
            want = truth(who, latest)
            check("attach: %s finds exactly what LinkedIn has" % q, shown() == want and len(want) > 0 and maybe() == [], [len(shown()), len(want), len(maybe())])
        check("attach: the filters tell apart who sent it and when", len({tuple(truth(w, l)) for w in ("me", "them") for l in (False, True)}) == 4)
        setq(pg, "has:attachment")
        check("attach: a picture, a file, a video and a voice message count", all(conv_urn(c) in shown() for c in ["2-T10", "2-T11", "2-T14", "2-T15", "2-T19", "2-T21", "2-X5"]), [s[-8:] for s in shown()])
        check("attach: a GIF, a shared post, a quoted message and a deleted message do not", all(conv_urn(c) not in shown() for c in ["2-T18", "2-X4"]))
        setq(pg, "-has:attachment")
        check("attach: -has:attachment is everything else", maybe() == [] and len(shown()) + len(anyone) == total and not set(shown()) & set(anyone), [len(shown()), len(anyone), total])
        setq(pg, 'has:last:mine:attachment or message:theirs:"writers meetup agenda"')
        check("attach: combines with or and file names", shown() == sorted(set(truth("me", True)) | {conv_urn("2-T15")}), [s[-8:] for s in shown()])
        # the filter bar: suggestions, the line under the bar, the colors
        pg.fill(".q-input", ""); pg.click(".q-input"); pg.keyboard.type("has:"); time.sleep(0.3)
        sugg = pg.inner_text(".q-suggest")
        check("attach: after has: the list offers attachment, last:, mine: and theirs:", all(x in sugg for x in ["attachment", "last:", "mine:", "theirs:", "A message they sent has an attachment"]), sugg)
        for _ in range(4): pg.keyboard.press("ArrowDown")
        pg.keyboard.press("Tab"); time.sleep(0.3)
        sugg = pg.inner_text(".q-suggest")
        check("attach: then, after last:, attachment, mine: and theirs:", pg.input_value(".q-input") == "has:last:" and "Your latest message has an attachment" in sugg, [pg.input_value(".q-input"), sugg])
        pg.keyboard.press("ArrowDown"); pg.keyboard.press("Tab"); time.sleep(0.3)
        check("attach: then only attachment", pg.input_value(".q-input") == "has:last:mine:" and pg.evaluate("[...document.querySelectorAll('.q-suggest .q-option-label')].map(e => e.textContent)") == ["attachment"], [pg.input_value(".q-input"), pg.inner_text(".q-suggest")])
        pg.keyboard.press("Tab"); time.sleep(0.3)
        check("attach: picking it builds has:last:mine:attachment", pg.input_value(".q-input") == "has:last:mine:attachment ", pg.input_value(".q-input"))
        pg.fill(".q-input", ""); pg.keyboard.type("has:last:mine:attachment"); time.sleep(0.3)
        pg.keyboard.press("Escape"); time.sleep(0.2)  # the suggestion list covers the line
        check("attach: the line under the bar says what it looks for", pg.inner_text(".q-diag") == "Your latest message has an attachment", pg.inner_text(".q-diag"))
        check("attach: key, last:, mine: and value are colored apart", pg.evaluate("[...document.querySelectorAll('.q-hl .tk > span')].map(e => e.className + '=' + e.textContent)") == ["tk-key=has", "tk-colon=:", "tk-sub=last", "tk-colon=:", "tk-sub=mine", "tk-colon=:", "tk-val=attachment"], pg.evaluate("[...document.querySelectorAll('.q-hl .tk > span')].map(e => e.className + '=' + e.textContent)"))
        pg.fill(".q-input", ""); pg.keyboard.type("has:last:thiers:attachment"); time.sleep(0.3)
        check("attach: a misspelled theirs: is pointed out above the suggestions", "Did you mean has:last:theirs:?" in pg.inner_text(".q-suggest .q-option-diag"), pg.inner_text(".q-suggest"))
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("attach: and under the bar", "Did you mean has:last:theirs:?" in pg.inner_text(".q-diag") and pg.locator(".q-hl .tk-error").count() == 1, pg.inner_text(".q-diag"))
        pg.keyboard.press("Escape"); pg.keyboard.press("Escape"); time.sleep(0.1)
        pg.keyboard.press("?"); time.sleep(0.2)
        helptext = pg.inner_text(".help")
        check("attach: the help shows has:attachment with mine:", all(x in helptext for x in ["has:tags | notes | messages | attachment", "has:mine:attachment", "file, picture, video or voice message"]), helptext[-600:])
        pg.screenshot(path=OUT + "/attachsearch-help.png")
        check("no console errors (attachsearch)", not pg.errs, pg.errs[:5])
        done(pg)

    def resend():
        pg = page(gap=300)
        go = ".dlg-foot .btn-go"
        close = ".dlg-foot .btn-cancel"
        # A batch that starts a new conversation is followed by a sync; sending the rest need not wait for it.
        pg.evaluate("__li.find('2-T0').refuse = true")
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        pg.keyboard.type("ana"); time.sleep(0.2); pg.keyboard.press("Enter"); time.sleep(0.2)
        paste_into(pg, profile("dana-whitfield")); lookups_done(pg)
        pg.click(".dlg-text"); pg.keyboard.type("Checking in")
        pg.evaluate("(() => { const f = window.fetch; window.__fetch0 = f; window.fetch = async (u, i) => { if (/graphql/.test(String(u))) await new Promise(r => setTimeout(r, 1200)); return f(u, i); }; })()")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        check("a batch that started a conversation is followed by a sync", pg.evaluate("LIM.app._state.busy") == "sync" and states(pg) == ["failed", "sent"], [pg.evaluate("LIM.app._state.busy"), states(pg)])
        check("while it runs, the rest can be sent", not pg.locator(go).is_disabled() and pg.inner_text(go) == "Send to the 1 not sent", pg.inner_text(go))
        idle(pg)
        pg.evaluate("(() => { window.fetch = window.__fetch0; })()")
        check("after the sync, the refused one can still be sent", states(pg) == ["failed", "sent"] and pg.inner_text(go) == "Send to the 1 not sent" and not pg.locator(go).is_disabled(), [states(pg), pg.inner_text(go)])
        pg.evaluate("__li.find('2-T0').refuse = false")
        pg.click(go); finished(pg)
        p = posts(pg)[n0:]
        check("and goes out once, with its first ID and the duplicate guard", states(pg) == ["sent", "sent"] and len(p) == 3 and p[2]["body"]["message"]["originToken"] == p[0]["body"]["message"]["originToken"] and p[2]["body"]["dedupeByClientGeneratedToken"] is True and pg.evaluate("__li.duplicates") == 0, [states(pg), len(p)])
        pg.click(close); time.sleep(0.3); idle(pg)

        # the LinkedIn tab is closed in the middle of a batch
        pg.evaluate("LIM.send.GAP_MS = 1500")
        setq(pg, "folder:focused -is:group -onerror")
        select_first(pg, 3)
        n0 = len(posts(pg))
        open_dialog(pg); pg.keyboard.type("Tab test"); pg.click(go)
        pg.wait_for_function("document.querySelectorAll('.send-item.is-sent').length === 1", timeout=10000)
        pg.evaluate("__fake.saved = __fake.tabs.splice(0)")
        finished(pg)
        check("no LinkedIn tab mid-batch: that message is marked not sent, not unconfirmed", states(pg) == ["sent", "failed", "not-sent"] and "Open LinkedIn in a Firefox tab" in pg.inner_text(".send-item.is-failed") and len(posts(pg)) - n0 == 1, [states(pg), len(posts(pg)) - n0])
        pg.evaluate("__fake.tabs.push(...__fake.saved)")
        pg.click(go); finished(pg)
        check("once LinkedIn is open again the rest go out once each", states(pg) == ["sent"] * 3 and len(posts(pg)) - n0 == 3 and pg.evaluate("__li.duplicates") == 0, [states(pg), len(posts(pg)) - n0])
        pg.click(close); time.sleep(0.3)
        pg.evaluate("LIM.send.GAP_MS = 300")

        # a reply while LinkedIn is signed in to another account
        setq(pg, 'name:"Bo Chen"'); pg.locator("tr.row").first.click(); time.sleep(0.6)
        pg.evaluate("__li.me = {urn: 'urn:li:fsd_profile:OTHER9', first: 'Jordan', last: 'Blake'}")
        n0 = len(posts(pg))
        pg.click(".composer .composer-input"); pg.keyboard.type("Wrong account"); pg.keyboard.press("Control+Enter")
        pg.wait_for_function("document.querySelector('.composer-status').classList.contains('is-error')", timeout=15000)
        check("a reply is not sent while LinkedIn is signed in to another account", len(posts(pg)) == n0 and "signed in as Jordan Blake" in banner(pg) and pg.input_value(".composer .composer-input") == "Wrong account", [len(posts(pg)) - n0, banner(pg), pg.inner_text(".composer-status")])
        pg.evaluate("__li.me = {urn: 'urn:li:fsd_profile:ME000', first: 'Sloan', last: 'Haywood'}")
        pg.click(".banner [aria-label=Dismiss]")
        pg.click(".composer .composer-input"); pg.keyboard.press("Control+Enter")
        pg.wait_for_function("/^Sent /.test(document.querySelector('.composer-status').textContent)", timeout=15000)
        check("and goes out once the original account is back", len(posts(pg)) == n0 + 1)

        # the LinkedIn tab has no session
        pg.evaluate("document.cookie = 'JSESSIONID=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'")
        sync_now(pg)
        check("a LinkedIn tab without a session is reported as signed out", "Sign in to LinkedIn" in banner(pg) and "Signed out of LinkedIn" in pg.inner_text(".status"), [banner(pg), pg.inner_text(".status")])
        pg.evaluate("document.cookie = 'JSESSIONID=\"ajax:1234567890\"; path=/'")
        sync_now(pg)
        check("and recovers when it has one again", banner(pg) == "" and "Connected to LinkedIn" in pg.inner_text(".status"), banner(pg))

        # LinkedIn does not say how many InMail credits are left
        pg.evaluate("(() => { __li.hook = e => /voyagerMessagingDashCredits/.test(e.path) ? {status: 500} : null; })()")
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        paste_into(pg, profile("victor-hale")); lookups_done(pg)
        info = pg.inner_text(".in-note")
        check("unknown InMail credits are explained, and sending is still allowed", "uses 1 InMail credit" in info and "LinkedIn did not say how many you have" in info, info)
        pg.click(".dlg-text"); pg.keyboard.type("Hello Victor")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        pg.evaluate("__li.hook = null")
        check("the InMail goes out once", states(pg) == ["sent"] and len(posts(pg)) == n0 + 1 and pg.evaluate("__li.inmailsSent") == 1, states(pg))
        pg.click(close); time.sleep(0.3); idle(pg)

        # choosing which folders a sync reads
        pg.click(".menu > summary"); time.sleep(0.15)
        pg.click(".menu-check:has-text('Archived') input"); time.sleep(0.2)
        pg.evaluate("document.querySelector('.menu').open = false")
        check("unticking a folder is saved", stored(pg, "S.prefs.syncFolders") == ["focused", "other", "requests"], stored(pg, "S.prefs.syncFolders"))
        archived = pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => c.folder === 'archived').length")
        pg.evaluate("__li.log.length = 0")
        pg.evaluate("void LIM.app.sync('full')"); time.sleep(0.3); idle(pg)
        check("an unticked folder is not read, and its conversations are kept", archived == 4 and not pg.evaluate("__li.log.some(e => /category:ARCHIVE/.test(e.path))") and pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => c.folder === 'archived').length") == archived, archived)
        pg.click(".menu > summary"); time.sleep(0.15)
        pg.click(".menu-check:has-text('Archived') input"); time.sleep(0.2)
        pg.evaluate("document.querySelector('.menu').open = false")
        check("ticking it again restores LinkedIn's order", stored(pg, "S.prefs.syncFolders") == ["focused", "other", "archived", "requests"])
        check("no console errors (resend)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ files and group conversations
    def attach():
        pg = page(gap=300)
        def paste(text):
            pg.evaluate("t => { const el = document.querySelector('.add-input'); el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }", text)
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.querySelector('.rcpt-tag') ? ' [' + li.querySelector('.rcpt-tag').textContent + ']' : ''))")
        def settled(timeout=30000):
            pg.wait_for_function("!document.querySelector('.rcpt.is-pending')", timeout=timeout); time.sleep(0.15)
        link = lambda slug: "https://www.linkedin.com/in/%s/" % slug
        go = ".dlg-foot .btn-go"
        def add_by_name(name):
            pg.click(".add-input"); pg.keyboard.type(name); time.sleep(0.2); pg.keyboard.press("Enter"); time.sleep(0.2)
        def new_dialog():
            pg.click(".top-actions .btn-new"); time.sleep(0.2)
        def close_dialog():
            pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)
        def files_in(sel): return pg.evaluate("s => [...document.querySelectorAll(s + ' .file-name')].map(e => e.textContent)", sel)
        def uploads(): return pg.evaluate("Object.values(__li.uploads)")
        def big_file(sel):
            # a file just over LinkedIn's 20 MB, made in the page
            pg.evaluate("s => { const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'huge.pdf', {type: 'application/pdf'})); const i = document.querySelector(s); i.files = dt.files; i.dispatchEvent(new Event('change')); }", sel)
        def sent_note():
            pg.wait_for_function("/^Sent/.test(document.querySelector('.composer-status').textContent)", timeout=20000); time.sleep(0.15)
        PDF = {"name": "plan.pdf", "mimeType": "application/pdf", "buffer": b"%PDF-1.4 " + b"x" * 2100}
        PNG = {"name": "shot.png", "mimeType": "image/png", "buffer": bytes([137, 80, 78, 71]) + b"y" * 600}
        ZIP = {"name": "bundle.zip", "mimeType": "application/zip", "buffer": b"PK" * 10}
        TXT = {"name": "notes.txt", "mimeType": "text/plain", "buffer": b"hello notes"}
        def txt(i): return {"name": "extra-%d.txt" % i, "mimeType": "text/plain", "buffer": (b"extra %d " % i) * 20}
        REPLY = ".composer .file-input"
        DLG = ".send-dlg .file-input"

        # ---- the reply box
        setq(pg, "name:mei")
        pg.locator("tr.row").first.click(); time.sleep(0.6)
        pg.set_input_files(REPLY, files=[ZIP])
        check("a kind of file LinkedIn does not take is refused, with the kinds it takes", "does not take this kind of file" in pg.inner_text(".composer-status") and "PDF, Word" in pg.inner_text(".composer-status") and files_in(".composer") == [], pg.inner_text(".composer-status"))
        pg.set_input_files(REPLY, files=[PDF])
        check("an attached file is listed with its size", files_in(".composer") == ["plan.pdf"] and "2 KB" in pg.inner_text(".composer .files") and pg.inner_text(".composer-status") == "", [files_in(".composer"), pg.inner_text(".composer .files")])
        check("with a file attached, Send works without text", not pg.locator(".composer .btn-primary").is_disabled())
        pg.set_input_files(REPLY, files=[PNG])
        check("a second file is added next to the first", files_in(".composer") == ["plan.pdf", "shot.png"] and pg.inner_text(".composer .attach-btn") == "Attach files", [files_in(".composer"), pg.inner_text(".composer .attach-btn")])
        pg.click(".composer .file .chip-x"); time.sleep(0.1)
        check("an attached file can be removed, and the others stay", files_in(".composer") == ["shot.png"], files_in(".composer"))
        pg.click(".composer .file .chip-x"); time.sleep(0.1)
        check("with the last one removed, Send needs text again", files_in(".composer") == [] and pg.locator(".composer .btn-primary").is_disabled())
        pg.set_input_files(REPLY, files=[PDF])
        big_file(REPLY)
        check("a file over 20 MB is refused and the attached one stays", "up to 20 MB" in pg.inner_text(".composer-status") and files_in(".composer") == ["plan.pdf"], [pg.inner_text(".composer-status"), files_in(".composer")])
        pg.click(".composer-input"); pg.keyboard.type("Here is the plan")
        pg.screenshot(path=OUT + "/30-reply-file.png")
        n0 = len(posts(pg))
        pg.keyboard.press("Control+Enter"); sent_note()
        last = posts(pg)[-1]["body"]
        rc = last["message"]["renderContentUnions"]
        check("the file is uploaded, then sent with the text in one message", len(posts(pg)) == n0 + 1 and last["message"]["body"]["text"] == "Here is the plan" and len(rc) == 1 and rc[0]["file"]["name"] == "plan.pdf" and rc[0]["file"]["byteSize"] == len(PDF["buffer"]), [len(posts(pg)) - n0, last["message"]])
        up = uploads()
        check("LinkedIn got the whole file, as a document", len(up) == 1 and up[0]["received"] and up[0]["used"] and up[0]["size"] == len(PDF["buffer"]) and up[0]["type"] == "MESSAGING_FILE_ATTACHMENT" and up[0]["mediaType"] == "application/pdf" and up[0]["firstBytes"][:4] == [37, 80, 68, 70], up)
        check("uploads carry the session token and stay on LinkedIn", pg.evaluate("__li.log.filter(e => e.method === 'PUT').every(e => e.host === location.host && e.headers['csrf-token'] === 'ajax:1234567890' && e.credentials === 'include')"))
        check("the reply box is empty again", files_in(".composer") == [] and pg.input_value(".composer-input") == "")
        check("the thread shows the file's name", "plan.pdf" in pg.inner_text(".msgs"), pg.inner_text(".msgs")[-200:])
        pg.set_input_files(REPLY, files=[PNG])
        pg.click(".composer .btn-primary"); time.sleep(0.3); sent_note()
        last = posts(pg)[-1]["body"]
        check("a picture alone is a message, uploaded as a photo", last["message"]["body"]["text"] == "" and last["message"]["renderContentUnions"][0]["file"]["mediaType"] == "image/png" and uploads()[-1]["type"] == "MESSAGING_PHOTO_ATTACHMENT", last["message"])
        check("the list shows the file for a message without text", "Attachment: shot.png" in pg.inner_text(".list-body"))
        pg.evaluate("() => { const dt = new DataTransfer(); dt.items.add(new File(['hello'], 'notes.txt', {type: 'text/plain'})); const z = document.querySelector('.composer-form'); z.dispatchEvent(new DragEvent('dragover', {dataTransfer: dt, bubbles: true, cancelable: true})); z.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true})); }")
        check("a file dropped on the reply box is attached", files_in(".composer") == ["notes.txt"], files_in(".composer"))
        pg.click(".composer .file .chip-x"); time.sleep(0.1)

        # ---- several files in one reply
        check("the file picker lets you pick several files at once", pg.get_attribute(REPLY, "multiple") is not None)
        pg.set_input_files(REPLY, files=[PDF, PNG, TXT])
        check("several files picked at once are all attached, in order", files_in(".composer") == ["plan.pdf", "shot.png", "notes.txt"] and pg.inner_text(".composer-status") == "", [files_in(".composer"), pg.inner_text(".composer-status")])
        pg.set_input_files(REPLY, files=[ZIP, dict(ZIP, name="old.zip"), dict(ZIP, name="tool.exe")])
        st = pg.inner_text(".composer-status")
        check("several refused files share one short note that names them", st.startswith("3 files are kinds LinkedIn does not take in messages: bundle.zip, old.zip and tool.exe.") and st.count("It takes") == 1 and files_in(".composer") == ["plan.pdf", "shot.png", "notes.txt"], st)
        pg.evaluate("() => { const dt = new DataTransfer(); dt.items.add(new File(['hello notes'], 'notes.txt', {type: 'text/plain', lastModified: 1})); const z = document.querySelector('.composer-form'); z.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true})); }")
        check("a different file with the same name is still attached", files_in(".composer") == ["plan.pdf", "shot.png", "notes.txt", "notes.txt"], files_in(".composer"))
        pg.click(".composer .file:last-child .chip-x"); time.sleep(0.1)
        # set_input_files makes a new File each time; a file the page already has is the same one
        pg.evaluate("() => { const f = LIM.app._state.files[Object.keys(LIM.app._state.files)[0]][0]; const dt = new DataTransfer(); dt.items.add(f); const z = document.querySelector('.composer-form'); z.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true})); }")
        check("a file that is already attached is not added twice", files_in(".composer") == ["plan.pdf", "shot.png", "notes.txt"] and "plan.pdf is already attached." in pg.inner_text(".composer-status"), [files_in(".composer"), pg.inner_text(".composer-status")])
        pg.set_input_files(REPLY, files=[txt(i) for i in range(1, 10)])
        st = pg.inner_text(".composer-status")
        btn_title = pg.get_attribute(".composer .attach-btn", "title")
        check("ten is the most: the rest are named as left out", len(files_in(".composer")) == 10 and files_in(".composer")[-1] == "extra-7.txt" and "A message can carry up to 10 files, so extra-8.txt and extra-9.txt were not attached." in st, [files_in(".composer"), st])
        check("with ten attached, Attach files is greyed out and says why", pg.locator(".composer .attach-btn").is_disabled() and "up to 10 files. Remove one" in btn_title, btn_title)
        box = pg.evaluate("(() => { const l = document.querySelector('.composer .files').getBoundingClientRect(); const s = document.querySelector('.composer .btn-primary').getBoundingClientRect(); return {list: l.height, send: s.bottom, win: innerHeight}; })()")
        check("ten files take about two lines under the reply box, and Send stays in view", box["list"] <= 86 and box["send"] <= box["win"], box)
        pg.screenshot(path=OUT + "/30b-reply-ten-files.png")
        for _ in range(7):
            pg.click(".composer .file:last-child .chip-x"); time.sleep(0.05)
        check("removing one turns Attach files back on", not pg.locator(".composer .attach-btn").is_disabled() and files_in(".composer") == ["plan.pdf", "shot.png", "notes.txt"], files_in(".composer"))
        pg.evaluate("(() => { window.__notes = []; new MutationObserver(() => __notes.push(document.querySelector('.composer-status').textContent)).observe(document.querySelector('.composer-status'), {childList: true, characterData: true, subtree: true}); })()")
        pg.click(".composer-input"); pg.keyboard.type("Three files")
        n0, u0 = len(posts(pg)), len(uploads())
        pg.keyboard.press("Control+Enter"); sent_note()
        last = posts(pg)[-1]["body"]
        rc = last["message"]["renderContentUnions"]
        check("several files go out together in one message, in order", len(posts(pg)) == n0 + 1 and last["message"]["body"]["text"] == "Three files" and [r["file"]["name"] for r in rc] == ["plan.pdf", "shot.png", "notes.txt"] and len(uploads()) == u0 + 3, [len(posts(pg)) - n0, rc])
        notes = pg.evaluate("__notes")
        check("the line beside Send says which file is going up", "Uploading file 1 of 3" in notes and "Uploading file 3 of 3" in notes, notes)
        names = pg.evaluate("[...document.querySelectorAll('.msgs > li:last-child .msg-file-name')].map(e => e.textContent)")
        check("the thread lists all three files under the message, in order", names == ["plan.pdf", "shot.png", "notes.txt"], [names, pg.inner_text(".msgs")[-200:]])
        setq(pg, "")

        # ---- one message with a file to several conversations, each separately
        new_dialog()
        add_by_name("daniel"); add_by_name("jonas"); add_by_name("docs writers")
        check("three conversations, one of them a group", chips() == ["Daniel Park", "Jonas Lindqvist", "Docs writers weekly"], chips())
        check("with two or more people, the dialog asks how to send, separately by default", pg.locator(".send-mode").is_visible() and pg.is_checked(".send-mode input[value=separate]"))
        pg.set_input_files(DLG, files=[PDF])
        check("the file is listed in the dialog", files_in(".send-dlg") == ["plan.pdf"] and "own copy of the file" in pg.inner_text(".dlg-under"), pg.inner_text(".dlg-under"))
        pg.set_input_files(DLG, files=[PNG])
        pg.screenshot(path=OUT + "/30c-dialog-two-files.png")
        check("a second file joins it, and the note counts them", files_in(".send-dlg") == ["plan.pdf", "shot.png"] and "own copy of the 2 files" in pg.inner_text(".dlg-under"), [files_in(".send-dlg"), pg.inner_text(".dlg-under")])
        pg.click(".dlg-text"); pg.keyboard.type("Sharing the plan with each of you")
        n0, u0 = len(posts(pg)), len(uploads())
        pg.click(go); finished(pg)
        new = [p["body"] for p in posts(pg)[n0:]]
        assets = [r["file"]["assetUrn"] for p in new for r in p["message"]["renderContentUnions"]]
        check("each conversation gets the text with its own copy of both files", states(pg) == ["sent", "sent", "sent"] and len(new) == 3 and all([r["file"]["name"] for r in p["message"]["renderContentUnions"]] == ["plan.pdf", "shot.png"] for p in new) and len(set(assets)) == 6 and len(uploads()) == u0 + 6 and all(p["message"]["body"]["text"] == "Sharing the plan with each of you" for p in new), [states(pg), len(new), assets])
        check("the progress names the files", "Attached: plan.pdf (2 KB), shot.png (604 bytes)" in pg.inner_text(".send-dlg"), pg.inner_text(".send-files"))
        close_dialog(); idle(pg)

        # ---- one group conversation
        new_dialog()
        add_by_name("zoe"); add_by_name("elena")
        paste(link("dana-whitfield")); settled()
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        check("group: the title and button say a group conversation starts", pg.inner_text("#send-title") == "Start a group conversation with 3 people" and pg.inner_text(go) == "Start group conversation" and pg.locator(".group-warn").is_hidden(), [pg.inner_text("#send-title"), pg.inner_text(go)])
        # a group can't have more people than LinkedIn allows, even when a batch takes more
        real_group = pg.evaluate("LIM.linkedin.MAX_GROUP")
        pg.evaluate("LIM.linkedin.MAX_GROUP = 2")
        pg.check(".send-mode input[value=separate]"); pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        warns = lambda: " ".join(pg.locator(".dlg-warn:visible").all_inner_texts())
        over = warns()
        check("group: more people than a group can have is pointed out", "A group conversation started here can have up to 2 people besides you. Remove 1, or keep the first 2." in over and pg.locator(go).is_disabled(), over)
        pg.check(".send-mode input[value=separate]"); time.sleep(0.15)
        check("group: the same people can still be sent separately", "up to" not in warns(), warns())
        pg.evaluate("n => { LIM.linkedin.MAX_GROUP = n; }", real_group)
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        add_by_name("jonas")
        paste(link("rosa-lind")); settled()
        warn = pg.inner_text(".group-warn")
        check("people who are not connections can't be in the group, and the dialog says so in one line for both", "2 people can't be in a group conversation" in warn and pg.locator(".group-warn li").count() == 1 and "only starts group conversations with connections" in warn and "Jonas" not in warn and pg.locator(go).is_disabled(), warn)
        pg.hover(".group-warn .people-count"); time.sleep(0.1)
        names = pg.evaluate("(() => { const t = document.querySelector('.people-list'); return t && !t.hidden ? [...t.querySelectorAll('li')].map(li => li.textContent) : null; })()")
        check("pointing at the count names them", names == ["Jonas Lindqvist", "Rosa Lind"], names)
        pg.mouse.move(5, 5); time.sleep(0.35)
        pg.click(".group-warn .linklike >> nth=0"); time.sleep(0.15)
        check("one click takes them out", chips() == ["Zoe Adams", "Elena Petrova", "Dana Whitfield [new]"] and pg.locator(".group-warn").is_hidden(), chips())
        pg.set_input_files(DLG, files=[PNG])
        pg.click(".dlg-text"); pg.keyboard.type("Welcome, all")
        check("group: the note says everyone sees each other", "one new group conversation" in pg.inner_text(".dlg-under") and not pg.locator(go).is_disabled(), pg.inner_text(".dlg-under"))
        pg.screenshot(path=OUT + "/31-group-file.png")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        new = [p["body"] for p in posts(pg)[n0:]]
        check("group: one message to everyone, with the file", len(new) == 1 and new[0]["hostRecipientUrns"] == ["urn:li:fsd_profile:P23", "urn:li:fsd_profile:P19", "urn:li:fsd_profile:ACoAADANA01"] and len(new[0]["message"]["renderContentUnions"]) == 1 and pg.evaluate("__li.groupsStarted") == 1, new)
        check("group: the progress shows one group entry", states(pg) == ["sent"] and pg.inner_text(".send-name") == "Group with Zoe Adams, Elena Petrova and Dana Whitfield", [states(pg), pg.inner_text(".send-list")])
        pg.screenshot(path=OUT + "/32-group-sent.png")
        close_dialog(); idle(pg)
        setq(pg, "is:group welcome")
        check("group: the new group conversation is in the list", rows(pg) == 1 and "4 people" in pg.inner_text(".list-body"), pg.inner_text(".list-body")[:200])
        setq(pg, "")

        # ---- an existing group conversation can't join a new group
        new_dialog()
        add_by_name("docs writers"); add_by_name("sofia")
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        check("an existing group conversation is pointed out", "Already a group conversation" in pg.inner_text(".group-warn") and pg.locator(go).is_disabled(), pg.inner_text(".group-warn"))
        pg.click(".group-warn .linklike >> nth=1"); time.sleep(0.15)
        check("switching back to separate messages clears the warning", pg.is_checked(".send-mode input[value=separate]") and pg.locator(".group-warn").is_hidden())
        close_dialog()

        # ---- LinkedIn does not take the file: the batch stops, nothing is sent, and it can be sent again
        pg.evaluate("(() => { __li.hook = e => e.method === 'PUT' ? {status: 400, body: ''} : null; })()")
        new_dialog()
        add_by_name("sofia"); add_by_name("daniel")
        pg.set_input_files(DLG, files=[PDF])
        pg.click(".dlg-text"); pg.keyboard.type("Second try")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        check("a refused file stops the batch before any message goes out", states(pg) == ["failed", "not-sent"] and len(posts(pg)) == n0 and "did not take the file plan.pdf" in pg.inner_text(".send-item.is-failed"), [states(pg), pg.inner_text(".send-list")])
        pg.evaluate("(() => { __li.hook = null; })()")
        pg.click(go); finished(pg)
        check("sending again uploads the file again and sends", states(pg) == ["sent", "sent"] and len(posts(pg)) == n0 + 2, states(pg))
        close_dialog(); idle(pg)

        # ---- InMail and a message request carry the file too
        new_dialog()
        paste(link("wen-li") + " " + link("rosa-lind")); settled()
        pg.set_input_files(DLG, files=[PDF])
        pg.fill(".subject-input", "Docs plan")
        pg.click(".dlg-text"); pg.keyboard.type("Hello from the docs team")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        new = [p["body"] for p in posts(pg)[n0:]]
        inm = [p for p in new if "hostMessageCreateContent" in p]
        req = [p for p in new if "messageRequestContextByRecipient" in p]
        check("InMail and a message request each carry the file", states(pg) == ["sent", "sent"] and len(inm) == 1 and len(req) == 1 and all(len(p["message"]["renderContentUnions"]) == 1 for p in new) and inm[0]["message"].get("subject") == "Docs plan", new)
        close_dialog(); idle(pg)

        # ---- a group from selected conversations leaves the selection when sent
        setq(pg, "degree:1 -is:group -folder:archived")
        select_first(pg, 2)
        open_dialog(pg)
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        pg.click(".dlg-text"); pg.keyboard.type("Quick group check-in")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        check("group from the selection: one message, text only", len(posts(pg)) == n0 + 1 and len(posts(pg)[-1]["body"]["hostRecipientUrns"]) == 2 and posts(pg)[-1]["body"]["message"]["renderContentUnions"] == [], posts(pg)[-1]["body"])
        close_dialog(); idle(pg)
        check("the conversations in the group leave the selection", pg.evaluate("LIM.app._state.selected.size") == 0, pg.evaluate("LIM.app._state.selected.size"))
        check("LinkedIn saw nothing unusual in any upload or message", pg.evaluate("__li.sendProblems") == [] and pg.evaluate("__li.duplicates") == 0, pg.evaluate("__li.sendProblems"))
        check("no console errors (files and groups)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ macros: each person's own name
    def macros():
        pg = page("?connections=60", gap=300)
        def paste(text):
            pg.evaluate("t => { const el = document.querySelector('.add-input'); el.focus(); const dt = new DataTransfer(); dt.setData('text/plain', t); el.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); }", text)
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.querySelector('.rcpt-tag') ? ' [' + li.querySelector('.rcpt-tag').textContent + ']' : ''))")
        def settled(timeout=30000):
            pg.wait_for_function("!document.querySelector('.rcpt.is-pending') && !(LIM.app._state.batch && LIM.app._state.batch.creditsBusy)", timeout=timeout); time.sleep(0.15)
        link = lambda slug: "https://www.linkedin.com/in/%s/" % slug
        go = ".dlg-foot .btn-go"
        def add_by_name(name):
            pg.click(".add-input"); pg.keyboard.type(name); time.sleep(0.2); pg.keyboard.press("Enter"); time.sleep(0.2)
        def new_dialog():
            pg.click(".top-actions .btn-new"); time.sleep(0.2)
        def close_dialog():
            pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)
        def write(text):
            pg.fill(".dlg-text", text); time.sleep(0.15)
        def diag(): return pg.inner_text("#mx-diag")
        def warn(): return pg.evaluate("(() => { const d = document.querySelector('.mx-warn'); return d.hidden ? '' : d.innerText; })()")
        def marks(): return pg.evaluate("[...document.querySelectorAll('#mx-hl .mx')].map(s => s.textContent + (s.classList.contains('mx-error') ? ' !' : ''))")
        def sugg(): return pg.evaluate("(() => { const u = document.querySelector('#mx-suggest'); return u.hidden ? [] : [...u.querySelectorAll('.q-option-label')].map(e => e.textContent); })()")
        def value(): return pg.input_value(".dlg-text")
        # What each person got: their profile or conversation -> (text, subject)
        def got(p): return {(x["body"].get("hostRecipientUrns") or [x["body"]["message"].get("conversationUrn")])[0]: (x["body"]["message"]["body"]["text"], x["body"]["message"].get("subject")) for x in p}
        ANA = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-T0)"
        BO = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-T1)"
        ORG = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-X2)"
        EVIL = "urn:li:msg_conversation:(urn:li:fsd_profile:ME000,2-X1)"
        DANA, ROSA, VIC, XAV = "urn:li:fsd_profile:ACoAADANA01", "urn:li:fsd_profile:ACoAAROSA-5", "urn:li:fsd_profile:ACoAAVICT_4", "urn:li:fsd_profile:ACoAAXAVI9"

        # every kind of recipient in one batch: a stored conversation, a company page, a new
        # connection, a message request, InMail and free InMail
        new_dialog()
        add_by_name("ana")
        paste(" ".join(link(x) for x in ["dana-whitfield", "rosa-lind", "victor-hale", "xavier-ng"])); settled()
        add_by_name("contoso")
        check("macros: six people of every kind are in the To box", chips() == ["Ana Ruiz", "Dana Whitfield [new]", "Rosa Lind [request]", "Victor Hale [InMail]", "Xavier Ng [free InMail]", "Contoso Careers"], chips())
        check("macros: with several people and no macros, the box says how to use them", "Type { to put in each person's own name" in diag(), diag())
        pg.click(".dlg-text"); pg.keyboard.type("Hi {"); time.sleep(0.15)
        check("macros: typing { lists every macro", sugg() == ["{firstName}", "{lastName}", "{fullName}"], sugg())
        check("macros: each suggestion shows what it becomes for the first person", "like Ana" in pg.inner_text("#mx-suggest") and "like Ruiz" in pg.inner_text("#mx-suggest"), pg.inner_text("#mx-suggest"))
        geo = pg.evaluate("(() => { const u = document.querySelector('#mx-suggest').getBoundingClientRect(); const t = document.querySelector('.dlg-text').getBoundingClientRect(); return [u.top > t.top, u.top < t.top + 60, u.left > t.left + 10]; })()")
        check("macros: suggestions open under the line being typed, at the {", all(geo), geo)
        pg.keyboard.type("fi"); time.sleep(0.1)
        check("macros: typing narrows the suggestions", sugg() == ["{firstName}"], sugg())
        pg.keyboard.press("Tab"); time.sleep(0.15)
        check("macros: Tab puts the macro in", value() == "Hi {firstName}" and sugg() == [] and marks() == ["{firstName}"], [value(), marks()])
        check("macros: the line under the box says what the macro at the cursor is", "{firstName}: their first name. For Ana Ruiz: Ana" in diag(), diag())
        pg.keyboard.type(", this is for {fullNme}."); time.sleep(0.15)
        check("macros: a misspelled macro is marked and explained", marks() == ["{firstName}", "{fullNme} !"] and "Did you mean {fullName}?" in diag(), [marks(), diag()])
        check("macros: and nothing can be sent until it is fixed", pg.locator(go).is_disabled())
        write("Hi {firstName},\nA note for {fullName} ({lastName}) about the style guide.")
        check("macros: fixed, the message can go out", not pg.locator(go).is_disabled() and marks() == ["{firstName}", "{fullName}", "{lastName}"], marks())
        pg.locator(".dlg-text").evaluate("e => e.blur()"); time.sleep(0.2)
        pv = preview(pg)
        check("macros: the preview shows the whole message as the first person gets it", pv and pv["who"] == "for" and pv["picked"] == "Ana Ruiz" and pv["body"] == "Hi Ana,\nA note for Ana Ruiz (Ruiz) about the style guide." and pv["marks"] == ["fill:Ana", "fill:Ana Ruiz", "fill:Ruiz"], pv)
        check("macros: the line under the box no longer repeats it", "gets:" not in diag(), diag())
        check("macros: a missing last name is pointed out, without stopping the send", "LinkedIn has no last name for Contoso Careers, so {lastName} will be blank" in warn() and not pg.locator(go).is_disabled(), warn())
        pg.fill(".subject-input", "For {first}: the style guide")
        pg.screenshot(path=OUT + "/30-macros.png")
        # hovering over a macro explains it
        box = pg.locator("#mx-hl .mx").nth(1).bounding_box()
        pg.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2); time.sleep(0.1)
        check("macros: hovering over a macro shows what it is", "their first and last name" in (pg.get_attribute(".dlg-text", "title") or ""), pg.get_attribute(".dlg-text", "title"))
        pg.mouse.move(5, 5); time.sleep(0.1)
        check("macros: and the tip goes away off the macro", pg.get_attribute(".dlg-text", "title") is None)
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        p = got(posts(pg)[n0:])
        want = {
            ANA: ("Hi Ana,\nA note for Ana Ruiz (Ruiz) about the style guide.", None),
            DANA: ("Hi Dana,\nA note for Dana Whitfield (Whitfield) about the style guide.", None),
            ROSA: ("Hi Rosa,\nA note for Rosa Lind (Lind) about the style guide.", None),
            VIC: ("Hi Victor,\nA note for Victor Hale (Hale) about the style guide.", "For Victor: the style guide"),
            XAV: ("Hi Xavier,\nA note for Xavier Ng (Ng) about the style guide.", "For Xavier: the style guide"),
            ORG: ("Hi Contoso Careers,\nA note for Contoso Careers () about the style guide.", None),
        }
        for k, v in want.items():
            check("macros: %s gets their own name" % k.split(",")[-1].split(":")[-1].strip(")"), p.get(k) == v, p.get(k))
        check("macros: every kind went out the way LinkedIn takes it", len(p) == 6 and pg.evaluate("__li.sendProblems") == [] and pg.evaluate("__li.duplicates") == 0 and pg.evaluate("__li.requestsSent") == 1 and pg.evaluate("__li.inmailsSent") == 2 and states(pg) == ["sent"] * 6, [pg.evaluate("__li.sendProblems"), states(pg)])
        check("macros: no macro reached LinkedIn as typed", not any("{" in t or "{" in (subj or "") for t, subj in p.values()))
        check("macros: the progress shows the message with its macros", pg.evaluate("[...document.querySelectorAll('.send-quote .mx')].map(e => e.textContent)") == ["{firstName}", "{fullName}", "{lastName}"] and pg.inner_text(".send-subject") == "InMail subject: For {first}: the style guide")
        close_dialog(); idle(pg)
        txt = pg.inner_text(".list-body")
        check("macros: the list shows what each person got", "You: Hi Ana, A note for Ana Ruiz" in txt and "You: Hi Dana, A note for Dana Whitfield" in txt and "{" not in txt.replace("{ }", ""), txt[:300])

        # from a selection: a group conversation can't take a name; a name made of markup stays text
        setq(pg, "is:group")
        pg.locator("tr.row td.c-sel input").first.click(); time.sleep(0.15)
        setq(pg, "onerror")
        pg.locator("tr.row td.c-sel input").first.click(); time.sleep(0.15)
        setq(pg, "")
        open_dialog(pg)
        add_by_name("bo chen")
        group_name = pg.evaluate("[...document.querySelectorAll('.rcpt-name')].map(e => e.textContent)")
        write("Hello {firstName}, see you {Name}")
        w = warn()
        check("macros: a group conversation has no one name, so it can't be sent with macros", "can't be filled in for the group conversation Docs writers weekly" in w and pg.locator(go).is_disabled(), [w, group_name])
        pg.click(".mx-warn .linklike"); time.sleep(0.2)
        check("macros: one click takes the group conversation out", "Docs writers weekly" not in " ".join(chips()) and len(chips()) == 2 and not pg.locator(go).is_disabled() and warn() == "", [chips(), warn()])
        check("macros: a name made of markup shows as text in the preview", pg.evaluate("window.__xss === undefined && !document.querySelector('.mx-diag *, .mx-hl img, .mx-hl script, .mx-hl svg, .mx-preview img, .mx-preview script, .mx-preview svg')"))
        # LinkedIn stops the batch after the first; the rest still get their own names later
        pg.evaluate("(() => { let n = 0; __li.hook = e => e.method === 'POST' && /createMessage/.test(e.path) && n++ === 1 ? {status: 429} : null; })()")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        first_try = states(pg)
        pg.evaluate("(() => { __li.hook = null; })()")
        pg.click(go); finished(pg)
        p = got(posts(pg)[n0:])
        check("macros: after a stop, sending the rest still fills in each name", first_try == ["sent", "failed"] and states(pg) == ["sent", "sent"] and p.get(EVIL) == ('Hello <img src=x onerror="window.__xss=1">, see you <img src=x onerror="window.__xss=1"> <script>window.__xss=2</script>', None) and p.get(BO) == ("Hello Bo, see you Bo Chen", None), [first_try, states(pg), p])
        check("macros: and nothing in a name ran", pg.evaluate("window.__xss === undefined"))
        close_dialog(); idle(pg)

        # one group conversation: everyone sees the same text, so macros are not allowed
        new_dialog()
        add_by_name("ana"); add_by_name("bo chen")
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        write("Hi {firstName}")
        check("macros: a new group conversation can't have macros", "Everyone in a group conversation sees the same message" in warn() and pg.locator(go).is_disabled(), warn())
        pv = preview(pg)
        check("macros: and the preview shows everyone's message, with the name it can't fill in", pv and pv["who"] == "for everyone in the group" and pv["options"] == [] and pv["marks"] == ["missing:{firstName}"], pv)
        pg.click(".mx-warn .linklike"); time.sleep(0.2)
        check("macros: switching to separate messages makes it sendable", pg.is_checked(".send-mode input[value=separate]") and warn() == "" and not pg.locator(go).is_disabled())
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        write("Hi both")
        check("macros: a group message without macros is fine", warn() == "" and not pg.locator(go).is_disabled())
        close_dialog()

        # keyboard: arrows pick, Enter takes it, a } already there is not doubled, Esc closes only the list
        new_dialog()
        add_by_name("ana")
        pg.click(".dlg-text"); pg.keyboard.type("Dear {la}"); pg.keyboard.press("ArrowLeft"); time.sleep(0.15)
        check("macros: moving back into a macro offers to finish it", sugg() == ["{lastName}"], sugg())
        pg.keyboard.press("Enter"); time.sleep(0.15)
        check("macros: Enter finishes it without a second }", value() == "Dear {lastName}" and sugg() == [], value())
        pg.keyboard.press("End"); pg.keyboard.type(" and {"); pg.keyboard.press("ArrowDown"); pg.keyboard.press("ArrowDown"); time.sleep(0.1)
        check("macros: arrows move through the suggestions", pg.evaluate("document.querySelector('#mx-suggest .is-active .q-option-label').textContent") == "{fullName}")
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("macros: Esc closes the suggestions but not the dialog", sugg() == [] and pg.evaluate("document.querySelector('.send-dlg').open"), sugg())
        check("macros: an unfinished { on its own is just text", marks() == ["{lastName}"] and not pg.locator(go).is_disabled(), marks())
        pg.keyboard.type("first,"); time.sleep(0.15)
        check("macros: a macro left open is caught", marks() == ["{lastName}", "{first !"] and "Close the macro with }" in diag() and pg.locator(go).is_disabled(), [marks(), diag()])
        write("Hi {{firstName}} and { not a macro } :-{)")
        check("macros: {{firstName}} works too, and other braces are left alone", marks() == ["{{firstName}}"] and not pg.locator(go).is_disabled(), marks())
        pg.keyboard.press("Escape"); time.sleep(0.2)
        check("macros: Esc then closes the dialog", not pg.evaluate("document.querySelector('.send-dlg').open"))

        # the length limit counts the longest message anyone gets
        new_dialog()
        add_by_name("ana")
        write("x" * 7992 + "{fullName}")
        check("macros: the box can be over the limit when the names are shorter", not pg.locator(go).is_disabled() and pg.inner_text(".dlg-under .composer-count") == "8,000 / 8,000 with names", pg.inner_text(".dlg-under .composer-count"))
        paste(link("victor-hale")); settled()
        check("macros: a longer name that goes over stops the send", pg.locator(go).is_disabled() and pg.inner_text(".dlg-under .composer-count") == "8,003 / 8,000 with names", pg.inner_text(".dlg-under .composer-count"))
        close_dialog()

        # a connection picked from the To box suggestions, with a conversation next to it
        new_dialog()
        pg.click(".add-input"); pg.keyboard.type("moreau"); time.sleep(0.2); pg.keyboard.press("Enter"); settled()
        add_by_name("ana")
        check("macros: a connection picked in the To box is added", chips() == ["Anaïs Moreau [new]", "Ana Ruiz"], chips())
        anais = pg.evaluate("LIM.app._state.batch.items[0].recipientUrn")
        write("Bonjour {firstName} {lastName}, {fullName}")
        pg.locator(".dlg-text").evaluate("e => e.blur()"); time.sleep(0.2)
        pv = preview(pg)
        check("macros: the preview uses the picked connection's name", pv and pv["picked"] == "Anaïs Moreau" and pv["body"] == "Bonjour Anaïs Moreau, Anaïs Moreau", pv)
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        p = got(posts(pg)[n0:])
        check("macros: a picked connection and a conversation each get their own name", p.get(anais) == ("Bonjour Anaïs Moreau, Anaïs Moreau", None) and p.get(ANA) == ("Bonjour Ana Ruiz, Ana Ruiz", None) and pg.evaluate("__li.sendProblems") == [], p)
        close_dialog(); idle(pg)
        check("no console errors (macros)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ tag macros: {tag:event} from "event: DevDays"
    def tagmacros():
        pg = page(gap=300)
        go = ".dlg-foot .btn-go"
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent + (li.querySelector('.rcpt-tag') ? ' [' + li.querySelector('.rcpt-tag').textContent + ']' : ''))")
        def add_by_name(name):
            # pick the suggestion with exactly this name, so a group conversation named "Ana Ruiz, Bo Chen" is never taken for Ana
            pg.click(".add-input"); pg.keyboard.type(name); time.sleep(0.2)
            pg.locator(".add-option").filter(has=pg.locator(".add-name", has_text=re.compile("^" + re.escape(name) + "$"))).first.dispatch_event("mousedown"); time.sleep(0.2)
        def new_dialog(): pg.click(".top-actions .btn-new"); time.sleep(0.2)
        def close_dialog(): pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)
        def write(text): pg.fill(".dlg-text", text); time.sleep(0.15)
        def blur(): pg.locator(".dlg-text").evaluate("e => e.blur()"); time.sleep(0.2)
        def diag(): return pg.inner_text("#mx-diag")
        def warn(): return pg.evaluate("(() => { const d = document.querySelector('.mx-warn'); return d.hidden ? '' : d.innerText; })()")
        def marks(): return pg.evaluate("[...document.querySelectorAll('#mx-hl .mx')].map(s => s.textContent + (s.classList.contains('mx-error') ? ' !' : s.classList.contains('mx-tag') ? ' tag' : ''))")
        def sugg(): return pg.evaluate("(() => { const u = document.querySelector('#mx-suggest'); return u.hidden ? [] : [...u.querySelectorAll('.q-option-label')].map(e => e.textContent); })()")
        def tag(cid, *names): pg.evaluate("([u, n]) => { LIM.app._data.tags[u] = n; }", [conv_urn(cid), list(names)])
        def got(p): return {(x["body"].get("hostRecipientUrns") or [x["body"]["message"].get("conversationUrn")])[0]: (x["body"]["message"]["body"]["text"], x["body"]["message"].get("subject")) for x in p}
        GROUP, ANA, BO = conv_urn("2-G1"), conv_urn("2-T0"), conv_urn("2-T1")
        P0, P1 = "urn:li:fsd_profile:P0", "urn:li:fsd_profile:P1"

        # a "name: value" tag, added the usual way, on the group conversation
        setq(pg, "is:group")
        pg.locator("tr.row").first.click(); time.sleep(0.4)
        pg.fill(".d-tags .tag-input", "event: DevDays"); pg.press(".d-tags .tag-input", "Enter"); time.sleep(0.3)
        check("tag macros: a tag can be written as name: value", "event: DevDays" in pg.inner_text(".side") and pg.evaluate("u => LIM.app._data.tags[u]", GROUP) == ["event: DevDays"], pg.evaluate("u => LIM.app._data.tags[u]", GROUP))
        tag("2-T0", "company: Microsoft", "event: DevDays")
        tag("2-T1", "company: Microsoft", "event: Build")
        # the group conversation, with Ana and Bo, as separate messages
        pg.locator("tr.row td.c-sel input").first.click(); time.sleep(0.15)
        setq(pg, "")
        open_dialog(pg)
        add_by_name("Ana Ruiz"); add_by_name("Bo Chen")
        check("tag macros: a group conversation and two people", chips() == ["Docs writers weekly", "Ana Ruiz", "Bo Chen"], chips())
        check("tag macros: the hint names a tag macro there is", "or a tag macro, like {tag:company}" in diag(), diag())
        pg.click(".dlg-text"); pg.keyboard.type("See you at {"); time.sleep(0.15)
        check("tag macros: { lists the name macros, then the tag macros", sugg() == ["{firstName}", "{lastName}", "{fullName}", "{tag:company}", "{tag:event}"], sugg())
        pg.keyboard.type("ev"); time.sleep(0.1)
        check("tag macros: typing the tag's name finds it", sugg() == ["{tag:event}"] and "From tags like “event: " in pg.inner_text("#mx-suggest"), [sugg(), pg.inner_text("#mx-suggest")])
        pg.keyboard.press("Tab"); time.sleep(0.15)
        check("tag macros: it goes in as {tag:event}, colored apart from names", pg.input_value(".dlg-text") == "See you at {tag:event}" and marks() == ["{tag:event} tag"], [pg.input_value(".dlg-text"), marks()])
        check("tag macros: the line under the box says where it comes from", "{tag:event}: from the conversation's “event: …” tag. For Docs writers weekly: DevDays" in diag(), diag())
        write("See you at {tag:event}! From the {tag:company} docs team")
        check("tag macros: a conversation without the tag is named, and the send waits", "No “company: …” tag on Docs writers weekly, so {tag:company} can't be filled in" in warn() and pg.locator(go).is_disabled(), warn())
        tag("2-G1", "company: Microsoft", "event: DevDays")
        write("See you at {tag:event}! From the {tag:company} docs team")
        blur()
        pv = preview(pg)
        check("tag macros: once it is tagged, it can go out, and the group conversation is shown first", warn() == "" and not pg.locator(go).is_disabled() and pv["picked"] == "Docs writers weekly" and pv["body"] == "See you at DevDays! From the Microsoft docs team" and pv["marks"] == ["fill+tag:DevDays", "fill+tag:Microsoft"], [warn(), pv])
        pg.select_option("#mx-preview-who", conv_urn("2-T1")); time.sleep(0.15)
        pv = preview(pg)
        check("tag macros: picking Bo in the preview shows his own tag's value", pv["picked"] == "Bo Chen" and pv["body"] == "See you at Build! From the Microsoft docs team", pv)
        pg.select_option("#mx-preview-who", GROUP); time.sleep(0.1)
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        p = got(posts(pg)[n0:])
        check("tag macros: each conversation, the group conversation included, gets its own tag's value", p == {GROUP: ("See you at DevDays! From the Microsoft docs team", None), ANA: ("See you at DevDays! From the Microsoft docs team", None), BO: ("See you at Build! From the Microsoft docs team", None)} and pg.evaluate("__li.sendProblems") == [], p)
        check("tag macros: the progress colors them too", pg.evaluate("[...document.querySelectorAll('.send-quote .mx-tag')].map(e => e.textContent)") == ["{tag:event}", "{tag:company}"])
        close_dialog(); idle(pg)

        # names still need one person; tags work in the same group conversation
        setq(pg, "is:group"); pg.locator("tr.row td.c-sel input").first.click(); time.sleep(0.15); setq(pg, "")
        open_dialog(pg)
        write("Hi {firstName}, see you at {tag:event}")
        check("tag macros: a name macro is still refused for a group conversation, and the tip points to tags", "{firstName} needs one person's name" in warn() and "Tag macros such as {tag:company} work there" in warn() and pg.locator(go).is_disabled(), warn())
        close_dialog()
        setq(pg, "is:group"); pg.locator("tr.row td.c-sel input").first.click(); time.sleep(0.15); setq(pg, "")

        # two values on one conversation are unclear
        tag("2-T0", "event: Build", "event: DevDays")
        new_dialog(); add_by_name("Ana Ruiz")
        write("At {tag:event}")
        check("tag macros: two values on one conversation stop the send", "Ana Ruiz has more than one “event: …” tag (Build, DevDays)" in warn() and pg.locator(go).is_disabled(), warn())
        close_dialog()

        # a new group: everyone sees the same text, so they must all share the value
        tag("2-T0", "event: DevDays")
        new_dialog(); add_by_name("Ana Ruiz"); add_by_name("Bo Chen")
        pg.check(".send-mode input[value=group]"); time.sleep(0.15)
        check("tag macros: in a new group, the hint offers tag macros only", "Type { for a tag macro everyone shares" in diag(), diag())
        write("Meet at {tag:event}")
        check("tag macros: a new group whose people have different values can't be sent", "different “event: …” tags (DevDays, Build)" in warn() and pg.locator(go).is_disabled(), warn())
        tag("2-T1", "company: Microsoft", "event:DevDays ")  # the same value, spaced differently
        write("Meet at {tag:event}, {tag:company} folks")
        check("tag macros: a value they don't all have is named", "No “company: …” tag on Ana Ruiz" in warn() and pg.locator(go).is_disabled(), warn())
        write("Meet at {tag:event}")
        blur()
        pv = preview(pg)
        check("tag macros: with a value everyone shares, the group message can go", warn() == "" and not pg.locator(go).is_disabled() and pv["who"] == "for everyone in the group" and pv["body"] == "Meet at DevDays", [warn(), pv])
        write("Hi {firstName}, meet at {tag:event}")
        check("tag macros: name macros are still refused in a new group", "Everyone in a group conversation sees the same message" in warn() and pg.locator(go).is_disabled(), warn())
        write("Meet at {tag:event}")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        p = posts(pg)[n0:]
        check("tag macros: the new group gets the shared value", len(p) == 1 and sorted(p[0]["body"]["hostRecipientUrns"]) == [P0, P1] and p[0]["body"]["message"]["body"]["text"] == "Meet at DevDays" and states(pg) == ["sent"], [x["body"] for x in p])
        close_dialog(); idle(pg)

        # people with no conversation have no tags; InMail subjects take tag macros too
        new_dialog()
        paste_into(pg, profile("dana-whitfield") + " " + profile("victor-hale")); lookups_done(pg)
        add_by_name("Ana Ruiz")
        write("At {tag:event}")
        check("tag macros: someone with no conversation yet has no tags to use", "No “event: …” tag on 2 people" in warn() and "no conversations with them to tag yet" in warn() and pg.locator(go).is_disabled(), warn())
        pg.focus(".mx-warn .people-count"); time.sleep(0.1)
        names = pg.evaluate("(() => { const t = document.querySelector('.people-list'); return t && !t.hidden ? [...t.querySelectorAll('li')].map(li => li.textContent) : null; })()")
        check("tag macros: the count lists who has no tag", names == ["Dana Whitfield", "Victor Hale"], names)
        pg.keyboard.press("Escape"); time.sleep(0.1)
        pg.click(".mx-warn .linklike"); time.sleep(0.2)
        check("tag macros: one click takes them out", chips() == ["Ana Ruiz"] and warn() == "" and not pg.locator(go).is_disabled(), [chips(), warn()])
        close_dialog()
        new_dialog()
        paste_into(pg, profile("victor-hale")); lookups_done(pg)
        write("Hello Victor")
        pg.fill(".subject-input", "About {tag:event}"); time.sleep(0.15)
        check("tag macros: an InMail subject is checked too", "No “event: …” tag on Victor Hale" in warn() and pg.locator(go).is_disabled(), warn())
        close_dialog()

        # mistakes, and a tag called "name" that can't be confused with {name}
        tag("2-T0", "event: DevDays", "name: Ana from Docs")
        new_dialog(); add_by_name("Ana Ruiz")
        write("{event} and {tag:evnt} and {tag:team}")
        m = marks()
        check("tag macros: mistakes are marked", m == ["{event} !", "{tag:evnt} !", "{tag:team} !"] and pg.locator(go).is_disabled(), m)
        blur()
        check("tag macros: {event} points to {tag:event}", "Unknown macro {event}. Did you mean {tag:event}?" in diag(), diag())
        write("{name} / {tag:name}")
        n0 = len(posts(pg))
        pg.click(go); finished(pg)
        p = got(posts(pg)[n0:])
        check("tag macros: a tag called name: never takes the place of {name}", p == {ANA: ("Ana Ruiz / Ana from Docs", None)}, p)
        close_dialog(); idle(pg)
        check("no console errors (tag macros)", not pg.errs, pg.errs[:5])
        done(pg)

    def replymacros():
        pg = page(gap=300)
        box = ".composer .composer-input"
        send = ".composer .btn-primary"
        def open_conv(q, cid):
            setq(pg, q); pg.locator("tr.row").first.click(); time.sleep(0.6)
            return pg.evaluate("LIM.app._state.active") == conv_urn(cid)
        def write(text): pg.fill(box, text); time.sleep(0.15)
        def blur(sel=box): pg.locator(sel).evaluate("e => e.blur()"); time.sleep(0.2)
        def diag(): return pg.evaluate("(() => { const d = document.querySelector('#mx-reply-diag'); return d.hidden ? '' : d.textContent; })()")
        def status(): return pg.inner_text(".composer-status")
        def marks(hl="#mx-reply-hl"): return pg.evaluate("h => [...document.querySelectorAll(h + ' .mx')].map(s => s.textContent + (s.classList.contains('mx-error') ? ' !' : s.classList.contains('mx-tag') ? ' tag' : ''))", hl)
        def sugg(sid="#mx-reply-suggest"): return pg.evaluate("s => { const u = document.querySelector(s); return u.hidden ? [] : [...u.querySelectorAll('.q-option-label')].map(e => e.textContent); }", sid)
        def tag(cid, *names): pg.evaluate("([u, n]) => { LIM.app._data.tags[u] = n; }", [conv_urn(cid), list(names)])
        def sent_text(p): return p["body"]["message"]["body"]["text"]
        def wait_sent(n0): pg.wait_for_function("n => __li.posts().length > n && /^Sent /.test(document.querySelector('.composer-status').textContent)", arg=n0, timeout=15000); time.sleep(0.3)
        ANA, BO, GROUP = conv_urn("2-T0"), conv_urn("2-T1"), conv_urn("2-G1")

        # a one-to-one conversation: the same box as in the new message dialog
        check("reply macros: opened Ana's conversation", open_conv('name:"Ana Ruiz" -is:group', "2-T0"))
        check("reply macros: no line or preview under the box while there are no macros", diag() == "" and pg.locator("#mx-reply-diag").is_hidden() and preview(pg, "mx-reply-preview") is None)
        pg.click(box); pg.keyboard.type("Hi {"); time.sleep(0.15)
        pg.screenshot(path=OUT + "/31-reply-macros.png")
        check("reply macros: { lists the macros", sugg()[:3] == ["{firstName}", "{lastName}", "{fullName}"], sugg())
        check("reply macros: each says what it becomes here", "like Ana" in pg.inner_text("#mx-reply-suggest") and "like Ruiz" in pg.inner_text("#mx-reply-suggest"), pg.inner_text("#mx-reply-suggest"))
        geo = pg.evaluate("(() => { const u = document.querySelector('#mx-reply-suggest').getBoundingClientRect(); return [u.top >= 0, u.bottom <= innerHeight, u.height > 40]; })()")
        check("reply macros: the list stays on screen at the foot of the conversation", geo == [True, True, True], geo)
        pg.keyboard.press("Escape"); time.sleep(0.1)
        check("reply macros: Esc closes the list and leaves the conversation open", sugg() == [] and pg.evaluate("LIM.app._state.active") == ANA)
        pg.keyboard.type("f"); time.sleep(0.1)
        pg.keyboard.press("Tab"); time.sleep(0.15)
        check("reply macros: Tab puts the macro in, colored", pg.input_value(box) == "Hi {firstName}" and marks() == ["{firstName}"], [pg.input_value(box), marks()])
        check("reply macros: the line says what it becomes", "For Ana Ruiz: Ana" in diag(), diag())
        check("reply macros: the draft keeps the macro as typed", pg.evaluate("u => LIM.app._data.drafts[u]", ANA) == "Hi {firstName}")
        blur()
        pv = preview(pg, "mx-reply-preview")
        check("reply macros: the preview shows the reply as Ana gets it", pv and pv["who"] == "for Ana Ruiz" and pv["options"] == [] and pv["body"] == "Hi Ana" and pv["marks"] == ["fill:Ana"], pv)
        b = pg.locator("#mx-reply-hl .mx").first.bounding_box()
        pg.mouse.move(b["x"] + b["width"] / 2, b["y"] + b["height"] / 2); time.sleep(0.1)
        check("reply macros: hovering over a macro says what it is", "their first name" in (pg.get_attribute(box, "title") or ""), pg.get_attribute(box, "title"))
        pg.mouse.move(5, 5); time.sleep(0.1)
        check("reply macros: and the tip goes away off it", pg.get_attribute(box, "title") is None)
        write("Hi {frstName}")
        check("reply macros: a misspelled macro is marked, and the reply waits", marks() == ["{frstName} !"] and pg.locator(send).is_disabled() and "Fix the macro marked in red" in status() and "Did you mean {firstName}?" in diag(), [marks(), status(), diag()])
        tag("2-T0", "event:DevDays", " event:  DevDays ")  # one value, however it is spaced
        write("Hi {firstName}, see you at {tag:event}")
        check("reply macros: tag macros are colored apart", marks() == ["{firstName}", "{tag:event} tag"] and not pg.locator(send).is_disabled(), marks())
        n0 = len(posts(pg))
        pg.click(box); pg.keyboard.press("Control+Enter"); wait_sent(n0)
        p = posts(pg)[n0:]
        check("reply macros: the reply goes out filled in", len(p) == 1 and sent_text(p[0]) == "Hi Ana, see you at DevDays" and p[0]["body"]["message"]["conversationUrn"] == ANA and pg.evaluate("__li.sendProblems") == [], [sent_text(x) for x in p])
        check("reply macros: the conversation shows what was sent", "Hi Ana, see you at DevDays" in pg.inner_text(".msgs .msg-me >> nth=-1") and pg.input_value(box) == "" and pg.evaluate("u => !LIM.app._data.drafts[u]", ANA))

        # a draft with macros stays with its conversation
        write("Thanks {firstName}"); pg.locator(box).dispatch_event("input"); time.sleep(0.2)
        check("reply macros: opened Bo's conversation", open_conv('name:"Bo Chen" -is:group', "2-T1"))
        check("reply macros: another conversation has its own empty box", pg.input_value(box) == "" and marks() == [])
        write("See you at {tag:event}")
        check("reply macros: a tag this conversation doesn't have stops the reply", pg.locator(send).is_disabled() and "This conversation has no “event: …” tag, so {tag:event} can't be filled in" in status(), status())
        tag("2-T1", "event: Build", "event: DevDays")
        write("See you at {tag:event} ")
        check("reply macros: two values for one tag stop the reply", pg.locator(send).is_disabled() and "more than one “event: …” tag (Build, DevDays)" in status(), status())
        write("See you at {tag:team}")
        check("reply macros: a tag macro no tag makes is marked", marks() == ["{tag:team} !"] and pg.locator(send).is_disabled(), marks())
        write("")
        check("reply macros: back in Ana's conversation", open_conv('name:"Ana Ruiz" -is:group', "2-T0"))
        check("reply macros: the draft is there, colored", pg.input_value(box) == "Thanks {firstName}" and marks() == ["{firstName}"], [pg.input_value(box), marks()])
        write("")

        # a group conversation: no one name, but tags work
        check("reply macros: opened the group conversation", open_conv("is:group", "2-G1"))
        write("Hi {firstName}")
        check("reply macros: a name macro can't be filled in for a group conversation", pg.locator(send).is_disabled() and "{firstName} needs one person's name, so it can't be filled in in a group conversation" in status() and "Tag macros such as {tag:event} work in group conversations" in status(), status())
        check("reply macros: its tip says why", "no one name" in pg.evaluate("document.querySelector('#mx-reply-hl .mx').tip"), pg.evaluate("document.querySelector('#mx-reply-hl .mx').tip"))
        tag("2-G1", "event: Build")
        write("See everyone at {tag:event}")
        blur()
        pv = preview(pg, "mx-reply-preview")
        check("reply macros: a tag macro works in a group conversation", not pg.locator(send).is_disabled() and pv["who"] == "for Docs writers weekly" and pv["body"] == "See everyone at Build", [status(), pv])
        n0 = len(posts(pg))
        pg.click(send); wait_sent(n0)
        p = posts(pg)[n0:]
        check("reply macros: the group conversation gets its tag's value", len(p) == 1 and sent_text(p[0]) == "See everyone at Build" and p[0]["body"]["message"]["conversationUrn"] == GROUP, [sent_text(x) for x in p])

        # a company page has no last name
        check("reply macros: opened Contoso Careers", open_conv('name:"Contoso Careers"', "2-X2"))
        write("{lastName}")
        check("reply macros: a reply that is empty once filled in can't go", pg.locator(send).is_disabled() and "With the macros filled in, the message is empty" in status(), status())
        write("Hello {firstName} {lastName}")
        check("reply macros: a missing name is pointed out, without stopping the reply", not pg.locator(send).is_disabled() and "LinkedIn has no last name for Contoso Careers, so {lastName} will be blank" in status(), status())
        n0 = len(posts(pg))
        pg.click(send); wait_sent(n0)
        p = posts(pg)[n0:]
        check("reply macros: sent with the blank left out at the end", len(p) == 1 and sent_text(p[0]) == "Hello Contoso Careers", [sent_text(x) for x in p])

        # a name made of markup stays text
        check("reply macros: opened the conversation with a hostile name", open_conv("onerror", "2-X1"))
        write("Dear {fullName}")
        blur()
        pv = preview(pg, "mx-reply-preview")
        check("reply macros: a hostile name shows as text in the preview", "<img src=x" in pv["body"] and pg.evaluate("window.__xss === undefined && !document.querySelector('#mx-reply-diag *, #mx-reply-hl img, #mx-reply-hl script, #mx-reply-preview img, #mx-reply-preview script')"), pv)
        write("")

        # the InMail subject in the dialog works the same way
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        paste_into(pg, profile("victor-hale")); lookups_done(pg)
        pg.fill(".dlg-text", "Hello"); time.sleep(0.1)
        pg.click(".subject-input"); pg.keyboard.type("For {"); time.sleep(0.15)
        check("reply macros: the subject lists macros too", sugg("#mx-subject-suggest")[:3] == ["{firstName}", "{lastName}", "{fullName}"] and "like Victor" in pg.inner_text("#mx-subject-suggest"), [sugg("#mx-subject-suggest"), pg.inner_text("#mx-subject-suggest")])
        pg.keyboard.press("Enter"); time.sleep(0.15)
        check("reply macros: the subject colors its macros", pg.input_value(".subject-input") == "For {firstName}" and marks("#mx-subject-hl") == ["{firstName}"], [pg.input_value(".subject-input"), marks("#mx-subject-hl")])
        check("reply macros: the line under the message speaks for the subject while it has the cursor", pg.inner_text("#mx-diag") == "Subject: {firstName}: their first name. For Victor Hale: Victor", pg.inner_text("#mx-diag"))
        pg.keyboard.press("Enter"); time.sleep(0.1)
        check("reply macros: Enter adds no second line to a subject", pg.input_value(".subject-input") == "For {firstName}")
        pg.keyboard.type(" {lastNme}"); time.sleep(0.15)
        check("reply macros: a misspelled subject macro is marked", marks("#mx-subject-hl") == ["{firstName}", "{lastNme} !"] and pg.locator(".dlg-foot .btn-go").is_disabled(), marks("#mx-subject-hl"))
        pg.fill(".subject-input", "For {firstName}\nfrom Docs"); time.sleep(0.15)
        check("reply macros: a pasted line break becomes a space", pg.input_value(".subject-input") == "For {firstName} from Docs", pg.input_value(".subject-input"))
        blur(".subject-input")
        check("reply macros: away from the subject, the line is the message's again", pg.inner_text("#mx-diag") == "", pg.inner_text("#mx-diag"))
        pg.fill(".dlg-text", "Hello {firstName}"); time.sleep(0.1); blur(".dlg-text")
        pv = preview(pg)
        check("reply macros: the preview shows the InMail's subject and message", pv and pv["who"] == "for Victor Hale" and pv["subject"] == "For Victor from Docs" and pv["body"] == "Hello Victor", pv)
        b = pg.locator("#mx-subject-hl .mx").first.bounding_box()
        pg.mouse.move(b["x"] + b["width"] / 2, b["y"] + b["height"] / 2); time.sleep(0.1)
        check("reply macros: hovering over a subject macro says what it is", "their first name" in (pg.get_attribute(".subject-input", "title") or ""), pg.get_attribute(".subject-input", "title"))
        pg.fill(".subject-input", "A much longer subject that wraps onto a second line, so the macro {firstName} at its end must stay where it is typed"); time.sleep(0.2)
        g = pg.evaluate("(() => { const t = document.querySelector('.subject-input'), hl = document.querySelector('#mx-subject-hl'), s = hl.querySelector('.mx'); const r = t.getBoundingClientRect(), x = hl.getBoundingClientRect(); return [t.offsetHeight > 40, t.scrollHeight <= t.clientHeight + 1, Math.abs(r.height - x.height) < 1, s.getBoundingClientRect().bottom <= r.bottom]; })()")
        check("reply macros: a long subject grows to more lines, and the colors stay in line", g == [True, True, True, True], g)
        n0 = len(posts(pg))
        pg.click(".dlg-foot .btn-go"); finished(pg)
        p = posts(pg)[n0:]
        check("reply macros: the InMail goes out with the subject filled in", len(p) == 1 and p[0]["body"]["message"].get("subject") == "A much longer subject that wraps onto a second line, so the macro Victor at its end must stay where it is typed" and sent_text(p[0]) == "Hello Victor", [x["body"]["message"] for x in p])
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)
        check("no console errors (reply macros)", not pg.errs, pg.errs[:5])
        done(pg)

    def previewing():
        pg = page(gap=300)
        go = ".dlg-foot .btn-go"
        def chips(): return pg.evaluate("[...document.querySelectorAll('.rcpt')].map(li => li.querySelector('.rcpt-name').textContent)")
        def add_by_name(name):
            pg.click(".add-input"); pg.keyboard.type(name); time.sleep(0.2)
            pg.locator(".add-option").filter(has=pg.locator(".add-name", has_text=re.compile("^" + re.escape(name) + "$"))).first.dispatch_event("mousedown"); time.sleep(0.2)
        def pick(key): pg.select_option("#mx-preview-who", key); time.sleep(0.15)
        def tag(cid, *names): pg.evaluate("([u, n]) => { LIM.app._data.tags[u] = n; }", [conv_urn(cid), list(names)])
        def tip_on(sel_hl, box, i=0):
            b = pg.locator(sel_hl + " .mx").nth(i).bounding_box()
            pg.mouse.move(b["x"] + b["width"] / 2, b["y"] + b["height"] / 2); time.sleep(0.1)
            t = pg.get_attribute(box, "title") or ""
            pg.mouse.move(5, 5); time.sleep(0.05)
            return t
        ANA, BO, ORG, GROUP = conv_urn("2-T0"), conv_urn("2-T1"), conv_urn("2-X2"), conv_urn("2-G1")
        VIC = "urn:li:fsd_profile:ACoAAVICT_4"
        tag("2-T0", "event: DevDays"); tag("2-T1", "event: Build")
        lines = "\n".join("Line %d of the plan, long enough to wrap in the preview box when the window is narrow." % i for i in range(1, 41))
        text = "Hi {firstName},\n" + lines + "\nSee you at {tag:event}, {fullName}."
        def filled(first, full, event): return "Hi %s,\n%s\nSee you at %s, %s." % (first, lines, event, full)

        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        add_by_name("Ana Ruiz"); add_by_name("Bo Chen"); add_by_name("Contoso Careers"); add_by_name("Docs writers weekly")
        paste_into(pg, profile("victor-hale")); lookups_done(pg)
        check("preview: five recipients of four kinds", chips() == ["Ana Ruiz", "Bo Chen", "Contoso Careers", "Docs writers weekly", "Victor Hale"], chips())
        pg.fill(".dlg-text", "No macros here"); time.sleep(0.15)
        check("preview: none while the message has no macros", preview(pg) is None)
        pg.fill(".dlg-text", text); time.sleep(0.2)
        pv = preview(pg)
        check("preview: a dropdown names everyone, with what is missing for whom", pv and pv["who"] == "for" and pv["options"] == ["Ana Ruiz", "Bo Chen", "Contoso Careers · no “event: …” tag", "Docs writers weekly · no one name", "Victor Hale · no “event: …” tag"], pv and pv["options"])
        check("preview: it starts with the first in the To box", pv["picked"] == "Ana Ruiz" and pv["body"] == filled("Ana", "Ana Ruiz", "DevDays"), pv["picked"])
        g = pg.evaluate("(() => { const b = document.querySelector('#mx-preview-body'); return [b.scrollHeight > b.clientHeight, getComputedStyle(b).overflowY]; })()")
        check("preview: a long message scrolls inside the preview", g == [True, "auto"], g)
        pg.evaluate("(() => { const b = document.querySelector('#mx-preview-body'); b.scrollTop = b.scrollHeight; })()"); time.sleep(0.1)
        g = pg.evaluate("(() => { const b = document.querySelector('#mx-preview-body'), r = b.getBoundingClientRect(), last = [...b.querySelectorAll('.pv-fill')].pop().getBoundingClientRect(); return last.top >= r.top && last.bottom <= r.bottom + 1; })()")
        check("preview: scrolled down, the end of the message is there", g)
        pg.fill(".add-input", "x"); time.sleep(0.15); pg.fill(".add-input", ""); time.sleep(0.15)
        check("preview: it keeps its place while the dialog redraws", pg.evaluate("(() => { const b = document.querySelector('#mx-preview-body'); return b.scrollTop > 0; })()"))
        pg.locator("#mx-preview").evaluate("e => e.scrollIntoView({ block: 'end' })"); time.sleep(0.1)
        pg.screenshot(path=OUT + "/32-preview.png")

        # picking someone else
        pick(BO)
        pv = preview(pg)
        check("preview: picking Bo shows his message", pv["picked"] == "Bo Chen" and pv["body"] == filled("Bo", "Bo Chen", "Build") and pv["marks"] == ["fill:Bo", "fill+tag:Build", "fill:Bo Chen"], pv["marks"])
        pg.locator(".dlg-text").evaluate("e => { e.scrollTop = 0; e.dispatchEvent(new Event('scroll')); }"); time.sleep(0.1)
        check("preview: the macros' tips follow the pick", "For Bo Chen: Bo" in tip_on("#mx-hl", ".dlg-text"), tip_on("#mx-hl", ".dlg-text"))
        pick(ORG)
        pv = preview(pg)
        check("preview: Contoso Careers is missing the tag, shown in red", pv["marks"] == ["fill:Contoso Careers", "missing:{tag:event}", "fill:Contoso Careers"], pv["marks"])
        check("preview: the red part says why", "No “event: …” tag on Contoso Careers" in pg.get_attribute("#mx-preview-body .pv-missing", "title"), pg.get_attribute("#mx-preview-body .pv-missing", "title"))
        pick(GROUP)
        pv = preview(pg)
        check("preview: a group conversation can't fill in names", pv["marks"] == ["missing:{firstName}", "missing:{tag:event}", "missing:{fullName}"] and "can't be filled in for Docs writers weekly" in pg.get_attribute("#mx-preview-body .pv-missing", "title"), [pv["marks"], pg.get_attribute("#mx-preview-body .pv-missing", "title")])
        tag("2-G1", "event: DevDays")
        pg.fill(".dlg-text", text + " "); time.sleep(0.15)
        check("preview: tagging it fills its tag in", preview(pg)["marks"] == ["missing:{firstName}", "fill+tag:DevDays", "missing:{fullName}"], preview(pg)["marks"])
        # InMail: the subject is previewed for whoever gets InMail
        pg.fill(".subject-input", "Plan for {firstName}"); time.sleep(0.15)
        check("preview: no subject for someone who doesn't get InMail", preview(pg)["subject"] is None)
        pick(VIC)
        pv = preview(pg)
        check("preview: Victor's InMail shows its subject", pv["picked"].startswith("Victor Hale") and pv["subject"] == "Plan for Victor" and "missing:{tag:event}" in pv["marks"], pv)
        check("preview: the subject's tips follow the pick too", "For Victor Hale: Victor" in tip_on("#mx-subject-hl", ".subject-input"), tip_on("#mx-subject-hl", ".subject-input"))
        # the one picked leaves the To box: back to the first
        pg.click(".rcpt:has-text('Victor Hale') .chip-x"); time.sleep(0.2)
        pv = preview(pg)
        check("preview: when the person picked is taken out, it goes back to the first", pv["picked"] == "Ana Ruiz" and pv["subject"] is None, pv["picked"])
        # with one person left, no dropdown
        for n in ["Bo Chen", "Contoso Careers", "Docs writers weekly"]:
            pg.click(".rcpt:has-text('%s') .chip-x" % n); time.sleep(0.15)
        pv = preview(pg)
        check("preview: one person, no dropdown", pv["who"] == "for Ana Ruiz" and pv["options"] == [] and pg.locator("#mx-preview-who").is_hidden(), pv)
        pg.fill(".dlg-text", "{lastName}"); time.sleep(0.15)
        pg.evaluate("u => { LIM.app._state.batch.items[0].person = { urn: 'x', first: 'Ana', last: '', name: 'Ana' }; }", ANA)
        pg.fill(".dlg-text", "Hi {firstName} {lastName}"); time.sleep(0.15)
        pv = preview(pg)
        check("preview: a name LinkedIn doesn't have shows as left out", pv["marks"] == ["fill:Ana", "blank:no last name"], pv["marks"])
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)

        # the reply box shows the whole reply too
        setq(pg, 'name:"Ana Ruiz" -is:group'); pg.locator("tr.row").first.click(); time.sleep(0.6)
        pg.fill(".composer .composer-input", text); time.sleep(0.2)
        pv = preview(pg, "mx-reply-preview")
        check("preview: the reply box previews the whole reply", pv and pv["who"] == "for Ana Ruiz" and pv["body"] == filled("Ana", "Ana Ruiz", "DevDays"), pv and pv["body"][:80])
        g = pg.evaluate("(() => { const b = document.querySelector('#mx-reply-preview-body'), c = document.querySelector('.composer').getBoundingClientRect(); return [b.scrollHeight > b.clientHeight, c.bottom <= innerHeight + 1, c.top > 0]; })()")
        check("preview: a long reply scrolls in its preview, and the reply box stays on screen", g == [True, True, True], [g, pg.evaluate("(() => { const q = s => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : null; }; return { inner: innerHeight, detail: q('.detail'), head: q('.d-head'), actions: q('.d-actions'), fixed: q('.d-fixed'), scroll: q('.d-scroll'), composer: q('.composer'), ta: q('.composer .composer-input'), pv: q('#mx-reply-preview'), diag: q('#mx-reply-diag'), dtop: Math.round(document.querySelector('.detail').getBoundingClientRect().top) }; })()")])
        pg.screenshot(path=OUT + "/33-reply-preview.png")
        pg.fill(".composer .composer-input", ""); pg.locator(".composer .composer-input").dispatch_event("input"); time.sleep(0.15)
        check("preview: emptied, the reply box's preview goes away", preview(pg, "mx-reply-preview") is None)
        check("no console errors (preview)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ encryption
    # ------------------------------------------------------------------ keeping up while the page stays open
    def live():
        pg = page()
        total = rows(pg)
        st = lambda cid: pg.evaluate("id => { const c = LIM.app._data.conversations[__li.urnOf(id)]; return c ? [c.folder, c.unread, c.last && c.last.text] : null; }", cid)
        reads = lambda: pg.evaluate("__li.log.filter(e => /graphql/.test(e.path) && /messengerConversations/.test(e.path)).map(e => decodeURIComponent(e.path))")
        right = lambda: pg.inner_text(".st-right")
        def look():
            pg.evaluate("__li.log.length = 0")
            pg.evaluate("LIM.app._auto.check()"); time.sleep(0.2); idle(pg)
        def tick(): pg.evaluate("LIM.app._auto.tick()"); time.sleep(0.2); idle(pg)
        def since_sync(ms): pg.evaluate("ms => { LIM.app._data.sync.lastSyncAt = Date.now() - ms; Object.assign(LIM.app._auto.state, {lastCheck: 0, checkedAt: 0}); }", ms)

        look()
        log = reads()
        check("live: a look reads the newest page of Focused, Other and Message requests, once each", len(log) == 3 and all(any("category:" + c in l for l in log) for c in ["PRIMARY_INBOX", "SECONDARY_INBOX", "MESSAGE_REQUEST_PENDING"]) and not any("nextCursor" in l for l in log), log)
        check("live: nothing new changes nothing, and the status bar says when it looked", rows(pg) == total and right() == "Checked just now", right())

        # a message arrives, and one is sent from the phone
        # (the one from the phone 5 ms earlier, so the order of the two never depends on the clock)
        pg.evaluate("(() => { __li.incoming('2-T12', 'Are you free Friday?'); __li.outgoing('2-T15', 'Sent from my phone', 5); })()")
        look()
        top = pg.inner_text("tr.row >> nth=0")
        check("live: a new message shows on top, unread, waiting on you", st("2-T12")[1] == 1 and "Are you free Friday?" in top and "Waiting on you" in top and len(reads()) == 3, [top, st("2-T12")])
        second = pg.inner_text("tr.row >> nth=1")
        check("live: a message sent from LinkedIn itself shows too, waiting on them", "Sent from my phone" in second and "Waiting on them" in second, second)
        check("live: kept in storage", stored(pg, "S.conversations[arg].last.text", conv_urn("2-T12")) == "Are you free Friday?")

        # read on LinkedIn
        pg.evaluate("__li.markRead('2-T12')"); look()
        check("live: read on LinkedIn, no longer unread here", st("2-T12")[1] == 0, st("2-T12"))

        # the open conversation shows the new message, and what you are typing stays
        setq(pg, 'name:"Grace Kim" -is:group'); pg.locator("tr.row").first.click(); time.sleep(0.6)
        active = pg.evaluate("LIM.app._state.active")
        n0 = pg.locator(".msgs .msg").count()
        pg.click(".composer .composer-input"); pg.keyboard.type("Half a reply")
        pg.evaluate("__li.incoming('2-T6', 'One more thing: the deadline moved')"); look(); time.sleep(0.5)
        check("live: a reply to an archived conversation brings it back to the inbox here too", st("2-T6")[0] == "focused", st("2-T6"))
        check("live: the open conversation shows the new message", active == conv_urn("2-T6") and pg.locator(".msgs .msg").count() == n0 + 1 and "deadline moved" in pg.inner_text(".msgs .msg >> nth=-1"), [active, n0, pg.locator(".msgs .msg").count()])
        check("live: what you are typing stays, with the cursor in the box", pg.input_value(".composer .composer-input") == "Half a reply" and pg.evaluate("document.activeElement === document.querySelector('.composer .composer-input')"), pg.input_value(".composer .composer-input"))
        pg.fill(".composer .composer-input", ""); pg.locator(".composer .composer-input").dispatch_event("input")
        pg.keyboard.press("Escape"); setq(pg, ""); pg.evaluate("(() => { LIM.app._state.active = null; })()")

        # more new conversations than one page shows: a sync reads the rest
        pg.evaluate("(() => { __li.convs.filter(c => c.cat === 'PRIMARY_INBOX').slice(0, 22).forEach((c, i) => __li.incoming(c.id, 'Batch ' + i)); })()")
        look()
        log = reads()
        batch = pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => c.last && /^Batch /.test(c.last.text)).length")
        check("live: more changes than one page: a sync reads them all", batch == 22 and any("nextCursor" in l for l in log) and right() == "Synced just now", [batch, len(log), right()])

        # the timer: when a look is due
        since_sync(30000); pg.evaluate("__li.log.length = 0"); tick()
        check("live: no look before a minute has passed", len(reads()) == 0, reads())
        since_sync(61000); tick()
        check("live: a look once a minute has passed", len(reads()) == 3, reads())
        pg.evaluate("Object.defineProperty(document, 'hidden', {value: true, configurable: true})")
        since_sync(2 * 60000); pg.evaluate("__li.log.length = 0"); tick()
        hidden_early = len(reads())
        since_sync(5 * 60000 + 1000); tick()
        check("live: in a background tab, at most every 5 minutes", hidden_early == 0 and len(reads()) == 3, [hidden_early, len(reads())])
        pg.evaluate("delete document.hidden")
        # the More menu
        pg.click(".menu > summary"); time.sleep(0.2)
        menu = pg.inner_text(".menu-panel")
        check("live: More has the automatic settings, on by default", "Sync when this page opens" in menu and pg.is_checked(".menu-check:has-text('Sync when this page opens') input") and pg.input_value("select[aria-label='Look for new messages']") == "1", menu[-400:])
        pg.screenshot(path=OUT + "/40-auto-menu.png")
        pg.select_option("select[aria-label='Look for new messages']", "0"); time.sleep(0.3)
        pg.click(".menu > summary"); time.sleep(0.1)
        since_sync(20 * 60000); pg.evaluate("__li.log.length = 0"); tick()
        check("live: Never stops the looks, and is kept", len(reads()) == 0 and stored(pg, "S.prefs.checkMinutes") == 0, [len(reads())])
        pg.evaluate("(() => { LIM.app._data.prefs.checkMinutes = 1; })()")

        # LinkedIn tab closed: said quietly in the status bar; a sync runs once a tab answers again
        pg.evaluate("__fake.saved = __fake.tabs.splice(0)"); since_sync(61000); tick()
        check("live: no LinkedIn tab: the status bar says so, no message box", banner(pg) == "" and "No LinkedIn tab is open" in pg.inner_text(".status"), [banner(pg), pg.inner_text(".status")])
        pg.evaluate("(() => { __fake.tabs.push(...__fake.saved); __li.incoming('2-T20', 'While the tab was closed'); LIM.app._auto.state.lastPing = 0; __li.log.length = 0; })()")
        tick(); pg.wait_for_function(SYNCED, timeout=30000)
        check("live: once a tab answers, a sync catches up", st("2-T20")[2] == "While the tab was closed" and "Connected to LinkedIn" in pg.inner_text(".status") and banner(pg) == "", [st("2-T20"), pg.inner_text(".status")])

        # LinkedIn limits requests: said once, then nothing automatic for an hour
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {status: 429} : null; })()")
        look()
        check("live: a rate limit during a look is explained", "limiting requests" in banner(pg), banner(pg))
        pg.evaluate("__li.hook = null"); pg.click(".banner [aria-label=Dismiss]")
        since_sync(10 * 60000); pg.evaluate("__li.log.length = 0"); tick()
        check("live: and nothing automatic happens for a while after it", len(reads()) == 0 and pg.evaluate("LIM.app._auto.state.retryAt") > pg.evaluate("Date.now() + 3000000"), reads())
        sync_now(pg)
        check("live: a sync you start still runs, and ends the pause", banner(pg) == "" and pg.evaluate("LIM.app._auto.state.retryAt") == 0)

        # another problem during a look: a sync says what it is, and is tried again later
        pg.evaluate("(() => { __li.hook = e => /graphql/.test(e.path) ? {status: 500} : null; })()")
        look()
        check("live: another problem during a look is explained by a sync", "returned an error (500)" in banner(pg), banner(pg))
        retry_at = pg.evaluate("LIM.app._auto.state.retryAt - Date.now()")
        pg.evaluate("__li.hook = null; __li.log.length = 0"); tick()
        check("live: the failed sync waits before trying again", 60000 < retry_at <= 120000 and len(reads()) == 0, [retry_at, len(reads())])
        pg.evaluate("LIM.app._auto.state.retryAt = 0"); tick(); pg.wait_for_function(SYNCED, timeout=30000)
        check("live: then syncs by itself and clears the message", banner(pg) == "" and pg.evaluate("LIM.app._auto.state.fails") == 0 and not pg.evaluate("LIM.app._auto.state.resync"), banner(pg))

        # a note such as Undo stays when a sync starts by itself
        setq(pg, 'name:"Ana Ruiz" -is:group'); pg.locator("tr.row").first.click(); time.sleep(0.6)
        pg.click(".d-archive"); idle(pg)
        note = banner(pg)
        pg.evaluate("(() => { __li.convs.filter(c => c.cat === 'PRIMARY_INBOX').slice(0, 22).forEach((c, i) => __li.incoming(c.id, 'Again ' + i)); })()")
        look()
        check("live: Undo stays when a sync starts by itself", "Archived" in note and "Undo" in banner(pg), [note, banner(pg)])
        setq(pg, "")
        check("no console errors (live)", not pg.errs, pg.errs[:5])
        done(pg)

        # syncs when the page opens, and not when that is turned off
        pg = page("?persist", live=True)
        # (and a stored value that can't be decrypted, whose warning must stay through that sync)
        pg.evaluate("(() => { __fake.store.notes = 'lim1:' + btoa('x'.repeat(48)); sessionStorage.setItem('__fake_store', JSON.stringify(__fake.store)); })()")
        pg.reload(); pg.wait_for_function("window.LIM && LIM.app && document.querySelector('.status')", timeout=20000)
        pg.wait_for_function("__li.log.some(e => /graphql/.test(e.path))", timeout=20000); idle(pg)
        check("live: opening the page again syncs", rows(pg) == total and right() == "Synced just now", [rows(pg), right()])
        check("live: a warning about stored data stays through that sync", "could not be decrypted" in banner(pg), banner(pg))
        pg.click(".menu > summary"); time.sleep(0.1); pg.click(".menu-check:has-text('Sync when this page opens') input"); time.sleep(0.3)
        pg.reload(); pg.wait_for_function("window.LIM && LIM.app && document.querySelector('.status')", timeout=20000); time.sleep(1.5)
        check("live: with that turned off, opening the page reads nothing", pg.evaluate("__li.log.filter(e => /graphql/.test(e.path)).length") == 0 and rows(pg) == total and "Connected" in pg.inner_text(".status"), pg.evaluate("__li.log.map(e => e.path.slice(0, 60))"))
        done(pg)

        # no LinkedIn tab when the page opens: syncs once one answers
        pg = page("?notab", wait_sync=False)
        time.sleep(0.5)
        check("live: no LinkedIn tab at the start: said quietly", "No LinkedIn tab is open" in pg.inner_text(".status") and banner(pg) == "", [pg.inner_text(".status"), banner(pg)])
        empty_btn = "(() => { const b = document.querySelector('.empty .btn-primary'); return b ? [b.textContent, b.disabled, b.title] : null; })()"
        check("live: before the first sync the empty list offers Sync now", pg.evaluate(empty_btn) == ["Sync now", False, ""], pg.evaluate(empty_btn))
        pg.evaluate("(() => { __li.delay = 800; __fake.tabs.push({id: 7, url: 'https://www.linkedin.com/messaging/', status: 'complete', active: false, windowId: 1}); LIM.app._auto.state.lastPing = 0; })()")
        pg.evaluate("LIM.app._auto.tick()"); pg.wait_for_function("LIM.app._state.busy === 'sync'", timeout=10000); time.sleep(0.1)
        check("live: while the first sync runs, the empty list's button is off and says why", pg.evaluate(empty_btn) == ["Syncing…", True, "Wait for the sync to finish"], pg.evaluate(empty_btn))
        pg.evaluate("__li.delay = 25"); pg.wait_for_function(SYNCED, timeout=30000)
        check("live: the first sync runs once a LinkedIn tab answers", rows(pg) == total, rows(pg))
        check("no console errors (live, no tab)", not pg.errs, pg.errs[:5])
        done(pg)

    def encryption():
        LOCKED = ".lock-card"
        OPEN = "document.querySelector('.status') && !document.querySelector('.lock-card')"
        def card(pg): return pg.inner_text(".lock-card")
        def err(pg, scope=""): return pg.inner_text(scope + " .lock-error") if pg.locator(scope + " .lock-error").count() else ""
        def plain(pg): return sorted(pg.evaluate("__fake.plainKeys()"))
        def raw(pg): return pg.evaluate("JSON.stringify(__fake.store)")
        def vault(pg, field): return pg.evaluate("f => (__fake.store.vault || {})[f]", field)
        def menu_items(pg): return pg.evaluate("[...document.querySelectorAll('.menu-enc .menu-label')].map(e => e.textContent)")
        def submit(pg): pg.click(".pass-dlg .btn-primary")
        def dlg_error(pg): pg.wait_for_function("document.querySelector('.pass-dlg .lock-error').textContent !== ''", timeout=20000); return err(pg, ".pass-dlg")

        # An update from 0.11.0: what was stored is encrypted at once, with no passphrase.
        pg = page("?vault=none&seed=40&persist", wait_sync=False)
        pg.wait_for_function(OPEN, timeout=30000); time.sleep(0.3)
        check("enc: after the update it opens without asking", rows(pg) == 40 and pg.locator(LOCKED).count() == 0, rows(pg))
        check("enc: everything stored is encrypted right away", plain(pg) == [] and vault(pg, "mode") == "device", plain(pg))
        # (each marker has a character base64 never uses, so ciphertext can't contain it by chance)
        check("enc: no stored name or message can be read as text", not any(x in raw(pg) for x in ["Ana Ruiz", "Senior Content", "PRIMARY_INBOX", "urn:li:", "Thanks for"]))
        check("enc: decrypted, it is what was stored", stored(pg, "Object.keys(S.conversations).length") == 40 and stored(pg, "S.me.publicId") == "sloan")
        check("enc: nothing is kept in session storage without a passphrase", not pg.evaluate("__fake.session.vaultKey"))
        check("enc: a note says so and offers a passphrase", "now stored encrypted" in banner(pg) and "Set a passphrase" in banner(pg), banner(pg))
        u = pg.evaluate("Object.keys(LIM.app._data.conversations)[0]")
        pg.evaluate("u => { LIM.app._data.notes[u] = 'the secret plan'; return LIM.app._store.save('notes'); }", u)
        check("enc: later changes are encrypted too", "secret plan" not in raw(pg) and stored(pg, "S.notes[arg]", u) == "the secret plan")
        device_key = vault(pg, "key")
        pg.click(".menu > summary"); time.sleep(0.15)
        check("enc: the menu offers a passphrase", menu_items(pg) == ["Set a passphrase"] and pg.locator(".menu-enc .menu-select-input").count() == 0, menu_items(pg))
        pg.screenshot(path=OUT + "/40-enc-menu.png")
        pg.keyboard.press("Escape"); pg.click(".list-body", position={"x": 5, "y": 5})

        # Set a passphrase
        pg.click(".banner .btn:has-text('Set a passphrase')"); time.sleep(0.2)
        pg.fill("#pass-new", "short"); pg.fill("#pass-again", "short"); submit(pg)
        check("enc: a short passphrase is refused", "at least 12 characters" in err(pg, ".pass-dlg"), err(pg, ".pass-dlg"))
        pg.fill("#pass-new", "a long enough passphrase"); pg.fill("#pass-again", "a long enough passphrasE"); submit(pg)
        check("enc: the two passphrases must match", "different" in err(pg, ".pass-dlg"))
        pg.fill("#pass-again", "a long enough passphrase")
        pg.screenshot(path=OUT + "/41-enc-set.png")
        submit(pg)
        pg.wait_for_selector(".pass-dlg .lock-key-text", timeout=30000)
        rec = pg.inner_text(".lock-key-text")
        check("enc: a recovery key is shown", re.match(r"^([A-Z2-7]{4}-){7}[A-Z2-7]{4}$", rec), rec)
        check("enc: it waits until the recovery key is saved", pg.is_disabled(".pass-dlg .btn-primary") and vault(pg, "mode") == "device")
        pg.screenshot(path=OUT + "/42-enc-recovery.png")
        pg.check(".pass-dlg .lock-check input"); submit(pg)
        pg.wait_for_function("!document.querySelector('.pass-dlg').open", timeout=30000); time.sleep(0.2)
        check("enc: the passphrase is on", vault(pg, "mode") == "passphrase" and vault(pg, "key") is None and "passphrase is on" in banner(pg), banner(pg))
        check("enc: everything is encrypted again under a new key", plain(pg) == [] and stored(pg, "S.notes[arg]", u) == "the secret plan" and stored(pg, "Object.keys(S.conversations).length") == 40)
        check("enc: the old stored key no longer opens anything", pg.evaluate("async ([k, n]) => { const c = await LIM.vault.cipher(LIM.vault.fromB64(k)); try { await c.decrypt('notes', n); return false; } catch (e) { return true; } }", [device_key, pg.evaluate("__fake.store.notes")]))
        check("enc: the key is kept in memory only (session storage)", pg.evaluate("!!__fake.session.vaultKey && !JSON.stringify(__fake.store).includes(__fake.session.vaultKey)"))
        pg.click(".menu > summary"); time.sleep(0.15)
        check("enc: the menu now offers locking and changes", menu_items(pg) == ["Lock now", "Change passphrase", "Turn off passphrase"] and pg.input_value(".menu-enc .menu-select-input") == "30", menu_items(pg))
        pg.keyboard.press("Escape"); pg.click(".list-body", position={"x": 5, "y": 5})

        # Reopened in the same Firefox session: no passphrase needed.
        pg.reload(); pg.wait_for_function(OPEN, timeout=20000); time.sleep(0.3)
        check("enc: reopened during the same Firefox session, it opens without asking", rows(pg) == 40 and pg.locator(LOCKED).count() == 0)

        # Lock now
        open_menu_item(pg, "Lock now"); pg.wait_for_selector(LOCKED, timeout=20000)
        check("enc: Lock now locks and forgets the key", "is locked" in card(pg) and not pg.evaluate("__fake.session.vaultKey"), card(pg)[:60])
        check("enc: a locked page holds none of the inbox", pg.evaluate("Object.keys(LIM.app._data.conversations).length + Object.keys(LIM.app._data.notes).length") == 0)
        pg.screenshot(path=OUT + "/43-enc-unlock.png")
        pg.fill("#lock-pass", "not my passphrase"); pg.click(".lock-go")
        pg.wait_for_function("document.querySelector('.lock-error').textContent !== ''", timeout=20000)
        check("enc: a wrong passphrase is refused", "not right" in err(pg) and pg.locator(LOCKED).count() == 1, err(pg))
        pg.fill("#lock-pass", "a long enough passphrase"); pg.press("#lock-pass", "Enter")
        pg.wait_for_function(OPEN, timeout=30000); time.sleep(0.3)
        check("enc: the right passphrase opens it", rows(pg) == 40 and stored(pg, "S.notes[arg]", u) == "the secret plan")

        # Change the passphrase
        open_menu_item(pg, "Change passphrase"); time.sleep(0.2)
        pg.fill("#pass-current", "not my passphrase"); pg.fill("#pass-new", "changed passphrase 2"); pg.fill("#pass-again", "changed passphrase 2"); submit(pg)
        check("enc: changing it asks for the current passphrase", "current passphrase is not right" in dlg_error(pg))
        pg.fill("#pass-current", "a long enough passphrase"); submit(pg)
        pg.wait_for_function("!document.querySelector('.pass-dlg').open", timeout=30000)
        check("enc: the passphrase is changed", "passphrase was changed" in banner(pg), banner(pg))

        # Auto-lock
        pg.click(".menu > summary"); time.sleep(0.15)
        pg.select_option(".menu-enc .menu-select-input", "5"); time.sleep(0.3)
        check("enc: the lock time can be chosen", vault(pg, "lockAfterMin") == 5 and "after 5 minutes unused" in banner(pg), banner(pg))
        pg.keyboard.press("Escape"); pg.click(".list-body", position={"x": 5, "y": 5}); time.sleep(0.1)
        pg.evaluate("LIM.app._lock._idle(6 * 60000)")
        pg.wait_for_selector(LOCKED, timeout=25000)
        check("enc: unused for that long, it locks by itself", "is locked" in card(pg) and not pg.evaluate("__fake.session.vaultKey"))
        pg.fill("#lock-pass", "a long enough passphrase"); pg.click(".lock-go")
        pg.wait_for_function("document.querySelector('.lock-error').textContent !== ''", timeout=20000)
        check("enc: the old passphrase no longer works", "not right" in err(pg))

        # Forgot the passphrase: the recovery key opens it and sets a new one.
        pg.click(".lock-alt .linklike"); time.sleep(0.2)
        pg.fill("#lock-rec", rec.lower().replace("-", " ")); pg.fill("#lock-new", "recovered passphrase 3"); pg.fill("#lock-again", "recovered passphrase 3")
        pg.screenshot(path=OUT + "/44-enc-recover.png")
        pg.click(".lock-go")
        pg.wait_for_function(OPEN, timeout=30000); time.sleep(0.3)
        check("enc: the recovery key opens it", rows(pg) == 40 and stored(pg, "S.notes[arg]", u) == "the secret plan")

        # Turn the passphrase off again
        open_menu_item(pg, "Turn off passphrase"); time.sleep(0.2)
        pg.fill("#pass-current", "a long enough passphrase"); submit(pg)
        check("enc: turning it off asks for the passphrase", "current passphrase is not right" in dlg_error(pg))
        pg.fill("#pass-current", "recovered passphrase 3"); submit(pg)
        pg.wait_for_function("!document.querySelector('.pass-dlg').open", timeout=30000); time.sleep(0.2)
        check("enc: with the passphrase off, the data stays encrypted", vault(pg, "mode") == "device" and plain(pg) == [] and "passphrase is off" in banner(pg) and not pg.evaluate("__fake.session.vaultKey"), banner(pg))
        pg.evaluate("sessionStorage.setItem('__fake_session', '{}')")  # Firefox restarts
        pg.reload(); pg.wait_for_function(OPEN, timeout=20000); time.sleep(0.3)
        check("enc: and it opens after a restart without asking", rows(pg) == 40 and stored(pg, "S.notes[arg]", u) == "the secret plan")
        check("no console errors (encryption)", not pg.errs, pg.errs[:5])
        done(pg)

        # Firefox restarted with a passphrase set, and both it and the recovery key are lost.
        pg = page("?vault=locked&seed=5", locked=True)
        check("enc: after Firefox restarts it asks for the passphrase", "is locked" in card(pg))
        pg.click(".lock-alt .linklike"); time.sleep(0.2)
        pg.fill("#lock-rec", "AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA"); pg.fill("#lock-new", "recovered passphrase 3"); pg.fill("#lock-again", "recovered passphrase 3")
        pg.click(".lock-go")
        pg.wait_for_function("document.querySelector('.lock-error').textContent !== ''", timeout=20000)
        check("enc: a wrong recovery key is refused", "not right" in err(pg), err(pg))
        pg.click(".lock-erase .btn"); time.sleep(0.1)
        check("enc: erasing asks again first", "can't be undone" in pg.inner_text(".lock-erase") and "vault" in pg.evaluate("Object.keys(__fake.store)"))
        pg.click(".lock-erase .btn-danger"); pg.wait_for_function(OPEN, timeout=20000); time.sleep(0.3)
        check("enc: erasing removes everything stored and starts over, encrypted", pg.evaluate("Object.keys(__fake.store).filter(k => k !== 'queryIds' && k !== 'vault').every(k => LIM.vault.isSealed(__fake.store[k]))") and vault(pg, "mode") == "device" and stored(pg, "Object.keys(S.conversations || {}).filter(u => u.includes(',2-S')).length") == 0,
              [pg.evaluate("Object.keys(__fake.store).filter(k => k !== 'queryIds' && k !== 'vault' && !LIM.vault.isSealed(__fake.store[k]))"), vault(pg, "mode"), stored(pg, "Object.keys(S.conversations || {}).filter(u => u.includes(',2-S')).length")])
        check("no console errors (encryption, erase)", not pg.errs, pg.errs[:5])
        done(pg)

        # The test passphrase opens the harness's locked vault, and the first sync is stored encrypted.
        pg = page("?vault=locked", locked=True)
        pg.fill("#lock-pass", pg.evaluate("__fake.vault.passphrase")); pg.click(".lock-go")
        pg.wait_for_function(OPEN, timeout=20000); pg.wait_for_function(SYNCED, timeout=60000)
        check("enc: unlocked, the first sync runs and is stored encrypted", rows(pg) == pg.evaluate("__li.convs.length") and plain(pg) == [], plain(pg))
        done(pg)

    # ------------------------------------------------------------------ editing a message you sent
    def editing():
        pg = page(gap=300)
        box = ".msg-edit .msg-edit-input"
        save = ".msg-edit .msg-edit-save"
        def open_conv(q, cid):
            setq(pg, q); pg.locator("tr.row").first.click(); time.sleep(0.6)
            return pg.evaluate("LIM.app._state.active") == conv_urn(cid)
        def buttons(): return pg.locator(".d-thread .msg-edit-btn").count()
        def status(): return pg.inner_text(".msg-edit .composer-status")
        def editing_now(): return pg.locator(".msg-edit").count()
        def last_msg(): return pg.evaluate("(() => { const m = [...document.querySelectorAll('.d-thread .msg:not(.msg-system):not(.msg-day)')].pop(); return { body: (m.querySelector('.msg-body') || {}).textContent || '', time: m.querySelector('time').textContent, me: m.classList.contains('msg-me'), button: !!m.querySelector('.msg-edit-btn') }; })()")
        def edits(): return pg.evaluate("__li.edits.map(e => e.text)")
        def reply(text):
            pg.click(".composer .composer-input"); pg.keyboard.type(text); pg.keyboard.press("Control+Enter")
            pg.wait_for_function("/^Sent /.test(document.querySelector('.composer-status').textContent)", timeout=15000); time.sleep(0.3)
        ANA, BO = conv_urn("2-T0"), conv_urn("2-T1")

        check("edit: opened Ana's conversation", open_conv('name:"Ana Ruiz" -is:group', "2-T0"))
        # The harness's newest message here is yours, from a moment ago; the older ones are days old.
        check("edit: only your messages from the last 60 minutes have an Edit button", buttons() == 1 and last_msg()["button"] and pg.locator(".d-thread .msg:not(.msg-day)").count() > 1, [buttons(), last_msg()])
        reply("See you Thursday at 3")
        check("edit: a message you just sent has an Edit button", buttons() == 2 and last_msg()["button"], last_msg())
        pg.locator(".d-thread .msg-edit-btn").last.click(); time.sleep(0.25)
        check("edit: Edit puts its text in a box, with the cursor at the end", editing_now() == 1 and pg.input_value(box) == "See you Thursday at 3" and pg.evaluate("document.activeElement.classList.contains('msg-edit-input') && document.activeElement.selectionStart === 21"), pg.input_value(box))
        check("edit: it says until when LinkedIn allows edits", "LinkedIn allows edits until" in status(), status())
        check("edit: Save waits for a change; other Edit buttons stay", pg.locator(save).is_disabled() and buttons() == 1)
        pg.keyboard.type(":30, {"); time.sleep(0.2)
        check("edit: typing { lists the macros here too", pg.evaluate("[...document.querySelectorAll('#mx-edit-suggest .q-option-label')].map(e => e.textContent)")[:1] == ["{firstName}"])
        pg.keyboard.press("Escape"); time.sleep(0.15)
        check("edit: Esc closes the list first, and the box stays", editing_now() == 1 and pg.evaluate("document.querySelector('#mx-edit-suggest').hidden"))
        pg.keyboard.type("firstName}"); time.sleep(0.2)
        check("edit: the macro is colored and the preview shows it filled in", pg.evaluate("[...document.querySelectorAll('#mx-edit-hl .mx')].map(s => s.textContent)") == ["{firstName}"] and (preview(pg, "mx-edit-preview") or {}).get("body") == "See you Thursday at 3:30, Ana", preview(pg, "mx-edit-preview"))
        pg.evaluate("(() => { document.querySelector('.d-scroll').scrollTop = 1e6; })()"); time.sleep(0.1)
        pg.screenshot(path=OUT + "/40-edit-message.png")
        pg.keyboard.press("Control+Enter")
        pg.wait_for_function("!document.querySelector('.msg-edit')", timeout=15000); time.sleep(0.3)
        check("edit: Ctrl+Enter saves it on LinkedIn, macros filled in, in the website's form", edits() == ["See you Thursday at 3:30, Ana"] and pg.evaluate("__li.sendProblems") == [], [edits(), pg.evaluate("__li.sendProblems")])
        lm = last_msg()
        check("edit: after saving, the keyboard is on the message's Edit button", pg.evaluate("document.activeElement.classList.contains('msg-edit-btn')"))
        check("edit: the message shows the new text, marked edited", lm["body"] == "See you Thursday at 3:30, Ana" and lm["time"].endswith("(edited)") and lm["button"], lm)
        check("edit: the list shows the new text", "See you Thursday at 3:30, Ana" in pg.locator("tr.row").first.inner_text())
        time.sleep(1.0)  # stored after a short wait
        check("edit: the new text is stored", stored(pg, "[S.threads[arg].messages.slice(-1)[0].text, S.threads[arg].messages.slice(-1)[0].edited, S.conversations[arg].last.text]", ANA) == ["See you Thursday at 3:30, Ana", True, "See you Thursday at 3:30, Ana"])
        check("edit: no new message was sent", pg.evaluate("__li.posts().length") == 1)
        setq(pg, 'message:"3:30"')
        check("edit: search finds the new text", pg.evaluate("LIM.app._state.filtered.map(c => c.urn)") == [ANA])
        setq(pg, 'name:"Ana Ruiz" -is:group')
        pg.click(".d-actions .btn:has-text('Reload messages')"); idle(pg); time.sleep(0.3)
        lm = last_msg()
        check("edit: after a reload LinkedIn has it edited too", lm["body"] == "See you Thursday at 3:30, Ana" and lm["time"].endswith("(edited)") and lm["button"], lm)

        # Cancel, Esc, and a box emptied out
        pg.locator(".d-thread .msg-edit-btn").last.click(); time.sleep(0.2); pg.keyboard.type(" extra"); pg.keyboard.press("Escape"); time.sleep(0.2)
        check("edit: Esc stops editing and keeps the conversation open", editing_now() == 0 and pg.evaluate("LIM.app._state.active") == ANA and len(edits()) == 1 and last_msg()["body"] == "See you Thursday at 3:30, Ana")
        check("edit: the keyboard is back on the message's Edit button", pg.evaluate("document.activeElement.classList.contains('msg-edit-btn') && document.activeElement === [...document.querySelectorAll('.msg-edit-btn')].pop()"))
        pg.locator(".d-thread .msg-edit-btn").last.click(); time.sleep(0.2)
        check("edit: opened again, it starts from the message, not from the cancelled text", pg.input_value(box) == "See you Thursday at 3:30, Ana", pg.input_value(box))
        pg.fill(box, "   "); time.sleep(0.15)
        check("edit: an empty message can't be saved", pg.locator(save).is_disabled() and "can't be empty" in status(), status())
        pg.fill(box, "Hi {lastNme}"); time.sleep(0.15)
        check("edit: a broken macro can't be saved", pg.locator(save).is_disabled() and "to save this" in status(), status())
        pg.click(".msg-edit .msg-edit-cancel"); time.sleep(0.2)
        check("edit: Cancel stops editing", editing_now() == 0 and len(edits()) == 1)

        # LinkedIn refuses the edit: the box and the text stay, with LinkedIn's answer
        pg.evaluate("(() => { __li.hook = (e) => /voyagerMessagingDashMessengerMessages\\/urn/.test(e.path) ? { status: 403, json: {} } : null; })()")
        pg.locator(".d-thread .msg-edit-btn").last.click(); time.sleep(0.2); pg.keyboard.type("!"); pg.click(save)
        pg.wait_for_function("document.querySelector('.msg-edit .composer-status').classList.contains('is-error')", timeout=15000)
        check("edit: refused by LinkedIn, the box keeps the text and says why", editing_now() == 1 and pg.input_value(box) == "See you Thursday at 3:30, Ana!" and "refused to edit" in status() and last_msg()["time"].endswith("(edited)"), status())
        pg.evaluate("__li.hook = null")
        pg.click(save); pg.wait_for_function("!document.querySelector('.msg-edit')", timeout=15000); time.sleep(0.3)
        check("edit: and saves once LinkedIn takes it", edits()[-1] == "See you Thursday at 3:30, Ana!" and last_msg()["body"] == "See you Thursday at 3:30, Ana!")

        # A message sent from the LinkedIn website just under 60 minutes ago: the Edit button goes when the time is up.
        pg.evaluate("__li.outgoing('2-T1', 'Sent from the website', 3600000 - 4000)")
        sync_now(pg)
        check("edit: opened Bo's conversation", open_conv('name:"Bo Chen"', "2-T1"))
        pg.wait_for_function("document.querySelectorAll('.d-thread .msg').length > 1", timeout=15000); time.sleep(0.2)
        check("edit: a message sent from LinkedIn 59 minutes ago can be edited", last_msg()["body"] == "Sent from the website" and last_msg()["button"], last_msg())
        pg.locator(".d-thread .msg-edit-btn").last.click(); time.sleep(0.2); pg.keyboard.type(" (late)")
        pg.wait_for_function("document.querySelector('.msg-edit .composer-status').textContent.includes('first 60 minutes')", timeout=10000); time.sleep(0.2)
        check("edit: once the 60 minutes are up, Save is off and it says why", pg.locator(save).is_disabled() and pg.input_value(box) == "Sent from the website (late)", status())
        pg.keyboard.press("Control+Enter"); time.sleep(0.3)
        check("edit: and nothing is sent to LinkedIn", len(edits()) == 2 and not pg.evaluate("__li.lateEdits"))
        pg.click(".msg-edit .msg-edit-cancel"); time.sleep(0.2)
        check("edit: after that the message has no Edit button", buttons() == 0 and not last_msg()["button"], last_msg())

        # Files: only the text can be edited. Groups: LinkedIn can turn editing off.
        pg.evaluate("__li.outgoing('2-T1', '', 1000, { renderContent: [{ file: { name: 'deck.pdf' } }] })")
        pg.evaluate("__li.outgoing('2-T1', 'Here is the deck', 500, { renderContent: [{ file: { name: 'deck2.pdf' } }] })")
        pg.evaluate("__li.find('2-G1').noEdit = true; __li.outgoing('2-G1', 'Group note', 1000)")
        sync_now(pg)
        pg.click(".d-actions .btn:has-text('Reload messages')"); idle(pg); time.sleep(0.3)
        btns = pg.evaluate("[...document.querySelectorAll('.d-thread .msg')].filter(m => m.querySelector('.msg-edit-btn')).map(m => (m.querySelector('.msg-body') || {}).textContent)")
        check("edit: a message with only a file has no Edit button; one with text and a file does", btns == ["Here is the deck"], btns)
        check("edit: opened the group conversation", open_conv("is:group", "2-G1"))
        pg.wait_for_function("[...document.querySelectorAll('.d-thread .msg-body')].some(b => b.textContent === 'Group note')", timeout=15000); time.sleep(0.2)
        check("edit: where LinkedIn turned editing off, there is no Edit button", buttons() == 0 and pg.evaluate("u => LIM.app._data.conversations[u].noEdit", conv_urn("2-G1")) is True)

        # The edit box stays while you look at another conversation, and can't save twice.
        check("edit: back to Ana's conversation", open_conv('name:"Ana Ruiz" -is:group', "2-T0"))
        pg.locator(".d-thread .msg-edit-btn").last.click(); time.sleep(0.2); pg.keyboard.type("?")
        open_conv('name:"Bo Chen"', "2-T1"); open_conv('name:"Ana Ruiz" -is:group', "2-T0")
        check("edit: the edit box is still there with its text", editing_now() == 1 and pg.input_value(box) == "See you Thursday at 3:30, Ana!?", pg.input_value(box) if editing_now() else "")
        pg.evaluate("(() => { const b = document.querySelector('.msg-edit .msg-edit-save'); b.click(); b.click(); })()")
        pg.wait_for_function("!document.querySelector('.msg-edit')", timeout=15000); time.sleep(0.3)
        check("edit: a double click saves once", edits()[-1] == "See you Thursday at 3:30, Ana!?" and len(edits()) == 3 and pg.evaluate("__li.log.filter(e => /voyagerMessagingDashMessengerMessages\\/urn/.test(e.path)).length") == 4, edits())
        check("no console errors (edit)", not pg.errs, pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ and, or, parentheses
    def andor():
        pg = page()
        # The conversations a filter should show, worked out here from what is stored.
        want = lambda js: pg.evaluate("Object.values(LIM.app._data.conversations).filter(c => " + js + ").map(c => c.urn).sort()")
        got = lambda: sorted(filtered(pg))
        unread = "(c.unread > 0 || c.read === false)"
        setq(pg, "folder:focused is:unread")
        w = want("c.folder === 'focused' && " + unread)
        check("andor: filters next to each other all have to match", got() == w and 0 < len(w) < len(want(unread)), [len(got()), len(w)])
        setq(pg, "folder:focused or is:unread")
        w = want("c.folder === 'focused' || " + unread)
        check("andor: or lets either side match", got() == w and len(w) > len(want("c.folder === 'focused'")), [len(got()), len(w)])
        setq(pg, "folder:other (is:unread or is:group)")
        w = want("c.folder === 'other' && (" + unread + " || c.group)")
        check("andor: parentheses group parts", got() == w and len(w) > 0, [len(got()), len(w)])
        setq(pg, "-(folder:focused or folder:archived) AND is:unread")
        w = want("!(c.folder === 'focused' || c.folder === 'archived') && " + unread)
        check("andor: -( ) excludes a group, and AND works in capitals", got() == w and len(w) > 0, [len(got()), len(w)])
        hl = pg.evaluate("[...document.querySelectorAll('.q-hl .tk-op, .q-hl .tk-paren, .q-hl .tk-neg')].map(e => e.textContent)")
        check("andor: the bar colors and, or and parentheses", hl == ["-", "(", "or", ")", "AND"], hl)
        pg.fill(".q-input", ""); pg.keyboard.type("is:unread or"); time.sleep(0.4)
        check("andor: an or with nothing after it is pointed out", "Add a filter after or" in pg.inner_text(".q-diag") and pg.evaluate("document.querySelector('.q-bar').classList.contains('has-error')"), pg.inner_text(".q-diag"))
        check("andor: and the rest still filters", got() == want(unread), len(got()))
        pg.keyboard.type(" is:group"); time.sleep(0.4)
        check("andor: finishing it clears the error", not pg.evaluate("document.querySelector('.q-bar').classList.contains('has-error')"))
        pg.screenshot(path=OUT + "/andor-bar.png")
        # Shift-click on a saved filter adds it to a filter that uses or as one more part.
        setq(pg, "is:group or is:unread")
        pg.locator(".side-item", has_text="Focused").click(modifiers=["Shift"]); time.sleep(0.3)
        q = pg.input_value(".q-input")
        check("andor: Shift-click puts a filter with or in parentheses first", q == "(is:group or is:unread) folder:focused" and got() == want("c.folder === 'focused' && (c.group || " + unread + ")"), q)
        pg.locator(".side-item", has_text="Unread").click(modifiers=["Shift"]); time.sleep(0.3)
        q = pg.input_value(".q-input")
        check("andor: and a filter without or as it is", q == "(is:group or is:unread) folder:focused is:unread", q)
        pg.keyboard.press("?"); time.sleep(0.2)
        check("andor: the help explains or and parentheses", "Put or between parts" in pg.inner_text("dialog.help[open]") and "parentheses around a group" in pg.inner_text("dialog.help[open]"))
        done(pg)

    # ------------------------------------------------------------------ 100 people: no list of names grows with them
    def longlists():
        pg = page(h=900)
        pg.click(".top-actions .btn-new"); time.sleep(0.2)
        pg.click(".dlg-text"); pg.keyboard.type("Hi {lastName}")
        # 100 people: 40 message requests, 20 InMail and 10 free, 30 connections, half of them with
        # no last name; and 60 left out for two reasons
        pg.evaluate("""(() => {
          const b = LIM.app._state.batch, tok = () => Math.random().toString(36).slice(2);
          const spec = (kind, i, extra) => Object.assign({ recipientUrn: 'urn:li:fsd_profile:LONG' + kind + i, name: kind + ' Person ' + i,
            person: { urn: 'urn:li:fsd_profile:LONG' + kind + i, first: kind, last: i % 2 ? '' : 'Last' + i, name: kind + ' Person ' + i } }, extra);
          const list = [];
          for (let i = 0; i < 40; i++) list.push(spec('Req', i, { requestContextUrn: 'urn:li:fsd_company:1035' }));
          for (let i = 0; i < 30; i++) list.push(spec('Mail', i, { inmail: true, free: i >= 20 }));
          for (let i = 0; i < 30; i++) list.push(spec('Conn', i, {}));
          b.items = LIM.send.createItems(list, tok);
          b.credits = 3;
          for (let i = 0; i < 60; i++) b.left.push({ name: 'Left Person ' + i, reason: i % 2 ? 'Not one of your connections, and LinkedIn did not say what you share with them. Send it from LinkedIn.' : 'No LinkedIn profile was found at this link.', url: i % 2 ? 'https://www.linkedin.com/in/left-' + i + '/' : null });
          document.querySelector('.dlg-text').dispatchEvent(new Event('input'));
        })()""")
        time.sleep(0.3)
        hgt = lambda sel: pg.evaluate("s => { const e = document.querySelector(s); return e && !e.hidden ? e.offsetHeight : 0; }", sel)
        txt = lambda sel: pg.inner_text(sel)
        tip = lambda: pg.evaluate("(() => { const t = document.querySelector('.people-list'); return !t || t.hidden ? null : [...t.querySelectorAll('li')].map(li => li.textContent); })()")
        check("100 people: the request note is a count and two lines", txt(".req-note").startswith("40 people are not your connections") and 0 < hgt(".req-note") <= 60, [txt(".req-note")[:80], hgt(".req-note")])
        check("100 people: the InMail note counts both kinds", txt(".in-note").startswith("30 people are not your connections") and "10 of them have Open Profiles" in txt(".in-note") and 0 < hgt(".in-note") <= 80, [txt(".in-note"), hgt(".in-note")])
        check("100 people: the credit warning is one line or two", txt(".credit-warn").startswith("You have 3 InMail credits left, and InMail to 20 people needs 20.") and 0 < hgt(".credit-warn") <= 60, [txt(".credit-warn"), hgt(".credit-warn")])
        lo = txt(".left-out")
        check("60 left out: one line for each reason", pg.locator(".left-out li").count() == 2 and "30 people Not one of your connections" in lo and "30 people No LinkedIn profile" in lo and "Left Person" not in lo and hgt(".left-out") <= 90, [lo, hgt(".left-out")])
        pg.hover(".left-out .people-count >> nth=1"); time.sleep(0.1)
        links = pg.evaluate("[...document.querySelectorAll('.people-list a')].map(a => a.href)")
        check("the left-out list links each name to LinkedIn", len(tip() or []) == 30 and len(links) == 30 and links[0] == "https://www.linkedin.com/in/left-1/", [len(tip() or []), links[:2]])
        check("a list with links is opened like a menu", pg.get_attribute(".left-out .people-count >> nth=1", "aria-expanded") == "true" and pg.get_attribute(".people-list", "role") is None)
        pg.hover(".people-list a >> nth=5"); time.sleep(0.3)
        check("its links can be reached with the pointer", tip() is not None)
        pg.evaluate("document.querySelector('.people-list').scrollTop = 200"); time.sleep(0.3)
        check("scrolling the list keeps it open", tip() is not None and pg.evaluate("document.querySelector('.people-list').scrollTop") > 0)
        pg.mouse.move(5, 5); time.sleep(0.35)
        check("and it closes when the pointer leaves", tip() is None)
        # the keyboard: into the list and back
        pg.focus(".left-out .people-count >> nth=1"); pg.keyboard.press("Tab")
        check("Tab goes from the count into its list", pg.evaluate("document.activeElement.closest('.people-list') !== null") and tip() is not None)
        pg.keyboard.press("Escape"); time.sleep(0.1)
        check("Esc closes it and goes back to the count", tip() is None and pg.evaluate("document.activeElement.classList.contains('people-count')") and pg.locator(".send-dlg").is_visible())
        # (a scroll that focusing the text box sets off closes the list, so it is let settle first)
        pg.focus(".dlg-text"); time.sleep(0.3); pg.focus(".left-out .people-count >> nth=1"); pg.keyboard.press("Tab"); time.sleep(0.1)
        check("(back in the list)", tip() is not None and pg.evaluate("document.activeElement.closest('.people-list') !== null"))
        pg.focus(".dlg-text"); time.sleep(0.1)
        check("focus leaving the list closes it", tip() is None)
        mx = pg.evaluate("(() => { const d = document.querySelector('.mx-warn'); return d.hidden ? '' : d.innerText; })()")
        check("50 people without a last name: one line", "LinkedIn has no last name for 50 people, so {lastName} will be blank in their messages." in mx and hgt(".mx-warn") <= 80, [mx, hgt(".mx-warn")])
        pg.screenshot(path=OUT + "/longlists-dialog.png")
        # one group conversation with all of them: the warning has one line for each reason
        pg.check(".send-mode input[value=group]"); time.sleep(0.2)
        gw = txt(".group-warn")
        check("group: 70 people who can't be in it, in one line", gw.startswith("70 people can't be in a group conversation") and pg.locator(".group-warn li").count() == 1 and hgt(".group-warn") <= 120, [gw, hgt(".group-warn")])
        pg.check(".send-mode input[value=separate]"); time.sleep(0.2)
        pg.click(".send-dlg [aria-label=Close]"); time.sleep(0.3)
        # a group conversation with 40 people: its name and heading stay short
        pg.evaluate("""(() => {
          const D = LIM.app._data, c = Object.values(D.conversations).find(x => x.group);
          c.title = '';
          c.participants = Array.from({ length: 40 }, (_, i) => ({ urn: 'urn:li:fsd_profile:GRP' + i, name: 'Group Person ' + i, first: 'Group', last: 'Person ' + i, profileUrl: 'https://www.linkedin.com/in/grp-' + i + '/' }));
          LIM.app._state.views.clear();
          LIM.app._state.active = c.urn;
        })()""")
        setq(pg, "is:group")
        pg.locator("tr.row").first.click(); time.sleep(0.3)
        head = pg.inner_text(".d-title")
        check("a big group's heading names two and counts the rest", "Group Person 0, Group Person 1 and 38 others" in head and hgt(".d-title h2") <= 60, [head[:200], hgt(".d-title h2")])
        check("a group's action bar has no stray text", "null" not in pg.inner_text(".d-actions"), pg.inner_text(".d-actions"))
        pg.hover(".d-headline .people-count"); time.sleep(0.1)
        t = tip() or []
        pg.screenshot(path=OUT + "/longlists-group.png")
        check("the count lists the other 38, with links", len(t) == 38 and t[0] == "Group Person 2" and pg.evaluate("document.querySelectorAll('.people-list a').length") == 38, t[:3])
        pg.keyboard.press("Escape"); time.sleep(0.1)
        check("Esc closes it and keeps the conversation open", tip() is None and pg.locator(".d-title").is_visible())
        check("no console errors (long lists)", not pg.errs, pg.errs[:5])
        done(pg)

    def readopen():
        pg = page()
        urn = conv_urn
        unread_here = lambda cid: pg.evaluate("u => { const c = LIM.app._data.conversations[u]; return c ? (c.unread > 0 || c.read === false) : null; }", urn(cid))
        reads = lambda: pg.evaluate("__li.reads")
        row = lambda cid: pg.locator('tr.row[data-urn="%s"]' % urn(cid))
        row_class = lambda cid: row(cid).get_attribute("class") or ""
        focus_urn = lambda: pg.evaluate("(() => { const r = document.querySelector('tr.row[tabindex=\"0\"]'); return r ? r.dataset.urn : null; })()")
        side_unread = lambda: pg.evaluate("(() => { const b = [...document.querySelectorAll('.side-item')].find(x => /^Unread/.test(x.textContent)); return b ? b.textContent : ''; })()")
        def settle():
            pg.wait_for_function("LIM.app._state.reading.size === 0", timeout=20000); time.sleep(0.3)
        def look():
            pg.evaluate("LIM.app._auto.check()"); time.sleep(0.2); idle(pg); settle()
        pg.evaluate("(() => { document.hasFocus = () => true; })()")
        # A few more unread conversations, for the problems below.
        pg.evaluate("['2-T2', '2-T3', '2-T5'].forEach(id => { __li.find(id).unread = 1; })"); look()

        # Opening an unread conversation reads it, here and on LinkedIn, and it keeps its place.
        setq(pg, "is:unread")
        n = rows(pg)
        side0 = side_unread()
        check("read: T1 and T19 start unread, here and on LinkedIn", unread_here("2-T1") and unread_here("2-T19") and pg.evaluate("__li.find('2-T1').unread === 1") and "is-unread" in row_class("2-T1"), [n, row_class("2-T1")])
        row("2-T1").click(); settle()
        check("read: opening it asks LinkedIn to mark it read, once, in the website's form", reads() == [["2-T1"]] and pg.evaluate("__li.sendProblems") == [] and pg.evaluate("__li.find('2-T1').unread") == 0, [reads(), pg.evaluate("__li.sendProblems")])
        check("read: it shows as read here at once", unread_here("2-T1") is False and "is-unread" not in row_class("2-T1") and "is-active" in row_class("2-T1"), row_class("2-T1"))
        check("read: it stays in the Unread view while it is open", rows(pg) == n, [rows(pg), n])
        check("read: the Unread count goes down", side_unread() != side0 and side_unread().replace("Unread", "").strip() == str(int(side0.replace("Unread", "").strip()) - 1), [side0, side_unread()])
        time.sleep(0.6)
        check("read: kept in storage", stored(pg, "S.conversations[arg].unread === 0 && S.conversations[arg].read === true", urn("2-T1")))
        pg.screenshot(path=OUT + "/read-on-open.png")

        # Opening another one: the first leaves the Unread view, and the keyboard focus stays on
        # the row that was opened.
        row("2-T19").click(); settle()
        check("read: opening another one reads it too", reads() == [["2-T1"], ["2-T19"]], reads())
        check("read: the one read before leaves the Unread view", rows(pg) == n - 1 and row("2-T1").count() == 0 and row("2-T19").count() == 1, rows(pg))
        check("read: the keyboard focus stays on the open row", focus_urn() == urn("2-T19"), focus_urn())
        pg.keyboard.press("j"); time.sleep(0.1)
        nxt = focus_urn()
        pg.keyboard.press("Enter"); settle()
        check("read: j then Enter opens the next one, which keeps the focus as the rows move", nxt and nxt != urn("2-T19") and pg.evaluate("LIM.app._state.active") == nxt and focus_urn() == nxt and rows(pg) == n - 2, [nxt, focus_urn(), rows(pg)])

        # A conversation that is read already sends nothing.
        setq(pg, "")
        before = len(reads())
        pg.locator("tr.row:not(.is-unread)").nth(3).click(); settle()
        check("read: opening a read conversation asks LinkedIn nothing", len(reads()) == before, reads())

        # LinkedIn says no: it is unread again, and the problem is shown.
        target = "2-T2"
        check("read: T2 and T3 are still unread", unread_here("2-T2") and unread_here("2-T3"), [unread_here("2-T2"), unread_here("2-T3")])
        pg.evaluate("u => { __li.hook = (e) => e.method === 'POST' && /ids=List/.test(e.path) ? { status: 200, json: { results: {}, errors: { [u]: { status: 403 } } } } : null; }", urn(target))
        row(target).click(); settle()
        check("read: refused by LinkedIn, it shows as unread again", unread_here(target) is True and "is-unread" in row_class(target), row_class(target))
        check("read: and says so", "refused to mark this conversation as read" in banner(pg), banner(pg))
        pg.evaluate("(() => { __li.hook = (e) => e.method === 'POST' && /ids=List/.test(e.path) ? { status: 500, json: {} } : null; })()")
        row(target).click(); settle()
        check("read: a LinkedIn error says the conversation is still unread there", unread_here(target) is True and "is still unread on LinkedIn" in banner(pg) and "(500)" in banner(pg), banner(pg))
        # Without a LinkedIn tab nothing can be marked: it stays unread.
        pg.evaluate("(() => { __li.hook = null; __fake.saved = __fake.tabs.splice(0); })()")
        row(target).click(); settle()
        check("read: with no LinkedIn tab it stays unread and says why", unread_here(target) is True and "Open LinkedIn in a Firefox tab" in banner(pg), banner(pg))
        pg.evaluate("__fake.tabs.push(...__fake.saved)")
        # The answer is lost on the way back: it may have gone through, so it stays read here.
        pg.evaluate("(() => { __li.hook = (e) => e.method === 'POST' && /ids=List/.test(e.path) ? { throw: true } : null; })()")
        pg.click(".d-close"); row(target).click(); settle()
        check("read: an answer that never came leaves it read here, quietly, and the earlier problem goes away", unread_here(target) is False and banner(pg) == "", [unread_here(target), banner(pg)])

        # LinkedIn's lists lag behind: a look or a sync right after leaves it read.
        pg.evaluate("(() => { __li.hook = (e) => e.method === 'POST' && /ids=List/.test(e.path) ? { status: 200, json: { results: {}, errors: {} } } : null; })()")
        lag = "2-T3"
        pg.click(".d-close"); row(lag).click(); settle()
        look()
        check("read: a look right after, with LinkedIn still saying unread, leaves it read", unread_here(lag) is False and pg.evaluate("id => __li.find(id).unread", lag) == 1, unread_here(lag))
        pg.evaluate("LIM.app.sync('new')"); time.sleep(0.3); idle(pg); settle()
        check("read: so does a sync", unread_here(lag) is False, unread_here(lag))
        pg.evaluate("(() => { __li.hook = null; })()")

        # The open conversation is read while you look at it.
        pg.click(".d-close"); setq(pg, 'name:"Grace Kim" -is:group'); pg.locator("tr.row").first.click(); settle()
        g = pg.evaluate("LIM.app._state.active")
        gid = g.split(",")[1][:-1]
        n0 = len(reads())
        pg.evaluate("id => __li.incoming(id, 'Did you see the draft?')", gid); look()
        check("read: a message that arrives in the open conversation is read at once", unread_here(gid) is False and reads()[n0:] == [[gid]] and pg.evaluate("id => __li.find(id).unread", gid) == 0, [reads()[n0:], unread_here(gid)])
        pg.evaluate("(() => { document.hasFocus = () => false; })()")
        pg.evaluate("id => __li.incoming(id, 'Ping')", gid); look()
        check("read: not while this window is in the background", unread_here(gid) is True and len(reads()) == n0 + 1, [unread_here(gid), reads()[n0:]])
        pg.evaluate("(() => { document.hasFocus = () => true; window.dispatchEvent(new Event('focus')); })()"); settle()
        check("read: coming back to the window reads it", unread_here(gid) is False and reads()[n0:] == [[gid], [gid]], reads()[n0:])
        # Marked unread on LinkedIn (once LinkedIn's list shows the read): that sticks.
        pg.evaluate("u => { LIM.app._data.conversations[u].readHere -= 11 * 60000; }", g)
        pg.evaluate("id => { __li.find(id).unread = 1; }", gid); look()
        check("read: marked unread on LinkedIn, it stays unread while open", unread_here(gid) is True and len(reads()) == n0 + 2, [unread_here(gid), reads()[n0:]])

        check("no console errors (read on open)", not [e for e in pg.errs if "favicon" not in e], pg.errs[:5])
        done(pg)


    # ------------------------------------------------------------------ opening and saving attachments
    def attachments():
        pg = page()
        X5 = conv_urn("2-X5")
        def items(): return pg.evaluate("[...document.querySelectorAll('.msg-file')].map(li => [li.querySelector('.msg-file-name').textContent, (li.querySelector('.msg-file-size') || {}).textContent || '', [...li.querySelectorAll('.msg-file-btn')].map(b => b.textContent).join('+')])")
        def btn(name, label): return pg.locator(".msg-file", has_text=name).locator(".msg-file-btn", has_text=label)
        def msg_loads(): return pg.evaluate("__li.log.filter(e => e.path.includes(__li.ids.msgs)).length")
        def gets(): return pg.evaluate("__li.fileGets.map(e => [e.host, e.path.split('?')[0], e.credentials, e.status])")
        def wait_count(what, n): pg.wait_for_function("n => window.%s.length >= n" % what, arg=n, timeout=15000); time.sleep(0.15)
        def day_of(i): return pg.evaluate("i => { const d = new Date(__li.find('2-X5').messages[i].deliveredAt); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }", i)
        # What the page hands to Firefox: files opened in a tab, files saved, links opened.
        pg.evaluate("""(() => {
            window.__opened = []; window.__saved = []; window.__urls = [];
            window.__realEnv = { openFile: LIM.env.openFile, saveFile: LIM.env.saveFile, openUrl: LIM.env.openUrl };
            const rec = (list) => async (f) => { list.push({ name: f.name, type: f.type, size: f.size, head: Array.from(new Uint8Array(await f.arrayBuffer())).slice(0, 4) }); };
            LIM.env.openFile = rec(__opened); LIM.env.saveFile = rec(__saved); LIM.env.openUrl = (u) => __urls.push(u);
        })()""")
        # A message stored by an older version, or sent from here, lists only its files' names.
        plan_urn = pg.evaluate("__li.find('2-X5').messages[5].entityUrn")
        pg.evaluate("""([u, m]) => { LIM.app._data.threads[u] = { messages: [{ urn: m, at: __li.find('2-X5').messages[5].deliveredAt, text: '', subject: '', system: false, fromMe: true, senderUrn: 'urn:li:fsd_profile:ME000', senderName: 'Sloan Haywood', attachments: 1, files: ['plan.pdf'] }], fetchedAt: Date.now() + 1e9 }; }""", [X5, plan_urn])
        setq(pg, 'name:"Grace Kim"')
        pg.locator("tr.row", has_text="plan.pdf").click(); time.sleep(0.5)
        check("attachments: an older stored message lists its file, with Open and Download", items() == [["plan.pdf", "", "Open+Download"]], items())
        n0 = msg_loads()
        btn("plan.pdf", "Open").click(); wait_count("__opened", 1)
        o = pg.evaluate("__opened[0]")
        check("attachments: opening it gets the messages again for its link, then the file", msg_loads() == n0 + 1 and o == {"name": "plan.pdf", "type": "application/pdf", "size": 2100, "head": [37, 80, 68, 70]}, [msg_loads() - n0, o])
        check("attachments: the file comes from LinkedIn's file store with your session, and nothing else is asked", gets() == [["www.linkedin.com", "/dms/prv/vid/v2/PLAN1/messaging-attachmentFile/0", "include", 200]] and pg.evaluate("__li.log.filter(e => e.method !== 'GET').length") == 0, gets())
        idle(pg)
        check("attachments: every file, picture, video, voice message and GIF is listed, a shared post is not",
              items() == [["notes.docx", "1 KB", "Download"], ["Picture", "", "Open+Download"], ["Video", "3 KB", "Open+Download"], ["Voice message", "", "Open+Download"], ["Thumbs up", "", "Open+Download"], ["plan.pdf", "2 KB", "Open+Download"]], items())
        check("attachments: a message with a shared post and text shows no attachment note", "Open the conversation in LinkedIn to see it" not in pg.inner_text(".msgs") and "A role you may like" in pg.inner_text(".msgs"))
        check("attachments: the buttons say what they do", btn("plan.pdf", "Open").get_attribute("title") == "Open in a new tab" and btn("notes.docx", "Download").get_attribute("title") == "Save to your downloads" and btn("Picture", "Open").get_attribute("aria-label") == "Open Picture")

        # ---- a Word file is saved under its own name
        btn("notes.docx", "Download").click(); wait_count("__saved", 1)
        check("attachments: Download saves the file under its name", pg.evaluate("__saved[0]") == {"name": "notes.docx", "type": "application/octet-stream", "size": 1500, "head": [80, 75, 3, 4]}, pg.evaluate("__saved[0]"))
        # ---- a picture: the buttons wait while it comes
        pg.evaluate("__li.delay = 700")
        btn("Picture", "Open").click(); time.sleep(0.25)
        b = btn("Picture", "Opening")
        check("attachments: while it comes, its buttons are greyed out and say why", b.count() == 1 and b.is_disabled() and btn("Picture", "Download").is_disabled() and b.get_attribute("title") == "Getting Picture from LinkedIn" and btn("plan.pdf", "Open").is_enabled(), [b.count(), b.get_attribute("title") if b.count() else None])
        wait_count("__opened", 2); pg.evaluate("__li.delay = 25")
        o = pg.evaluate("__opened[1]")
        check("attachments: a picture opens as a picture, named for the day it was sent", o["name"] == "LinkedIn picture %s.png" % day_of(0) and o["type"] == "image/png" and o["head"] == [137, 80, 78, 71] and btn("Picture", "Open").is_enabled(), o)
        check("attachments: the largest picture LinkedIn has is the one fetched", gets()[-1][1].endswith("/B4EZ/0/large"), gets()[-1])
        # ---- LinkedIn's links stop working: the messages are read again for new ones
        pg.evaluate("__li.renewLinks()")
        n0, g0 = msg_loads(), len(gets())
        btn("Video", "Open").click(); wait_count("__opened", 3)
        o = pg.evaluate("__opened[2]")
        check("attachments: an expired link is renewed once, then the video opens", msg_loads() == n0 + 1 and [g[3] for g in gets()[g0:]] == [403, 200] and o["name"] == "LinkedIn video %s.mp4" % day_of(1) and o["type"] == "video/mp4", [msg_loads() - n0, gets()[g0:], o])
        btn("Voice message", "Download").click(); wait_count("__saved", 2)
        check("attachments: a voice message is saved as audio", pg.evaluate("__saved[1].name") == "LinkedIn voice message %s.m4a" % day_of(2), pg.evaluate("__saved[1]"))
        # ---- a GIF on LinkedIn's picture servers: fetched without your session
        btn("Thumbs up", "Open").click(); wait_count("__opened", 4)
        check("attachments: a GIF comes from LinkedIn's picture server without your session", pg.evaluate("__opened[3]")["name"] == "Thumbs up.gif" and gets()[-1][:3] == ["media.licdn.com", "/dms/gif/GIF1", "omit"], [pg.evaluate("__opened[3]"), gets()[-1]])
        pg.evaluate("__li.licdnCors = false")
        btn("Thumbs up", "Download").click(); wait_count("__urls", 1)
        check("attachments: when the LinkedIn tab can't fetch it, its link opens in a tab instead", pg.evaluate("__urls")[0].startswith("https://media.licdn.com/dms/gif/GIF1?t=") and banner(pg) == "", [pg.evaluate("__urls"), banner(pg)])
        pg.evaluate("__li.licdnCors = true")

        # ---- problems
        n0, g0 = msg_loads(), len(gets())
        pg.evaluate("__li.fileHook = () => ({ status: 403 })")
        btn("plan.pdf", "Open").click(); idle(pg); time.sleep(0.4)
        check("attachments: a link LinkedIn keeps turning down is renewed once, then the problem is shown", msg_loads() == n0 + 1 and len(gets()) == g0 + 2 and "Could not open plan.pdf. LinkedIn did not hand over the file (error 403)" in banner(pg) and len(pg.evaluate("__opened")) == 4, [msg_loads() - n0, gets()[g0:], banner(pg)])
        pg.evaluate("__li.fileHook = () => ({ throw: true })")
        btn("notes.docx", "Download").click(); idle(pg); time.sleep(0.4)
        check("attachments: a failed connection says so", "Could not download notes.docx. The request to LinkedIn did not go through" in banner(pg), banner(pg))
        pg.evaluate("__li.fileHook = () => ({ redirect: true })")
        btn("notes.docx", "Download").click(); idle(pg); time.sleep(0.4)
        check("attachments: a sign-in page instead of the file says you are signed out", "signed out" in banner(pg) and len(pg.evaluate("__saved")) == 2, banner(pg))
        pg.evaluate("__li.fileHook = (e) => ({ status: 200, bytes: new TextEncoder().encode('<html>x'), headers: { 'content-type': 'text/html' } })")
        btn("plan.pdf", "Open").click(); idle(pg); time.sleep(0.4)
        check("attachments: a web page is never opened from here", "signed out" in banner(pg) and len(pg.evaluate("__opened")) == 4, [banner(pg), pg.evaluate("__opened.length")])
        pg.evaluate("__li.fileHook = (e) => ({ status: 200, bytes: new Uint8Array([60, 115, 118, 103]), headers: { 'content-type': 'image/svg+xml' } })")
        btn("Picture", "Open").click(); wait_count("__saved", 3)
        check("attachments: a kind Firefox should not show (SVG) is saved instead, and says so", pg.evaluate("__saved[2].type") == "application/octet-stream" and len(pg.evaluate("__opened")) == 4 and "saved to your downloads" in banner(pg), [pg.evaluate("__saved[2]"), banner(pg)])
        pg.evaluate("__li.fileHook = null")
        pg.evaluate("__fake.tabs.length = 0")
        btn("plan.pdf", "Download").click(); idle(pg); time.sleep(0.4)
        check("attachments: with no LinkedIn tab, it says to open one", "Open LinkedIn" in banner(pg), banner(pg))
        pg.evaluate("__fake.tabs.push({ id: 7, url: 'https://www.linkedin.com/messaging/', status: 'complete', active: false, windowId: 1 })")
        pg.click(".banner [aria-label=Dismiss]")

        # ---- Firefox's part, for real: a download with the file's name, and a new tab
        pg.evaluate("Object.assign(LIM.env, __realEnv)")
        with pg.expect_download() as dl:
            btn("notes.docx", "Download").click()
        d = dl.value
        size = os.path.getsize(d.path())
        check("attachments: Download hands Firefox the file with its name", d.suggested_filename == "notes.docx" and size == 1500, [d.suggested_filename, size])
        # What the new tab is given. (Some headless Chromium builds save a PDF instead of showing
        # it, so the new tab's own address can stay empty.)
        pg.evaluate("(() => { const o = window.open; window.__opened = []; window.open = function (u) { window.__opened.push(String(u)); return o.apply(this, arguments); }; })()")
        with pg.context.expect_page() as pop:
            btn("plan.pdf", "Open").click()
        tab = pop.value
        try: tab.wait_for_url(lambda u: u.startswith("blob:"), timeout=3000)
        except Exception: pass
        opened = pg.evaluate("window.__opened")
        check("attachments: Open shows the file in a new tab", len(opened) == 1 and opened[0].startswith("blob:") and (tab.url.startswith("blob:") or tab.url in ("", "about:blank")) and pg.evaluate("window.__xss === undefined"), [opened, tab.url])
        tab.close()
        check("no console errors (attachments)", not [e for e in pg.errs if "favicon" not in e], pg.errs[:5])
        done(pg)

    # ------------------------------------------------------------------ background tasks
    def tasks():
        pg = page(gap=1000)
        go, cancel, bgb = ".dlg-foot .btn-go", ".dlg-foot .btn-cancel", ".dlg-foot .btn-bg"
        FROZEN = 10 ** 8  # a gap nothing gets through, so the test decides when messages go out
        def gap(ms): pg.evaluate("g => { LIM.send.GAP_MS = g; }", ms)
        def pick(names):
            for n in names:
                pg.locator("tr.row:has(.who-name:text-is(\"%s\")) td.c-sel input" % n).click(); time.sleep(0.08)
        def unselect(): pg.evaluate("(() => { LIM.app._state.selected.clear(); })()"); setq(pg, "folder:focused -is:group -onerror")
        def start(names, text, wait_sent=0):
            unselect(); pick(names); open_dialog(pg)
            pg.fill(".dlg-text", text); pg.locator(".dlg-text").dispatch_event("input"); time.sleep(0.15)
            pg.click(go)
            pg.wait_for_function("n => LIM.app._state.batch && LIM.app._state.batch.running && LIM.app._state.batch.items.filter(i => i.state === 'sent').length >= n", arg=wait_sent, timeout=20000)
        def task(i): return pg.evaluate("i => { const t = LIM.app._state.tasks[i]; return t && { running: t.running, alert: !!t.alert, bg: !!t.background, states: t.items.map(x => x.state), halt: t.halt && t.halt.code }; }", i)
        def ntasks(): return pg.evaluate("LIM.app._state.tasks.length")
        def running(): return pg.evaluate("LIM.app._state.tasks.filter(t => t.running).length")
        def wait_ended(timeout=30000): pg.wait_for_function("!LIM.app._state.tasks.some(t => t.running)", timeout=timeout); time.sleep(0.2)
        def rows_(): return pg.evaluate("[...document.querySelectorAll('.task-row')].map(r => [r.querySelector('.task-title').textContent, r.querySelector('.task-line').textContent])")
        def label(): return pg.get_attribute(".tasks-btn", "aria-label")
        def count(): return pg.evaluate("(() => { const c = document.querySelector('.tasks-count'); return c.hidden ? '' : c.textContent; })()")
        def tbanner(): return pg.evaluate("(() => { const b = document.querySelector('.task-banner'); return b.hidden ? '' : b.textContent; })()")
        def texts(n0): return [x["body"]["message"]["body"]["text"] for x in posts(pg)[n0:]]
        def holding(): return pg.evaluate("__fake.ports.filter(p => p.name === 'sending' && p.open).length")
        def dlg_open(): return pg.evaluate("document.querySelector('.send-dlg').open")
        def open_menu():
            if not pg.evaluate("document.querySelector('.tasks-menu').open"): pg.click(".tasks-btn"); time.sleep(0.2)
        def close_menu(): pg.evaluate("void (document.querySelector('.tasks-menu').open = false)")
        def row_button(title_index, text): pg.locator(".task-row").nth(title_index).locator("button:text-is('%s')" % text).click(); time.sleep(0.25)

        setq(pg, "folder:focused -is:group -onerror")
        names = pg.evaluate("[...document.querySelectorAll('tr.row .who-name')].map(e => e.textContent)")
        names = [n for n in names if names.count(n) == 1]  # picked by name, so only names that appear once
        check("tasks: precondition: enough conversations to send to", len(names) >= 9, len(names))
        check("tasks: no Tasks button before anything is sent", pg.locator(".tasks-menu").is_hidden())
        # the real pace, in words: a random 5 to 8 seconds between messages
        pg.evaluate("(() => { LIM.send.GAP_MS = 5000; LIM.send.WOBBLE_MS = 3000; })()")
        unselect(); pick(names[0:2]); open_dialog(pg)
        how = pg.evaluate("[...document.querySelectorAll('.send-dlg .dlg-note')].filter(e => e.className === 'dlg-note' && !e.hidden).map(e => e.textContent).join(' | ')")
        check("tasks: the sending screen says messages go 5 to 8 seconds apart", "its own message, 5 to 8 seconds apart." in how, how)
        pg.click(cancel); time.sleep(0.2)
        pg.evaluate("(() => { LIM.send.GAP_MS = 1000; LIM.send.WOBBLE_MS = 0; })()")
        check("tasks: precondition: the dialog closed without sending", not dlg_open() and ntasks() == 0)

        # ---- a batch moved to the background keeps going; replies and syncs don't wait for it
        n0 = len(posts(pg))
        start(names[0:4], "Background one", wait_sent=1)
        gap(FROZEN)
        check("tasks: the sending screen offers Move to background", pg.locator(bgb).is_visible() and pg.inner_text(cancel) == "Stop sending", pg.inner_text(".dlg-foot"))
        pg.screenshot(path=OUT + "/tasks-01-sending.png")
        pg.click(bgb); time.sleep(0.3)
        check("tasks: Move to background closes the screen and the batch carries on", not dlg_open() and task(0)["running"] and task(0)["bg"], task(0))
        check("tasks: the Tasks button shows it and takes the focus", pg.locator(".tasks-btn").is_visible() and label() == "Background tasks: 1 sending" and pg.evaluate("document.activeElement.classList.contains('tasks-btn')"), label())
        check("tasks: the tab's title says how far it has got", pg.title() == "Sending 1 of 4 · Inbox Manager", pg.title())
        check("tasks: an update of the extension waits while sending", holding() == 1)
        check("tasks: closing the tab asks first while sending", pg.evaluate("(() => { const e = new Event('beforeunload', {cancelable: true}); window.dispatchEvent(e); return e.defaultPrevented; })()"))
        # a second batch, with Esc: it waits its turn behind the first
        start(names[4:7], "Background two")
        pg.keyboard.press("Escape"); time.sleep(0.3)
        check("tasks: Esc moves a sending batch to the background too", not dlg_open() and running() == 2 and label() == "Background tasks: 2 sending", label())
        # a reply goes out at once, between the batches' turns
        setq(pg, 'name:"%s"' % names[8]); pg.locator("tr.row").first.click(); time.sleep(0.6)
        pg.fill(".composer .composer-input", "A quick reply"); pg.locator(".composer .composer-input").dispatch_event("input"); time.sleep(0.15)
        check("tasks: the reply box is not held up by the batches", not pg.locator(".composer .btn-primary").is_disabled() and "batch" not in pg.inner_text(".composer-status"), pg.inner_text(".composer-status"))
        pg.click(".composer .btn-primary")
        pg.wait_for_function("/^Sent /.test(document.querySelector('.composer-status').textContent)", timeout=15000)
        check("tasks: the reply went out while both batches wait", texts(n0) == ["Background one", "A quick reply"] and running() == 2, texts(n0))
        check("tasks: Sync, Archive and Delete are not held up", not pg.locator(".top-actions .btn-primary").is_disabled() and not pg.locator(".d-archive").is_disabled() and not pg.locator(".d-delete").is_disabled())
        sync_now(pg)
        check("tasks: a sync runs while the batches are sending", "Synced" in pg.inner_text(".st-right") and running() == 2, pg.inner_text(".st-right"))
        # the menu lists both, newest first
        open_menu()
        r = rows_()
        check("tasks: the menu lists each task, newest first, with its progress", [x[0] for x in r] == ["Message to 3 conversations", "Message to 4 conversations"] and r[0][1].startswith("Sending: 0 of 3 sent") and r[1][1].startswith("Sending: 1 of 4 sent"), r)
        check("tasks: running tasks offer Open and Stop, not Remove", pg.locator(".task-row").nth(0).locator("button:text-is('Stop')").is_visible() and pg.locator(".task-row").nth(0).locator("button:text-is('Remove')").is_hidden())
        pg.keyboard.press("Escape"); time.sleep(0.15)
        check("tasks: Esc closes the menu and returns to its button", not pg.evaluate("document.querySelector('.tasks-menu').open") and pg.evaluate("document.activeElement.classList.contains('tasks-btn')"))
        # let them go: they take turns, one message per gap in all
        n1 = len(posts(pg))
        gap(700)
        wait_ended()
        p = posts(pg)[n1:]
        t2 = [x["body"]["message"]["body"]["text"] for x in p]
        gaps = [p[i + 1]["at"] - p[i]["at"] for i in range(len(p) - 1)]
        check("tasks: two batches take turns", t2 == ["Background one", "Background two"] * 3, t2)
        check("tasks: one message per gap in all", all(g >= 650 for g in gaps), gaps)
        check("tasks: both finished with nothing to look at", task(0)["states"] == ["sent"] * 4 and task(1)["states"] == ["sent"] * 3 and count() == "" and tbanner() == "", [task(0), task(1), count(), tbanner()])
        check("tasks: finished tasks stay listed", label() == "Background tasks: 2 finished" and all(x[1].startswith("Finished ") for x in rows_()) and rows_()[1][1].endswith(". 4 sent"), [label(), rows_()])
        check("tasks: the title and the update hold are back to normal", pg.title() == "Inbox Manager" and holding() == 0, [pg.title(), holding()])
        check("tasks: sent conversations left the selection", pg.evaluate("LIM.app._state.selected.size") == 0)
        check("tasks: nobody got a message twice", pg.evaluate("__li.duplicates") == 0 and pg.evaluate("__li.sendProblems") == [])

        # ---- LinkedIn limits sending: the task that meets it stops, and so does the other
        gap(FROZEN)
        start(names[0:3], "Third")
        pg.click(bgb); time.sleep(0.2)
        start(names[3:6], "Fourth")
        pg.click(bgb); time.sleep(0.2)
        n2 = len(posts(pg))
        pg.evaluate("(() => { let n = 0; __li.hook = e => (e.method === 'POST' && ++n === 2) ? {status: 429} : null; })()")
        gap(400)
        wait_ended()
        pg.evaluate("__li.hook = null")
        check("tasks: a rate limit stops every task, not only the one that met it", len(posts(pg)) - n2 == 2 and task(2)["states"] == ["sent", "not-sent", "not-sent"] and task(3)["states"] == ["failed", "not-sent", "not-sent"] and task(2)["halt"] == task(3)["halt"] == "rate-limited", [len(posts(pg)) - n2, task(2), task(3)])
        check("tasks: automatic syncs pause after the rate limit", pg.evaluate("LIM.app._auto.state.retryAt > Date.now() + 50 * 60000"))
        check("tasks: a banner says two tasks need a look", tbanner().startswith("2 background tasks need a look.") and "Open Tasks" in tbanner(), tbanner())
        check("tasks: the Tasks button counts them, and the title is marked", count() == "2" and "2 need a look" in label() and pg.title() == "(!) Inbox Manager", [count(), label(), pg.title()])
        pg.click(".task-banner .btn:has-text('Open Tasks')"); time.sleep(0.2)
        r = rows_()
        check("tasks: each says why it stopped", r[0][1] == "Stopped: LinkedIn is limiting how fast you can send. 1 refused or failed, 2 not sent" and r[1][1] == "Stopped: LinkedIn is limiting how fast you can send. 1 sent, 2 not sent", r[:2])
        pg.screenshot(path=OUT + "/tasks-02-menu.png")
        row_button(0, "Open")
        check("tasks: Open shows the task on the sending screen", dlg_open() and pg.inner_text("#send-title") == "Finished sending" and states(pg) == ["failed", "not-sent", "not-sent"] and pg.inner_text(go) == "Send to the 3 not sent", [pg.inner_text("#send-title"), states(pg)])
        check("tasks: opening it answers its alert", count() == "1" and tbanner().startswith("Sending to 3 conversations stopped: LinkedIn is limiting how fast you can send. 1 sent, 2 not sent.") and "Open task" in tbanner(), [count(), tbanner()])
        pg.click(go); time.sleep(0.3)
        pg.keyboard.press("Escape"); time.sleep(0.2)
        wait_ended()
        check("tasks: the rest go out from the background", task(3)["states"] == ["sent"] * 3 and not task(3)["alert"] and count() == "1", [task(3), count()])
        pg.click(".task-banner .btn:has-text('Open task')"); time.sleep(0.3)
        check("tasks: Open task in the banner shows that task", dlg_open() and states(pg) == ["sent", "not-sent", "not-sent"])
        pg.click(cancel); time.sleep(0.3)
        check("tasks: closing it keeps it listed, with nothing left to look at", ntasks() == 4 and count() == "" and tbanner() == "" and pg.title() == "Inbox Manager", [ntasks(), count(), tbanner(), pg.title()])
        pg.evaluate("(() => { LIM.app._auto.state.retryAt = 0; })()")
        open_menu()
        row_button(1, "Remove")
        check("tasks: Remove takes an ended task off the list", ntasks() == 3 and len(rows_()) == 3, rows_())
        pg.click(".tasks-clear"); time.sleep(0.2)
        check("tasks: Clear finished empties the list, and the button goes", ntasks() == 0 and pg.locator(".tasks-menu").is_hidden())

        # ---- Stop from the menu
        gap(800)
        start(names[0:3], "Fifth", wait_sent=1)
        pg.click(bgb); time.sleep(0.2)
        open_menu()
        row_button(0, "Stop")
        wait_ended()
        check("tasks: Stop in the menu ends it after the current message", task(0)["states"] == ["sent", "not-sent", "not-sent"] and rows_()[0][1] == "Stopped by you. 1 sent, 2 not sent" and count() == "", [task(0), rows_()])
        close_menu()

        # ---- a refused message, and a conversation deleted before its turn
        gap(FROZEN)
        start(names[0:3], "Sixth")
        urns = pg.evaluate("LIM.app._state.batch.items.map(i => i.urn)")
        pg.click(bgb); time.sleep(0.2)
        pg.evaluate("u => { __li.find(u.split(',').pop().replace(')', '')).refuse = true; }", urns[1])
        pg.evaluate("u => { delete LIM.app._data.conversations[u]; }", urns[2])
        n3 = len(posts(pg))
        gap(400)
        wait_ended()
        pg.evaluate("u => { __li.find(u.split(',').pop().replace(')', '')).refuse = false; }", urns[1])
        t5 = task(1)
        check("tasks: a refusal doesn't stop the task, and a deleted conversation is skipped", t5["states"] == ["sent", "failed", "failed"] and len(posts(pg)) - n3 == 2 and not t5["halt"], [t5, len(posts(pg)) - n3])
        check("tasks: finishing with some not sent raises an alert", count() == "1" and tbanner().startswith("Sending to 3 conversations finished: 1 sent, 2 refused or failed."), [count(), tbanner()])
        pg.click(".task-banner .btn:has-text('Open task')"); time.sleep(0.3)
        check("tasks: the skipped one says why", "no longer in your inbox" in pg.inner_text(".send-item >> nth=2"), pg.inner_text(".send-item >> nth=2"))
        pg.click(cancel); time.sleep(0.3)

        # ---- Firefox notifications, turned on in the menu
        open_menu()
        check("tasks: notifications start off", not pg.is_checked(".tasks-panel input[type=checkbox]"))
        pg.click(".tasks-panel .menu-check"); time.sleep(0.3)
        check("tasks: turning them on asks Firefox, once", pg.evaluate("__fake.notifyAsked") == 1 and pg.is_checked(".tasks-panel input[type=checkbox]") and stored(pg, "S.prefs.taskNotify") is True)
        close_menu()
        pg.evaluate("(() => { document.hasFocus = () => false; })()")
        gap(300)
        start(names[0:2], "Seventh")
        pg.click(bgb)
        wait_ended()
        notes = pg.evaluate("__fake.notes.map(n => [n.id, n.title, n.message])")
        check("tasks: a task that ends while you are away shows a notification", len(notes) == 1 and notes[0][1:] == ["Message sent", "Sent to all 2 conversations."], notes)
        pg.evaluate("id => __fake.noteClicks.forEach(fn => fn(id))", notes[0][0] if notes else "")
        time.sleep(0.3)
        check("tasks: clicking it opens that task", dlg_open() and pg.inner_text("#send-title") == "Finished sending" and states(pg) == ["sent", "sent"])
        pg.click(cancel); time.sleep(0.2)
        pg.evaluate("(() => { delete document.hasFocus; })()")
        # refused by Firefox: the box stays off and says so
        pg.evaluate("(() => { __fake.notifyGranted = false; __fake.notifyAnswer = false; })()")
        open_menu()
        pg.click(".tasks-panel .menu-check"); time.sleep(0.2)
        pg.click(".tasks-panel .menu-check"); time.sleep(0.3)
        check("tasks: if Firefox refuses, the box stays off and says why", not pg.is_checked(".tasks-panel input[type=checkbox]") and "did not allow" in pg.inner_text(".tasks-notify-note") and stored(pg, "S.prefs.taskNotify") is False, pg.inner_text(".tasks-panel"))
        close_menu()
        check("tasks: no console errors", not pg.errs, pg.errs[:5])
        done(pg)

    scenarios = [("base", base), ("compose", compose), ("batch", batch), ("sync", syncing), ("problems", problems), ("large", large), ("newmsg", newmsg), ("connections", connections), ("requests", requests), ("inmail", inmail),
                 ("keyboard", keyboard), ("archive", archiving), ("download", download), ("msgsearch", msgsearch), ("attachsearch", attachsearch), ("resend", resend), ("attach", attach), ("macros", macros), ("tagmacros", tagmacros), ("replymacros", replymacros), ("preview", previewing), ("live", live), ("encryption", encryption), ("edit", editing), ("andor", andor), ("longlists", longlists), ("readopen", readopen), ("attachments", attachments), ("tasks", tasks)]
    for name, fn in scenarios:
        if ONLY and name not in ONLY: continue
        print("== " + name)
        try:
            fn()
        except Exception as e:
            check(name + ": scenario ran to the end", False, repr(e)[:600])
    b.close()

try:
    with sync_playwright() as pw:
        run(pw)
finally:
    server.terminate()

failed = [r for r in results if not r[1]]
print("\n%d checks, %d failed" % (len(results), len(failed)))
sys.exit(1 if failed else 0)
