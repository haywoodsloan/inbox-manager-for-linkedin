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
