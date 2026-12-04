// Is a run quiet enough for its block count to mean anything?
//
// Counts of subprocesses and large sync fs calls are load-independent: they
// gate everywhere. A qualified block is a gap, and a descheduled process makes
// gaps with no help from any extension, so the block gate decides only on a run
// whose own measurements say the host was quiet. Three independent signals, all
// recorded, decide that; when they cannot (too few valid runs, an unavailable
// seam) the answer is INCONCLUSIVE, never PASS and never a FAIL invented from
// noise.
//
// Thresholds are numbers with data behind them, not taste: see the table in
// README.md ("Valid runs and the block gate") and the vault plan
// open-source/github/pi-memory-budget/plans/2026-12-03-deterministic-freeze-checks.

/**
 * @typedef {object} ValidityThresholds
 * @property {number} calibrationRatio max wall/cpu ratio of the probe's fixed
 *   CPU loop before the host counts as descheduling the main thread
 * @property {number} vanillaQualifiedBlocks max SPREAD of vanilla pi's own
 *   qualified blocks across the job's runs: vanilla loads no extension, so its
 *   block count is a property of pi on this host, and an absolute maximum of 0
 *   is not a validity rule (measured: on ubuntu-latest vanilla counts 1 in every
 *   run while the host is idle). What a loaded host produces is an ERRATIC
 *   count, and that is what this bounds.
 * @property {number} cpuPressureSome10 max /proc/pressure/cpu "some" avg10 (%)
 * @property {number} cpuPressureFull10 max /proc/pressure/cpu "full" avg10 (%)
 * @property {number} loadPerCore max 1-minute load average per logical cpu
 * @property {number} stealShare max share of busy cpu time taken by the
 *   hypervisor during the run (0..1)
 */

/**
 * Derived from two measured data sets (the table in the README, produced by
 * .github/workflows/freeze-validity.yml):
 * - ubuntu-latest CI (GitHub-hosted, 4 vCPU), quiet: load per core 0.16-0.55,
 *   "some" cpu pressure 0.0-4.8 %, calibration wall/cpu 1.00-1.23, steal 0,
 *   vanilla qualified blocks 1 in every one of 24 runs;
 * - a 10-core box at load 20-70, where every run must be INCONCLUSIVE: load per
 *   core 2.0-6.1, "some" pressure 40-79 %, calibration 1.6-6.2.
 * The limits sit between the two, and the vanilla signal is a SPREAD rather than
 * a maximum for the reason the first data set shows: pi's own startup blocks a
 * main thread for 75 ms and more on a 4-vCPU runner even when the host is idle,
 * so "vanilla counted 0" would make every CI run INCONCLUSIVE forever and the
 * gate would never enforce anything.
 * @type {ValidityThresholds}
 */
export const FREEZE_VALIDITY_DEFAULTS = Object.freeze({
  calibrationRatio: 3,
  vanillaQualifiedBlocks: 0,
  cpuPressureSome10: 20,
  cpuPressureFull10: 5,
  loadPerCore: 1.5,
  stealShare: 0.05,
});

/** @typedef {"calibration" | "vanillaBlocks" | "cpuPressure" | "load" | "steal"} ValiditySignalId */

/**
 * @typedef {object} ValiditySignal
 * @property {ValiditySignalId} id
 * @property {string} label
 * @property {number | null} value measured value, null when unavailable
 * @property {number | null} limit the threshold it is judged against
 * @property {boolean | null} ok null when the signal is unavailable (a platform
 *   without /proc/pressure, a probe without threadCpuUsage)
 * @property {string} detail
 */

/**
 * One run pair (vanilla run i, candidate run i) of one scenario.
 * @typedef {object} RunValidity
 * @property {number} run 1-based run index
 * @property {boolean} valid every available signal passed and at least one was
 *   available
 * @property {ValiditySignal[]} signals
 * @property {string[]} failed ids of the signals that invalidated the run
 */

