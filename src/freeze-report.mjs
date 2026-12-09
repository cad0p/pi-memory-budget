// Markdown and JSON rendering of a freeze run. Counts only; no verdict.

import { FREEZE_COUNTERS, NON_EXTENSION_OWNERS } from "./freeze.mjs";
import { freezeGatePhase } from "./freeze-scenarios.mjs";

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
  return NON_EXTENSION_OWNERS.includes(owner) ? `${owner}` : owner;
}

/** @param {number} n @param {number} vanilla @param {number} delta */
function countCell(n, vanilla, delta) {
  const tag = delta === 0 ? "" : ` (${signed(delta)})`;
  return `${n}${tag} / ${vanilla}`;
}

/**
 * @typedef {object} FreezeReportInput
 * @property {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @property {import("./freeze-budget.mjs").FreezeConfig | null} [gate] the validated
 *   freeze section; absent for a report-only run
 * @property {ReturnType<typeof import("./freeze-budget.mjs").evaluateFreeze> | null} [evaluation]
 */

/**
 * One per-owner table for one phase. The phase is in the heading, in the
 * summary only for the phase it belongs to: a single table mixing startup and
 * idle shows a count the gate does not read and hides the one it does.
 * @param {string[]} out
 * @param {string} title
 * @param {import("./freeze.mjs").FreezeDeltaRow[]} rows
 * @param {import("./freeze.mjs").FreezeSummary} candidate
 * @param {import("./freeze.mjs").FreezeSummary} vanilla
 * @param {string} phase
 */
function phaseTable(out, title, rows, candidate, vanilla, phase) {
  out.push(title, "");
  // The three base counters always; a step-3/4 counter only when the phase
  // counted one on either side, so a report does not grow ten empty columns.
  // A phase total is the sum of its owner buckets: only startup and idle have
  // a top-level shortcut, and the driver phases must not silently read it.
  /** @param {import("./freeze.mjs").FreezeSummary} s @returns {Record<string, number>} */
  const sum = (s) => {
    /** @type {Record<string, number>} */
    const out = {};
    for (const counts of Object.values(s.ownersByPhase[phase] ?? {}))
      for (const [k, v] of Object.entries(counts)) out[k] = (out[k] ?? 0) + v;
    return out;
  };
  const totalC = sum(candidate);
  const totalV = sum(vanilla);
  /** @param {Record<string, number> | undefined} c */
  const used = (c) =>
    FREEZE_COUNTERS.filter(
      (k) =>
        c?.[k] !== undefined ||
        totalC[k] !== undefined ||
        totalV[k] !== undefined,
    );
  const columns = FREEZE_COUNTERS.filter(
    (k) =>
      k === "syncSpawn" ||
      k === "asyncSpawn" ||
      k === "bigSyncFs" ||
      used(totalC).includes(k),
  );
  out.push(
    `| Owner | ${columns.join(" | ")} |`,
    `|---|${columns.map(() => "---:").join("|")}|`,
  );
  for (const row of rows) {
    const c = candidate.ownersByPhase[phase]?.[row.owner];
    const v = vanilla.ownersByPhase[phase]?.[row.owner];
    out.push(
      `| ${ownerCell(row.owner)} | ${columns
        .map((k) => countCell(c?.[k] ?? 0, v?.[k] ?? 0, row.delta[k] ?? 0))
        .join(" | ")} |`,
    );
  }
  out.push(
    `| **total** | ${columns
      .map((k) =>
        countCell(
          totalC[k] ?? 0,
          totalV[k] ?? 0,
          (totalC[k] ?? 0) - (totalV[k] ?? 0),
        ),
      )
      .join(" | ")} |`,
    "",
  );
}

/** @param {number | null | undefined} n @param {number} [d] @param {string} [unit] */
function num(n, d = 2, unit = "") {
  return typeof n === "number" && Number.isFinite(n)
    ? `${n.toFixed(d)}${unit}`
    : "n/a";
}

