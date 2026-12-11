# Inbox Manager for LinkedIn

A Firefox extension that keeps a local copy of your LinkedIn conversations so you can search, sort, filter, tag and annotate them, reply, and send one message to several conversations or start a group conversation, with a file attached if you like, including message requests and InMail to people outside your connections. It talks only to LinkedIn, through a LinkedIn tab you are already signed in to.

How to install and use it: [src/README.md](src/README.md). That file ships inside the extension package.

## Layout

```
src/                The extension. Its contents are the package uploaded to Mozilla.
  manifest.json     Manifest V2, Firefox 142 or later
  background.js     Toolbar button: opens or focuses the Inbox Manager tab
  bridge.js         Content script on linkedin.com that relays API requests
  app/              The Inbox Manager page (app.js) and its modules (lib/)
test/
  query.test.js     Filter-language tests
  unit.test.js      Client, sending, batch, storage, tab-finding, DOM-helper and bridge tests (Node, no browser)
  ui.py             Browser tests: the real page and bridge against a fake LinkedIn
  fake-browser.js   Fake Firefox extension API and fake LinkedIn used by ui.py
  harness.html      Loads src/ with the fakes
  coverage.js       Runs both kinds of tests and reports how much of src/ they reach
```

## Develop

Requirements: Node.js 18 or later. For the browser tests, Python 3 with Playwright (`pip install playwright`, then `playwright install chromium`).

```
npm install          # web-ext, for linting, building and running
npm test             # Node tests
npm run test:ui      # browser tests; screenshots go to test/shots/
npm run coverage     # both, plus a coverage report in coverage/index.html (-- --node: Node tests only)
npm run lint         # Mozilla's add-on linter on src/
npm run build        # dist/inbox_manager_for_linkedin-<version>.zip
npm start            # opens a temporary Firefox profile with the extension loaded
```

`python3 test/ui.py base compose` runs only the named scenarios (`base`, `compose`, `batch`, `sync`, `problems`, `large`, `newmsg`, `requests`, `inmail`, `keyboard`, `download`, `resend`, `attach`). To use a Chromium other than Playwright's own, set `LIM_CHROMIUM` to its path.

## Release

1. Raise `version` in `src/manifest.json` (and `package.json`).
2. `npm test && npm run test:ui && npm run lint && npm run build`.
3. Upload the zip from `dist/` to addons.mozilla.org as a new version of the same add-on, **On your own** (unlisted). Source code question: **No**; nothing in `src/` is generated or minified.
4. Install the signed `.xpi` from the version page.

Keep the add-on ID in `src/manifest.json` unchanged: Mozilla and Firefox use it to match new versions to the installed one.

## How it reaches LinkedIn

The extension uses LinkedIn's internal web API, the same requests linkedin.com makes. Requests go out from a linkedin.com tab through `bridge.js`, so they carry your existing session and LinkedIn's CSRF token. Reads are limited to `/voyager/api/` paths; the only writes the bridge makes are sending a message and uploading a file for one (it registers the upload with LinkedIn, then puts the file only at the address LinkedIn returns, on LinkedIn's own hosts). LinkedIn changes the version IDs of its messaging queries from time to time; the extension reads the current ones from LinkedIn's own script when a query is rejected.
