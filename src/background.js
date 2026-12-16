// Opens the Inbox Manager page, or brings it to the front if it is already open.
const APP_URL = browser.runtime.getURL("app/app.html");

async function openApp() {
  const tabs = await browser.tabs.query({});
  const open = tabs.find((t) => (t.url || "").split(/[?#]/)[0] === APP_URL);
  if (open) {
    await browser.tabs.update(open.id, { active: true });
    await browser.windows.update(open.windowId, { focused: true });
    return;
  }
  await browser.tabs.create({ url: APP_URL });
}

browser.browserAction.onClicked.addListener(() => { openApp().catch((e) => console.error("Inbox Manager could not open:", e)); });

setInterval(() => { LIM.writer.forgetIdleKey().catch(() => {}); }, 30000);

// Firefox applies an update of the extension as soon as it arrives, which reloads the extension
// and closes the Inbox Manager page. While that page is sending messages it keeps a port named
// "sending" open, and the update waits until the last such port closes. A tab that closes closes
// its port, so an update never waits on a page that is gone.
LIM.updateHold = (function (runtime) {
  const holders = new Set();
  let pending = false;
  const apply = () => { if (pending && !holders.size) runtime.reload(); };
  runtime.onConnect.addListener((port) => {
    if (port.name !== "sending") return;
    holders.add(port);
    port.onDisconnect.addListener(() => { holders.delete(port); apply(); });
  });
  runtime.onUpdateAvailable.addListener(() => { pending = true; apply(); });
  return { get holders() { return holders.size; }, get pending() { return pending; } };
})(browser.runtime);