/** @param {number | null | undefined} v @returns {v is number} */
const has = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * @param {{ startup?: { ratio?: number | null } | null } | null | undefined} calibration
 * @returns {number | null}
 */
function calibrationRatio(calibration) {
  const r = calibration?.startup?.ratio;
  return has(r) ? Number(r) : null;
}

/**
 * Judges one run pair. What makes a run invalid is stated signal by signal, so
 * the report can say which one, and a signal the platform cannot offer is
 * skipped rather than assumed quiet.
 * @param {import("./freeze.mjs").FreezeSummary} candidate
 * @param {import("./freeze.mjs").FreezeSummary} vanilla
 * @param {number} run 1-based
 * @param {ValidityThresholds} t
 * @param {{ vanillaBlocksSpread?: number | null }} [o] the spread of vanilla's
 *   own qualified blocks over the job's runs, the shape the vanilla signal reads
 * @returns {RunValidity}
 */
export function assessRun(candidate, vanilla, run, t, o = {}) {
  /** @type {ValiditySignal[]} */
  const signals = [];

  // 1. The in-process calibration: the same fixed CPU work, timed. Wall time
  // beyond its own cpu time is time the host kept the main thread off a core.
  const ratio = calibrationRatio(candidate.calibration);
  const vanillaRatio = calibrationRatio(vanilla.calibration);
  signals.push({
    id: "calibration",
    label: "calibration wall/cpu",
    value: ratio,
    limit: t.calibrationRatio,
    ok: ratio === null ? null : ratio <= t.calibrationRatio,
    detail:
      ratio === null
        ? "the probe could not time its own cpu loop (no process.threadCpuUsage)"
        : `fixed cpu loop: wall/cpu ${ratio.toFixed(2)} (vanilla ${vanillaRatio === null ? "n/a" : vanillaRatio.toFixed(2)})`,
  });

  // 2. Vanilla's own qualified blocks: vanilla loads no extension, so its count
  // is pi on this host. A quiet host gives the same count run after run (CI: 1
  // in all 24 runs on a 4-vCPU runner, because pi's own startup blocks); a
  // loaded one gives an erratic count. The spread across the job's runs is the
  // signal, computed in assessScenario and handed in here.
  const vBlocks = vanilla.blocks?.byPhase?.startup?.qualified;
  const spread = o.vanillaBlocksSpread;
  signals.push({
    id: "vanillaBlocks",
    label: "vanilla qualified blocks (spread)",
    value: has(vBlocks) ? Number(vBlocks) : null,
    limit: t.vanillaQualifiedBlocks,
    // A spread needs at least two runs to exist. With one run there is nothing
    // to compare against, and falling back to an absolute maximum would be the
    // rule the measurements refuted: pi's own startup blocks once even on an
    // idle runner, so an absolute zero would call every single-run job invalid
    // for a property of pi rather than of the host. Unavailable is the honest
    // answer, and the other signals still judge the run.
    ok: has(spread) ? Number(spread) <= t.vanillaQualifiedBlocks : null,
    detail: !has(vBlocks)
      ? "no vanilla block count for this run"
      : !has(spread)
        ? `vanilla pi counted ${vBlocks} qualified block(s) in startup with no extension loaded; a spread needs two runs, so this signal is unavailable here (--runs 2 measures it)`
        : `vanilla pi counted ${vBlocks} qualified block(s) in startup with no extension loaded; spread ${Number(spread)} over the job's runs (limit ${t.vanillaQualifiedBlocks})`,
  });

  // 3. Host pressure, read around the run by the runner. Absent on a platform
  // without /proc/pressure: unavailable, not quiet.
  const p = candidate.pressure;
  const some = p?.cpuSome10 ?? null;
  const full = p?.cpuFull10 ?? null;
  const load = p?.loadPerCore ?? null;
  const steal = p?.stealShare ?? null;
  signals.push({
    id: "cpuPressure",
    label: "cpu pressure some/full avg10",
    value: has(some) ? Number(some) : null,
    limit: t.cpuPressureSome10,
    ok: !has(some)
      ? null
      : some <= t.cpuPressureSome10 &&
        (!has(full) || full <= t.cpuPressureFull10),
    detail: has(some)
      ? `/proc/pressure/cpu some ${Number(some).toFixed(1)} % (limit ${t.cpuPressureSome10}), full ${has(full) ? `${Number(full).toFixed(1)} % (limit ${t.cpuPressureFull10})` : "n/a"}`
      : "no /proc/pressure/cpu on this platform",
  });
  signals.push({
    id: "load",
    label: "load per core",
    value: has(load) ? Number(load) : null,
    limit: t.loadPerCore,
    ok: has(load) ? load <= t.loadPerCore : null,
    detail: has(load)
      ? `1-minute load average / cpus ${Number(load).toFixed(2)} (limit ${t.loadPerCore})`
      : "no load average on this platform",
  });
  signals.push({
    id: "steal",
    label: "cpu steal share",
    value: has(steal) ? Number(steal) : null,
    limit: t.stealShare,
    ok: has(steal) ? steal <= t.stealShare : null,
    detail: has(steal)
      ? `hypervisor took ${(Number(steal) * 100).toFixed(1)} % of busy cpu during the run (limit ${(t.stealShare * 100).toFixed(0)} %)`
      : "no /proc/stat steal column on this platform",
  });

  const available = signals.filter((s) => s.ok !== null);
  const failed = signals.filter((s) => s.ok === false).map((s) => s.id);
  return {
    run,
    // No signal at all is not a quiet host: it is an unmeasured one.
    valid: available.length > 0 && failed.length === 0,
    signals,
    failed,
  };
}

