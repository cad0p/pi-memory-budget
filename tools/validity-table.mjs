#!/usr/bin/env node
// Prints the validity table of one or more freeze JSON reports as markdown.
//
// The block gate's thresholds are numbers with runs behind them (see the
// "Valid runs and the block gate" section of README.md). This is the tool that
// produces the table those numbers were read off: run the freeze command N
// times with --json, then feed every report here.
//
//   node tools/validity-table.mjs run-1.json run-2.json ... >> "$GITHUB_STEP_SUMMARY"

import fs from "node:fs";

/** @param {any} json */
function rowsOf(json) {
  /** @type {{ scenario: string, run: number, valid: boolean, signals: any[], row: any }[]} */
  const out = [];
  for (const [scenario, v] of Object.entries(json.validity ?? {})) {
    for (const run of /** @type {any} */ (v).runs) {
      out.push({
        scenario,
        run: run.run,
        valid: run.valid,
        signals: run.signals,
      });
    }
  }
  return out;
}

/** @param {any[]} signals @param {string} id */
function value(signals, id) {
  const s = signals.find((/** @type {any} */ x) => x.id === id);
  if (!s || s.value === null || s.value === undefined) return "n/a";
  return Number(s.value);
}

const files = process.argv.slice(2);
if (!files.length) {
  process.stderr.write("usage: validity-table.mjs <freeze-report.json>...\n");
  process.exit(2);
}

const header = [
  "| Report | Scenario | Run | Calibration wall/cpu | Vanilla blocks | Vanilla worst block ms | Vanilla block owner | cpu some/full % | load per core | steal % | Verdict |",
  "|---|---|---:|---:|---:|---:|---|---:|---:|---:|---|",
];
/**
 * Vanilla's own worst startup block in one run: what pi blocks on with no
 * extension loaded, which is the number an absolute "vanilla blocks: 0"
 * validity rule would have been built on.
 * @param {any} json @param {string} scenario @param {number} run 1-based
 */
function vanillaWorstBlock(json, scenario, run) {
  const items =
    json.scenarios?.[scenario]?.runs?.vanilla?.[run - 1]?.blocks?.items;
  if (!Array.isArray(items) || items.length === 0)
    return { ms: "n/a", owner: "n/a" };
  const worst = items
    .filter((/** @type {any} */ b) => b.phase === "startup")
    .sort((/** @type {any} */ a, /** @type {any} */ b) => b.ms - a.ms)[0];
  if (!worst) return { ms: "n/a", owner: "n/a" };
  return {
    ms: worst.ms.toFixed(1),
    owner: `${worst.owner ?? "any"}${worst.callSite ? ` @ \`${worst.callSite}\`` : ""}`,
  };
}
const lines = [];
for (const file of files) {
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  const name = file.replace(/^.*\//, "");
  for (const r of rowsOf(json)) {
    const cal = value(r.signals, "calibration");
    const van = value(r.signals, "vanillaBlocks");
    const some = value(r.signals, "cpuPressure");
    const load = value(r.signals, "load");
    const steal = value(r.signals, "steal");
    const full = r.signals.find(
      (/** @type {any} */ s) => s.id === "cpuPressure",
    );
    const fullValue = /full ([0-9.]+) %/.exec(full?.detail ?? "")?.[1] ?? "n/a";
    const failed = r.signals
      .filter((/** @type {any} */ s) => s.ok === false)
      .map((/** @type {any} */ s) => s.id);
    const vw = vanillaWorstBlock(json, r.scenario, r.run);
    lines.push(
      `| ${name} | ${r.scenario} | ${r.run} | ${typeof cal === "number" ? cal.toFixed(2) : "n/a"} | ${van} | ${vw.ms} | ${vw.owner} | ${typeof some === "number" ? some.toFixed(1) : "n/a"} / ${fullValue} | ${typeof load === "number" ? load.toFixed(2) : "n/a"} | ${typeof steal === "number" ? (steal * 100).toFixed(1) : "n/a"} | ${r.valid ? "VALID" : `INVALID (${failed.join(", ") || "no signal"})`} |`,
    );
  }
}
process.stdout.write([...header, ...lines, ""].join("\n"));
