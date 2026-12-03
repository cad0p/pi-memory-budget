// Markdown and JSON rendering of a freeze run. Counts only; no verdict.

import { NON_EXTENSION_OWNERS } from "./freeze.mjs";

/** @param {number | null | undefined} n @param {number} [d] */
function fmt(n, d = 0) {
  return n === null || n === undefined || Number.isNaN(n)
    ? "n/a"
    : n.toFixed(d);
}

/** @param {number} n */
function signed(n) {
  return `${n > 0 ? "+" : ""}${n}`;
}

/** @param {string} owner */
function ownerCell(owner) {
  return NON_EXTENSION_OWNERS.includes(owner) ? `\`${owner}\`` : owner;
}

/** @param {number} n @param {number} vanilla @param {number} delta */
function countCell(n, vanilla, delta) {
  const tag = delta === 0 ? "" : ` (${signed(delta)})`;
  return `${n}${tag} / ${vanilla}`;
}

/**
 * @typedef {object} FreezeReportInput
 * @property {import("./freeze-orchestrate.mjs").FreezeResult} result
 */

/**
 * @param {FreezeReportInput} input
 * @returns {string}
 */
export function renderFreezeMarkdown(input) {
  const { result } = input;
  const meta = result.meta;
  const blockGateMs = Number(meta.blockGateMs ?? 75);
  const out = [];
  out.push("## Freeze check: REPORT-ONLY", "");
  out.push(
    `pi ${String(meta.piVersion)}, ${String(meta.platform)}, scenarios ${/** @type {string[]} */ (meta.scenarios).join(", ")}, ${String(meta.runs)} run(s) per configuration${Number(meta.runs) > 1 ? " (counts are medians, block figures the worst run)" : ""}, idle tail ${String(meta.idleMs)} ms, big-sync-fs threshold ${String(meta.bigFsKb)} KiB.`,
    "",
  );
  out.push(
    `Counts are event counts, not timings, so they do not move with machine load. The probe is preloaded with \`NODE_OPTIONS=--import\` and armed by a one-shot token it deletes, so node processes pi spawns are never probed. \`startup\` ends at the first RPC \`get_state\` reply (pi answers only after sessions are bound); everything after it is \`idle\` and reported separately. The probe closes the phase when it sees the reply; if it cannot, the runner's own clock closes it instead and the scenario line says so. An event's owner is the nearest \`package.json\` directory of the \`-e\` path it came from, its \`node_modules\` included; \`pi-core\`, \`node\` and \`unknown\` are reported and never charged to an extension.`,
    "",
  );
  out.push(
    `This step is measurement only: no budget, no waiver, no nonzero exit. The approved gate (step 2 and 3 of the plan) is \`syncSpawn\` = 0 in startup, and event-loop blocks over ${blockGateMs} ms qualified by main-thread CPU covering at least half the gap or a spanning sync call, confirmed by repeat; gaps of 20-${blockGateMs} ms stay advisory.`,
    "",
  );
  const scenarioNames = Object.keys(result.scenarios);
  for (const scenario of scenarioNames) {
    const s = result.scenarios[scenario];
    if (!s) continue;
    const deltas = result.deltas[scenario] ?? [];
    out.push(`### Scenario: ${scenario}`, "");
    out.push(
      "Startup counts per owner, candidate / vanilla (delta in parentheses).",
      "",
    );
    out.push(
      "| Owner | syncSpawn | bigSyncFs | asyncSpawn |",
      "|---|---:|---:|---:|",
    );
    for (const row of deltas) {
      out.push(
        `| ${ownerCell(row.owner)} | ${countCell(
          s.candidate.owners[row.owner]?.syncSpawn ?? 0,
          s.vanilla.owners[row.owner]?.syncSpawn ?? 0,
          row.delta.syncSpawn,
        )} | ${countCell(
          s.candidate.owners[row.owner]?.bigSyncFs ?? 0,
          s.vanilla.owners[row.owner]?.bigSyncFs ?? 0,
          row.delta.bigSyncFs,
        )} | ${countCell(
          s.candidate.owners[row.owner]?.asyncSpawn ?? 0,
          s.vanilla.owners[row.owner]?.asyncSpawn ?? 0,
          row.delta.asyncSpawn,
        )} |`,
      );
    }
    out.push(
      `| **total** | ${countCell(
        s.candidate.total.syncSpawn,
        s.vanilla.total.syncSpawn,
        s.candidate.total.syncSpawn - s.vanilla.total.syncSpawn,
      )} | ${countCell(
        s.candidate.total.bigSyncFs,
        s.vanilla.total.bigSyncFs,
        s.candidate.total.bigSyncFs - s.vanilla.total.bigSyncFs,
      )} | ${countCell(
        s.candidate.total.asyncSpawn,
        s.vanilla.total.asyncSpawn,
        s.candidate.total.asyncSpawn - s.vanilla.total.asyncSpawn,
      )} |`,
    );
    out.push("");
    out.push(
      `Startup phase only: candidate syncSpawn ${s.candidate.startup.syncSpawn}, bigSyncFs ${s.candidate.startup.bigSyncFs}, asyncSpawn ${s.candidate.startup.asyncSpawn}; idle phase: ${s.candidate.idle.syncSpawn} / ${s.candidate.idle.bigSyncFs} / ${s.candidate.idle.asyncSpawn}. Ready in ${fmt(s.candidate.startupMs)} ms (vanilla ${fmt(s.vanilla.startupMs)} ms), ${s.candidate.samples} sampler ticks, phase boundary from the ${s.candidate.phaseSource === "probe" ? "probe" : "runner's clock"}.`,
      "",
    );
    const worst = Number(meta.runs) > 1 ? " (worst over the runs)" : "";
    out.push(
      `Event-loop blocks${worst} (candidate): ${s.candidate.blocks.over20} gaps over 20 ms, ${s.candidate.blocks.over75} over ${blockGateMs} ms, ${s.candidate.blocks.qualifiedOver75} qualified over ${blockGateMs} ms, worst ${fmt(s.candidate.blocks.maxMs, 1)} ms. Vanilla: ${s.vanilla.blocks.over20} over 20 ms, worst ${fmt(s.vanilla.blocks.maxMs, 1)} ms.`,
      "",
    );
    const sites = s.candidate.callSites;
    const owned = sites.filter((x) => !NON_EXTENSION_OWNERS.includes(x.owner));
    if (!owned.length) {
      out.push(
        "No sync subprocess, async subprocess or large sync fs operation was counted for the extension under test in this scenario (pi's own and node's events are listed below for context).",
        "",
      );
    }
    if (sites.length) {
      out.push(
        "| Owner | Counter | Phase | Call site | Count | Max ms | Total ms | Max KiB |",
        "|---|---|---|---|---:|---:|---:|---:|",
      );
      for (const x of sites.slice(0, 20)) {
        out.push(
          `| ${ownerCell(x.owner)} | ${x.kind} | ${x.phase} | \`${x.callSite ?? "n/a"}\` | ${x.count} | ${fmt(x.maxMs, 2)} | ${fmt(x.totalMs, 1)} | ${x.kind === "bigSyncFs" ? fmt(x.maxKb) : ""} |`,
        );
      }
      out.push("");
    } else {
      out.push(
        "No sync subprocess, async subprocess or large sync fs operation was counted in this scenario.",
        "",
      );
    }
    const blocks = s.candidate.blocks.items;
    if (blocks.length) {
      out.push(
        "| Block ms | CPU ms | Owner | Attributed by | Phase | Call site |",
        "|---:|---:|---|---|---|---|",
      );
      for (const b of blocks.slice(0, 15)) {
        out.push(
          `| ${fmt(b.ms, 1)} | ${b.cpuMs === null ? "n/a" : fmt(b.cpuMs, 1)} | ${ownerCell(b.owner)} | ${b.ownerFrom ?? "any"} | ${b.phase} | \`${b.callSite ?? "n/a"}\` |`,
        );
      }
      out.push("");
    }
  }
  if (Number(meta.runs) < 2) {
    out.push(
      "Note: one run per configuration. Counts are deterministic, so one run is enough for a count gate; `--runs 2` shows that a count repeats.",
      "",
    );
  }
  return `${out.join("\n")}\n`;
}

/**
 * @param {FreezeReportInput} input
 */
export function renderFreezeJson(input) {
  const { result } = input;
  /** @type {Record<string, unknown>} */
  const scenarios = {};
  for (const [name, s] of Object.entries(result.scenarios)) {
    scenarios[name] = {
      candidate: s.candidate,
      vanilla: s.vanilla,
      runs: s.runs,
      delta: result.deltas[name],
    };
  }
  return {
    schema: "pi-memory-budget/freeze/1",
    reportOnly: true,
    meta: result.meta,
    scenarios,
  };
}