/**
 * The validity section: whether the host let this run measure a block at all,
 * signal by signal, and what the thresholds were. Printed for every run, not
 * only for a failing one: "we did not decide" is the verdict a reader must be
 * able to check.
 * @param {string[]} out
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @param {ReturnType<typeof import("./freeze-budget.mjs").evaluateFreeze> | null} [evaluation]
 *   the gate's own rows: the paragraph about a scenario's block row must be the
 *   row's verdict, never a second opinion printed next to it
 */
function validitySection(out, result, evaluation) {
  const validity = result.validity;
  if (!validity || !Object.keys(validity).length) return;
  const th = /** @type {Record<string, number> | undefined} */ (
    result.meta.validityThresholds
  );
  out.push("### Validity", "");
  out.push(
    "A block count decides only on a run the host let measure. Three independent signals, all recorded: the probe times a fixed amount of cpu work (wall time beyond its own cpu time is the host keeping the main thread off a core), vanilla pi counts its own qualified blocks in the same job (it loads no extension, so a block there is the host, not the code), and the runner reads the machine pressure around the run (`/proc/pressure/cpu`, load per core, hypervisor steal). Only valid runs can confirm a block; when too few are valid the block row is INCONCLUSIVE and the other counters still gate, because a subprocess count does not care how loaded the box was.",
    "",
  );
  if (th) {
    out.push(
      `Thresholds: calibration wall/cpu <= ${num(th.calibrationRatio, 2)}, vanilla qualified blocks <= ${num(th.vanillaQualifiedBlocks, 0)}, cpu pressure some <= ${num(th.cpuPressureSome10, 0, " %")} and full <= ${num(th.cpuPressureFull10, 0, " %")}, load per core <= ${num(th.loadPerCore, 2)}, steal <= ${num(th.stealShare * 100, 0, " %")}.`,
      "",
    );
  }
  out.push(
    "| Scenario | Run | Calibration wall/cpu | Vanilla blocks | cpu some/full % | load per core | steal % | Verdict |",
    "|---|---:|---:|---:|---:|---:|---:|---|",
  );
  for (const [scenario, v] of Object.entries(validity)) {
    for (const r of v.runs) {
      /** @param {string} id */
      const sig = (id) => r.signals.find((s) => s.id === id);
      const cal = sig("calibration");
      const vb = sig("vanillaBlocks");
      const cp = sig("cpuPressure");
      const ld = sig("load");
      const st = sig("steal");
      const run = result.scenarios[scenario]?.runs?.candidate?.[r.run - 1];
      const full = run?.pressure?.cpuFull10 ?? null;
      out.push(
        `| ${scenario} | ${r.run} | ${num(cal?.value)} | ${num(vb?.value, 0)} | ${num(cp?.value, 1)} / ${num(full, 1)} | ${num(ld?.value)} | ${typeof st?.value === "number" ? num(st.value * 100, 1) : "n/a"} | ${r.valid ? "VALID" : `INVALID (${r.failed.join(", ") || "no signal"})`} |`,
      );
    }
    out.push("");
    // The row, not a prediction of it: a clean run on a loaded host has no block
    // to confirm, so it PASSes while the host is invalid, and a sentence saying
    // "the block row is INCONCLUSIVE (exit 3)" next to a PASS row would be a
    // contradiction a reader cannot resolve.
    const row = evaluation?.checks.find(
      (c) => c.scenario === scenario && c.counter === "qualifiedBlocks",
    );
    const rowStatus = row
      ? `The block row is ${row.status}${row.status === "PASS" && row.measured === 0 ? " (nothing to confirm)" : ""}${row.status === "INCONCLUSIVE" ? " (exit 3)" : row.status === "FAIL" ? " (exit 1)" : ""}.`
      : "This run has no block row (report-only).";
    out.push(
      v.decides
        ? `**${scenario} decides**: ${v.reason}. ${rowStatus} Every other counter gates whatever the host was.`
        : `**${scenario} cannot decide a block no sync call spans**: ${v.reason}. ${rowStatus} Every other counter still gates, because a subprocess or large fs count does not care how loaded the box was.`,
      "",
    );
  }
}
/**
 * @param {FreezeReportInput} input
 * @returns {string}
 */
