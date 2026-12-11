// How much of src/ the tests run: the Node tests and the browser tests, in one report.
//   npm run coverage              all tests (the browser tests need Python and Playwright)
//   npm run coverage -- --node    the Node tests only
// Prints a summary and writes coverage/index.html.
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const out = path.join(root, "coverage");
const raw = path.join(out, "raw");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(raw, { recursive: true });

const env = Object.assign({}, process.env, { NODE_V8_COVERAGE: raw, LIM_COVERAGE: raw });
const run = (cmd, args, e) => spawnSync(cmd, args, { cwd: root, env: e || env, stdio: "inherit" }).status === 0;

let ok = run(process.execPath, ["test/query.test.js"]) & run(process.execPath, ["test/unit.test.js"]);
if (!process.argv.includes("--node")) ok &= run(process.env.PYTHON || "python3", ["test/ui.py"]);

const report = Object.assign({}, process.env);
delete report.NODE_V8_COVERAGE;
run(process.execPath, [require.resolve("c8/bin/c8.js"), "report", "--temp-directory", raw, "--src", "src", "--include", "src/**", "--exclude", "src/app/lib/vendor/**",
  "--reporter", "text", "--reporter", "html", "--report-dir", out], report);
process.exit(ok ? 0 : 1);