/**
 * All run pairs of one scenario, and whether the scenario can decide its block
 * count at all: the block gate needs `repeat` valid runs (a one-off scheduler
 * hiccup on a quiet host must not fail a build), and a run the platform cannot
 * judge contributes nothing.
 * @param {import("./freeze.mjs").FreezeSummary[]} candidates
 * @param {import("./freeze.mjs").FreezeSummary[]} vanillas
 * @param {ValidityThresholds} t
 * @param {number} repeat
 * @returns {{ runs: RunValidity[], validRuns: number, repeat: number, decides: boolean, unavailable: string[], reason: string }}
 */
export function assessScenario(candidates, vanillas, t, repeat) {
  const n = Math.min(candidates.length, vanillas.length);
  /** @type {RunValidity[]} */
  const runs = [];
  /** @type {Set<string>} */
  const unavailable = new Set();
  // Vanilla's own block count is a property of pi on this host, not of the
  // extension: what a loaded host adds is variance, so the signal reads the
  // spread across the job's runs rather than an absolute maximum (see
  // FREEZE_VALIDITY_DEFAULTS for the CI data that forced this).
  const vCounts = vanillas
    .slice(0, n)
    .map((v) => v.blocks?.byPhase?.startup?.qualified)
    .filter(has);
  const spread =
    vCounts.length >= 2 ? Math.max(...vCounts) - Math.min(...vCounts) : null;
  for (let i = 0; i < n; i++) {
    const r = assessRun(candidates[i], vanillas[i], i + 1, t, {
      vanillaBlocksSpread: spread,
    });
    for (const s of r.signals) if (s.ok === null) unavailable.add(s.id);
    runs.push(r);
  }
  const validRuns = runs.filter((r) => r.valid).length;
  const decides = validRuns >= repeat;
  const failedOnce = new Set(runs.flatMap((r) => r.failed));
  let reason;
  if (decides) {
    reason = `${validRuns} of ${n} run(s) valid`;
  } else if (validRuns === 0) {
    reason = `no run was valid: ${[...failedOnce].join(", ") || "no validity signal available"}`;
  } else {
    reason = `${validRuns} of ${n} run(s) valid, need ${repeat} to confirm a block: ${[...failedOnce].join(", ") || "repeat not reached"}`;
  }
  return {
    runs,
    validRuns,
    repeat,
    decides,
    unavailable: [...unavailable],
    reason,
  };
}