export function renderFreezeMarkdown(input) {
  const { result, evaluation } = input;
  const meta = result.meta;
  const blockGateMs = Number(meta.blockGateMs ?? 75);
  const out = [];
  out.push(
    `## Freeze check: ${evaluation ? evaluation.verdict : "REPORT-ONLY"}`,
    "",
  );
  out.push(
    `pi ${String(meta.piVersion)}, ${String(meta.platform)}, scenarios ${/** @type {string[]} */ (meta.scenarios).join(", ")}, ${String(meta.runs)} run(s) per configuration${Number(meta.runs) > 1 ? " (counts are the worst run, block figures the worst run, timings medians)" : ""}, idle tail ${String(meta.idleMs)} ms, big-sync-fs threshold ${String(meta.bigFsKb)} KiB.`,
    "",
  );
  out.push(
    `Counts are event counts, not timings, so they do not move with machine load. The probe is preloaded with \`NODE_OPTIONS=--import\` and armed by a one-shot token it deletes, so node processes pi spawns are never probed. \`startup\` ends at the first RPC \`get_state\` reply (pi answers only after sessions are bound); everything after it is \`idle\` and reported separately. The probe closes the phase itself; there is no runner-side fallback cut, because the runner measures from spawn and the probe from process start, and a cut across those two clocks silently charges idle work to startup. An event is attributed to the nearest \`package.json\` directory of the \`-e\` path it came from, its \`node_modules\` included; \`pi-core\`, \`node\` and \`unknown\` are reported and never charged to an extension. A dependency hoisted outside that directory (a pnpm store) cannot be traced to its user and lands in \`unknown\`: its call sites are listed, and the limitation is documented in the README.`,
    "",
  );
  const warmup =
    /** @type {{ count?: number, configs?: string[], jitiFsCache?: string, runs?: { durationMs: number, exitCode: number | null }[] } | undefined} */ (
      meta.warmup
    );
  if (warmup?.count) {
    const runs = warmup.runs ?? [];
    const total = runs.reduce((a, r) => a + r.durationMs, 0) / 1000;
    out.push(
      `Warm-up: ${warmup.count} discarded ${(warmup.configs ?? []).join("/")} run(s) per scenario before the measured ones (${runs.length} run(s), ${total.toFixed(1)} s, exit ${[...new Set(runs.map((r) => String(r.exitCode)))].join(", ")}), never counted and never gated: the first load of a graph pays jiti's cold transpile once per cache dir, which moves the timing-derived signals (blocks, calibration) on a fresh machine and not what a session repeats. jiti's file cache is ${warmup.jitiFsCache === "false" ? "OFF in this run (the runner's default, so every run transpiles and the warm-up cannot pre-warm that cache)" : `ON (JITI_FS_CACHE=${warmup.jitiFsCache}), so the warm-up pays the transpile once and the measured runs read it`}.`,
      "",
    );
  }
  const isolation =
    /** @type {{ skipped?: { flag: string, what: string }[], source?: string } | undefined} */ (
      meta.isolation
    );
  if (isolation?.skipped?.length)
    out.push(
      `Isolation is partial: ${isolation.skipped.map((s) => `\`${s.flag}\` (${s.what})`).join(", ")} is not advertised by this pi, so it was not passed to either configuration — both sides carry the same cost and the delta cancels it. \`meta.isolation\` names the pi that lacks each flag.`,
      "",
    );
  out.push(
    evaluation
      ? `The gate reads the scenario's own phase, candidate minus vanilla, per owner: \`syncSpawn\` and \`syncNonRegularRead\` are never acceptable unless an extension declares a maximum for them in \`freeze.expect\` (or waives the result with a reason), any other counter that is non-zero and undeclared FAILs with "declare the expected count", and a count below its maximum PASSes with a ratchet note. \`pi-core\`, \`node\` and \`unknown\` are never charged to an extension. Blocks of 20 ms up to just under ${blockGateMs} ms are advisory and never gate. \`qualifiedBlocks\` is judged only on runs whose own validity signals say the host was quiet (see *Validity* below), and a block no counted sync call spans must be seen in ${String(meta.repeat ?? 2)} valid runs before it can fail a build: a run that cannot decide returns INCONCLUSIVE, never a PASS from noise and never a FAIL from a loaded machine.`
      : `Report-only: this config has no \`freeze\` section, so nothing is gated and the exit code is 0 once the run measured everything. Add a \`freeze\` section (see the README) to turn these counts into a gate: \`syncSpawn\` = 0 in startup, no qualified block at or over ${blockGateMs} ms, and every other counter declared in \`freeze.expect\`.`,
    "",
  );
  if (evaluation) {
    out.push("### Gate", "");
    out.push(
      "| Owner | Scenario | Counter | Measured | Expected | Result |",
      "|---|---|---|---:|---:|---|",
    );
    for (const c of evaluation.checks) {
      const verdict =
        c.status === "WAIVED"
          ? `WAIVED (would FAIL): ${c.reason} — ${c.note ?? ""}`
          : c.status === "FAIL"
            ? `FAIL: ${c.note ?? "over its maximum"}`
            : c.status === "INCONCLUSIVE"
              ? `INCONCLUSIVE: ${c.note ?? "not measurable"}`
              : c.note
                ? `PASS: ${c.note}`
                : "PASS";
      out.push(
        `| ${ownerCell(c.owner)} | ${c.scenario} | ${c.counter} | ${c.measured} | ${c.expected === undefined ? "—" : c.expected} | ${verdict} |`,
      );
    }
    out.push("");
    if (!evaluation.checks.length)
      out.push(
        "No counter was declared and none was measured in the startup phase: nothing to gate.",
        "",
      );
  }
  validitySection(out, result, evaluation);
  for (const [scenario, s] of Object.entries(result.scenarios)) {
    if (!s) continue;
    out.push(`### Scenario: ${scenario}`, "");
    const delta = result.deltas[scenario];
    const gatePhase = freezeGatePhase(scenario);
    phaseTable(
      out,
      `Phase ${gatePhase}, candidate / vanilla (delta in parentheses). This is the phase a count gate reads for scenario ${scenario}.`,
      delta?.[gatePhase] ?? [],
      s.candidate,
      s.vanilla,
      gatePhase,
    );
    const idle = s.candidate.idle;
    const idleVanilla = s.vanilla.idle;
    const idleNonZero = FREEZE_COUNTERS.some(
      (k) => (idle[k] ?? 0) > 0 || (idleVanilla[k] ?? 0) > 0,
    );
    if (idleNonZero && gatePhase !== "idle") {
      phaseTable(
        out,
        "Idle phase (after the first RPC reply), reported and never gated: background work that lands here is not a freeze.",
        (delta?.idle ?? []).filter((x) =>
          FREEZE_COUNTERS.some((k) => (x.delta[k] ?? 0) !== 0),
        ),
        s.candidate,
        s.vanilla,
        "idle",
      );
    }
    out.push(
      s.candidate.phaseSource === "probe"
        ? `Phase boundary: the probe saw the first RPC reply ${fmt(s.candidate.startupMs)} ms after it loaded (vanilla ${fmt(s.vanilla.startupMs)} ms), ${s.candidate.samples} sampler ticks.`
        : "Phase boundary: the probe NEVER saw an RPC reply, so every event stays in the startup phase and the startup counts are an upper bound — not gate-able, and never silently mixed into idle.",
      "",
    );
    const run = s.candidate.run;
    if (run?.exitedDuringMeasurement) {
      const when =
        run.exitT === null
          ? "before the run ended"
          : `after ${(run.exitT * 1000).toFixed(0)} ms`;
      out.push(
        `pi exited ${when} (code ${String(run.code)}, signal ${String(run.signal)}): the idle phase is truncated and a crash is not a clean measurement.`,
        "",
      );
    }
    const worst = Number(meta.runs) > 1 ? " (worst over the runs)" : "";
    const band = s.candidate.blocks.byPhase[gatePhase];
    out.push(
      "Event-loop blocks" +
        worst +
        ` (${gatePhase} phase, candidate): ` +
        (band?.over20 ?? 0) +
        " gaps of at least 20 ms, " +
        (band?.overGate ?? 0) +
        " at or over " +
        blockGateMs +
        " ms, " +
        (band?.qualified ?? 0) +
        " qualified at or over " +
        blockGateMs +
        " ms, worst " +
        fmt(band?.maxMs ?? 0, 1) +
        " ms" +
        (s.candidate.blocks.dropped > 0
          ? ` (the probe hit its ${s.candidate.blocks.items.length} block cap and dropped ${s.candidate.blocks.dropped} more: the count above is a floor)`
          : "") +
        ". Vanilla: " +
        (s.vanilla.blocks.byPhase[gatePhase]?.overGate ?? 0) +
        " at or over " +
        blockGateMs +
        " ms, worst " +
        fmt(s.vanilla.blocks.byPhase[gatePhase]?.maxMs ?? 0, 1) +
        " ms.",
      "",
    );
    const sites = s.candidate.callSites;
    // moduleEvals is reported but never gated: every extension is evaluated
    // once, and calling that "offending work" would be false. providerState is
    // the factory-time state under owner `any`, not a call by the extension.
    const owned = sites.filter(
      (x) =>
        !NON_EXTENSION_OWNERS.includes(x.owner) &&
        x.kind !== "moduleEvals" &&
        x.kind !== "providerState",
    );
    if (!owned.length) {
      out.push(
        "No sync subprocess, synchronous non-regular fs read, async subprocess, large sync fs operation, identical rewrite, long-lived timer or pi-internal event was counted for the extension under test in this scenario (pi's own and node's events are listed below for context).",
        "",
      );
    }
    if (sites.length) {
      out.push(
        "| Owner | Counter | Phase | Call site | Count | Max ms | Total ms | Max KiB | Path |",
        "|---|---|---|---|---:|---:|---:|---:|---|",
      );
      for (const x of sites.slice(0, 20)) {
        out.push(
          `| ${ownerCell(x.owner)} | ${x.kind} | ${x.phase} | \`${x.callSite ?? "n/a"}\` | ${x.count} | ${fmt(x.maxMs, 2)} | ${fmt(x.totalMs, 1)} | ${x.kind === "bigSyncFs" ? fmt(x.maxKb) : ""} | ${x.path ? `\`${x.path}\`` : ""} |`,
        );
      }
      out.push("");
    } else {
      out.push("No counted event was attributed in this scenario.", "");
    }
    const blocks = s.candidate.blocks.items;
    if (blocks.length) {
      out.push(
        "| Block ms | CPU ms | Owner | Attributed by | Phase | Call site |",
        "|---:|---:|---|---|---|---|",
      );
      for (const b of blocks.slice(0, 15)) {
        out.push(
          `| ${fmt(b.ms, 1)} | ${b.cpuMs === null ? "n/a" : fmt(b.cpuMs, 1)} | ${ownerCell(b.owner)} | ${b.ownerFrom ?? "none"} | ${b.phase} | \`${b.callSite ?? "n/a"}\` |`,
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
  const { result, gate, evaluation } = input;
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
    schema: "pi-memory-budget/freeze/3",
    // reportOnly says whether anything decided: a run without a freeze section
    // is a measurement, not a verdict.
    reportOnly: !evaluation,
    verdict: evaluation ? evaluation.verdict : "REPORT-ONLY",
    gate: gate
      ? {
          scenarios: gate.scenarios,
          defaults: gate.defaults,
          expect: gate.expect,
          thresholds: gate.thresholds,
          repeat: gate.repeat,
          validity: gate.validity,
          waivers: gate.waivers,
          checks: evaluation?.checks ?? [],
          unusedWaivers: evaluation?.unusedWaivers ?? [],
        }
      : null,
    // validity: whether the host let this run decide a block count, per run and
    // signal. Recorded even for a report-only run: it is a fact about the
    // measurement, not about the gate.
    validity: result.validity ?? {},
    meta: result.meta,
    scenarios,
  };
}
