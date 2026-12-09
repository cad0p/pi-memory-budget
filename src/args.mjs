// Command line parsing for the pi-memory-budget CLI.

import { parseArgs } from "node:util";
import { CASES, isCase } from "./cases.mjs";
import { FIXTURE_SHAPES } from "./fixture.mjs";
import { FREEZE_SCENARIOS, isFreezeScenario } from "./freeze-scenarios.mjs";

export const USAGE = `pi-memory-budget: memory budgets for pi extensions

Usage:
  pi-memory-budget run [--extension <path>] [options]
  pi-memory-budget freeze [--extension <path>] [options]
  pi-memory-budget fixture --mb <n> --out <file.jsonl> [--seed <n>] [--shape <default|rewound|compacted>]

run options:
  --extension <path>           extension under test (repeatable, passed to pi as -e)
  --baseline-extension <path>  baseline build of the extension, e.g. from main (repeatable)
  --config <budget.json>       budgets, waivers, env, setup hooks (see README)
  --cwd <dir>                  working directory of pi (default: current directory)
  --env K=V                    extra environment variable for every pi process (repeatable)
  --runs <n>                   runs per configuration and case, median is used (default 3)
  --warmup <n>                 discarded runs of the candidate before the measured ones,
                               same pi/args/env/cwd/fixtures, never counted or gated
                               (default 0: steady RSS is measured after a forced-GC settle)
  --window <s>                 measurement window per run in seconds (default 30)
  --steady-seconds <s>         settled-window length for steady RSS (default 10)
  --settle-max <s>             cap on the quiescence wait; "not settled" past it (default 120)
  --settle-min <s>             no settle before this time; every run is forced-GC'd by then (default 30)
  --session-mb <n>             size of the long session fixture in MiB (default 200)
  --cases <list>               comma-separated subset of fresh,long,long2x,rewound,rewound2x,compacted
                               (default fresh,long,long2x; the rewind/compaction shapes are opt-in)
  --seed <n>                   fixture seed (default 1)
  --shape <shape>              fixture shape for long/long2x: default, rewound or compacted
                               (rewound/rewound2x/compacted cases always use their own shape)
  --pi <cmd>                   pi command (default: ./node_modules/.bin/pi of --cwd, then PATH)
  --baseline-pi <cmd>          pi command for the vanilla/baseline configuration (default: --pi)
  --candidate-pi <cmd>         pi command for the candidate configuration (default: --pi);
                               --baseline-pi and/or --candidate-pi compare pi builds when no
                               extension is given
  --pi-arg <arg>               extra argument for every pi process (repeatable)
  --no-gc                      do not start pi with --expose-gc and the GC harness
                               (default: on — steady is measured after forced GCs)
  --report <file.md>           write the markdown report
  --json <file.json>           write the JSON report
  --fixtures-dir <dir>         fixture cache (default: <tmpdir>/pi-memory-budget)
  --quiet                      no progress output on stderr

Exit code: 0 all budgets pass or are waived, 1 a budget FAILs, 2 usage or runtime error,
3 no FAIL but at least one check is INCONCLUSIVE (e.g. vanilla's own run spread
exceeds the budget, or a release could not be observed).
Checks read deduplicated RSS on Linux (shared file-backed pages counted once across
the process tree). Platforms without /proc/<pid>/smaps (macOS) cannot compute it:
there the checks are REPORT-ONLY and the exit code is 0 unless the run itself failed
(2). Pass/fail comes from the Linux run.

freeze options (a "freeze" section in --config turns the counts into a gate):
  --extension <path>           extension under test (repeatable, passed to pi as -e)
  --config <budget.json>       extensions, cwd, env, setup hooks, pi, session size
  --cwd <dir>                  working directory of pi (default: current directory)
  --scenarios <list>           comma-separated subset of fresh,resume (default both)
  --runs <n>                   runs per configuration (default 2: a block no sync call
                               spans must be seen in freeze.repeat valid runs to fail a build)
  --warmup <n>                 discarded candidate runs before the measured ones, same
                               pi/args/env/cwd/fixtures, never counted or gated (default 1:
                               the first load of a graph pays jiti's cold transpile once per
                               cache dir, which inflates the timing-derived signals —
                               qualified blocks and the probe's calibration ratio)
  --idle-ms <ms>               idle tail after the first RPC reply (default 2000)
  --session-mb <n>             size of the resumed session fixture in MiB (default 200)
  --big-fs-kb <n>              synchronous fs size threshold in KiB (default 256)
  --sample-ms <ms>             event-loop sampler interval (default 10)
  --seed <n>                   fixture seed (default 1)
  --shape <shape>              fixture shape of the resumed session (default default)
  --pi <cmd>, --pi-arg <arg>   pi command and extra arguments
  --env K=V                    extra environment variable for every pi process (repeatable)
  --report <file.md>, --json <file.json>, --fixtures-dir <dir>
  --record                     write the measured counts into freeze.expect in --config
  --quiet                      no progress output on stderr

freeze counts, per owner and per phase: sync subprocesses on the main thread
(spawnSync/execSync/execFileSync), async subprocesses started, and synchronous
fs reads/writes at or above --big-fs-kb. It also samples the event loop: gaps at
or over the block gate (freeze.thresholds.blockMs, default 75) qualified by
main-thread CPU or by a sync call the extension itself made are counted, and gaps
of 20 ms up to just under the gate are advisory and never gate. A block count is
the one counter that depends on the host, so it decides only on runs whose own
validity signals (calibration, vanilla's own block count, cpu pressure, load,
steal) say the host was quiet: otherwise the row is INCONCLUSIVE (exit 3), never
a PASS invented from noise and never a FAIL from a loaded machine.

With a "freeze" section in --config the run gates the startup phase, candidate
minus vanilla, per owner, and exits 1 when a count exceeds its maximum: 0 pass
or waived, 1 FAIL, 2 usage or runtime error (including a probe that did not
load), 3 INCONCLUSIVE (a count could not be measured, e.g. the probe never saw
the RPC reply). Without that section the run is report-only and exits 0.
`;

/**
 * @typedef {object} RunOptions
 * @property {string[]} extensions
 * @property {string[]} baselineExtensions
 * @property {string | undefined} config
 * @property {string | undefined} cwd
 * @property {string[]} env
 * @property {number | undefined} runs
 * @property {number | undefined} warmup discarded candidate runs before the measured
 *   ones (default 0 here: a warm-up costs a whole window, and steady RSS is measured
 *   after a forced-GC settle)
 * @property {number | undefined} window
 * @property {number | undefined} steadySeconds
 * @property {number | undefined} settleMax
 * @property {number | undefined} settleMin
 * @property {number | undefined} sessionMb
 * @property {string[] | undefined} cases
 * @property {number | undefined} seed
 * @property {import("./fixture.mjs").FixtureShape | undefined} shape
 * @property {string | undefined} pi
 * @property {string | undefined} baselinePi
 * @property {string | undefined} candidatePi
 * @property {string[]} piArgs
 * @property {string | undefined} report
 * @property {string | undefined} json
 * @property {string | undefined} fixturesDir
 * @property {boolean} noGc
 * @property {boolean} quiet
 */

/**
 * @param {string | undefined} v
 * @param {string} name
 * @param {{ min?: number, integer?: boolean }} [rule]
 */
function num(v, name, rule = {}) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (
    !Number.isFinite(n) ||
    (rule.integer && !Number.isInteger(n)) ||
    n < (rule.min ?? 0)
  ) {
    throw new UsageError(
      `--${name} must be ${rule.integer ? "an integer" : "a number"} >= ${rule.min ?? 0}, got "${v}"`,
    );
  }
  return n;
}

export class UsageError extends Error {}

/**
 * @typedef {object} FreezeArgs
 * @property {string[]} extensions
 * @property {string | undefined} config
 * @property {string | undefined} cwd
 * @property {string[]} env
 * @property {number | undefined} runs
 * @property {number | undefined} warmup discarded candidate runs per scenario before
 *   the measured ones (default 1: a fresh checkout's first load pays jiti's cold
 *   transpile, which inflates the timing-derived block and calibration signals once
 *   per machine, not once per session)
 * @property {number | undefined} sessionMb
 * @property {number | undefined} seed
 * @property {import("./fixture.mjs").FixtureShape | undefined} shape
 * @property {string | undefined} pi
 * @property {string[]} piArgs
 * @property {string | undefined} report
 * @property {string | undefined} json
 * @property {string | undefined} fixturesDir
 * @property {boolean} record write the measured counts into freeze.expect
 * @property {boolean} profile write a V8 CPU profile of the startup phase
 * @property {string | undefined} profileDir keep the profiles here (default: the
 *   run's temp dir, removed with it)
 * @property {boolean} scenariosGiven --scenarios was passed explicitly, so it wins
 *   over freeze.scenarios in the config
 * @property {boolean} quiet
 * @property {boolean} help
 * @property {("fresh" | "resume")[]} scenarios
 * @property {number} idleMs
 * @property {number | undefined} bigFsKb
 * @property {number} sampleMs
 */

/**
 * @param {string[]} argv arguments after the "freeze" subcommand
 * @returns {FreezeArgs}
 */
export function parseFreezeArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        extension: { type: "string", multiple: true },
        config: { type: "string" },
        cwd: { type: "string" },
        env: { type: "string", multiple: true },
        scenarios: { type: "string" },
        runs: { type: "string" },
        warmup: { type: "string" },
        "idle-ms": { type: "string" },
        "session-mb": { type: "string" },
        "big-fs-kb": { type: "string" },
        "sample-ms": { type: "string" },
        seed: { type: "string" },
        shape: { type: "string" },
        pi: { type: "string" },
        "pi-arg": { type: "string", multiple: true },
        report: { type: "string" },
        json: { type: "string" },
        "fixtures-dir": { type: "string" },
        record: { type: "boolean" },
        profile: { type: "boolean" },
        "profile-dir": { type: "string" },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const v = parsed.values;
  let scenarios = [...FREEZE_SCENARIOS];
  if (v.scenarios !== undefined) {
    scenarios = v.scenarios
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = scenarios.filter((s) => !isFreezeScenario(s));
    if (bad.length || scenarios.length === 0) {
      throw new UsageError(
        `--scenarios must be a comma-separated subset of ${FREEZE_SCENARIOS.join(",")}, got "${v.scenarios}"`,
      );
    }
  }
  for (const e of v.env ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(e))
      throw new UsageError(`--env expects K=V, got "${e}"`);
  }
  if (
    v.shape !== undefined &&
    !FIXTURE_SHAPES.includes(
      /** @type {import("./fixture.mjs").FixtureShape} */ (v.shape),
    )
  ) {
    throw new UsageError(
      `--shape must be one of ${FIXTURE_SHAPES.join(",")}, got "${v.shape}"`,
    );
  }
  return {
    extensions: v.extension ?? [],
    config: v.config,
    cwd: v.cwd,
    env: v.env ?? [],
    runs: num(v.runs, "runs", { min: 1, integer: true }),
    warmup: num(v.warmup, "warmup", { min: 0, integer: true }),
    sessionMb: num(v["session-mb"], "session-mb", { min: 1 }),
    seed: num(v.seed, "seed", { integer: true }),
    shape: /** @type {import("./fixture.mjs").FixtureShape | undefined} */ (
      v.shape
    ),
    pi: v.pi,
    piArgs: v["pi-arg"] ?? [],
    report: v.report,
    json: v.json,
    fixturesDir: v["fixtures-dir"],
    quiet: v.quiet ?? false,
    help: v.help ?? false,
    record: v.record ?? false,
    profile: v.profile ?? false,
    profileDir: v["profile-dir"],
    scenariosGiven: v.scenarios !== undefined,
    scenarios: /** @type {("fresh" | "resume")[]} */ (scenarios),
    idleMs: num(v["idle-ms"], "idle-ms", { min: 100 }) ?? 2000,
    // undefined, not 256: freeze.thresholds.bigSyncFsKb is the next default in
    // the chain, and a hard 256 here would silently override the config.
    bigFsKb: num(v["big-fs-kb"], "big-fs-kb", { min: 1 }),
    sampleMs: num(v["sample-ms"], "sample-ms", { min: 1 }) ?? 10,
  };
}

/**
 * @param {string[]} argv arguments after the "run" subcommand
 * @returns {RunOptions & { help: boolean }}
 */
export function parseRunArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        extension: { type: "string", multiple: true },
        "baseline-extension": { type: "string", multiple: true },
        config: { type: "string" },
        cwd: { type: "string" },
        env: { type: "string", multiple: true },
        runs: { type: "string" },
        warmup: { type: "string" },
        window: { type: "string" },
        "steady-seconds": { type: "string" },
        "settle-max": { type: "string" },
        "settle-min": { type: "string" },
        "session-mb": { type: "string" },
        cases: { type: "string" },
        seed: { type: "string" },
        shape: { type: "string" },
        pi: { type: "string" },
        "baseline-pi": { type: "string" },
        "candidate-pi": { type: "string" },
        "pi-arg": { type: "string", multiple: true },
        report: { type: "string" },
        json: { type: "string" },
        "fixtures-dir": { type: "string" },
        "no-gc": { type: "boolean" },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const v = parsed.values;
  let cases;
  if (v.cases !== undefined) {
    cases = v.cases
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = cases.filter((c) => !isCase(c));
    if (bad.length || cases.length === 0) {
      throw new UsageError(
        `--cases must be a comma-separated subset of ${CASES.join(",")}, got "${v.cases}"`,
      );
    }
  }
  for (const e of v.env ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(e))
      throw new UsageError(`--env expects K=V, got "${e}"`);
  }
  if (
    v.shape !== undefined &&
    !FIXTURE_SHAPES.includes(
      /** @type {import("./fixture.mjs").FixtureShape} */ (v.shape),
    )
  ) {
    throw new UsageError(
      `--shape must be one of ${FIXTURE_SHAPES.join(",")}, got "${v.shape}"`,
    );
  }
  return {
    extensions: v.extension ?? [],
    baselineExtensions: v["baseline-extension"] ?? [],
    config: v.config,
    cwd: v.cwd,
    env: v.env ?? [],
    runs: num(v.runs, "runs", { min: 1, integer: true }),
    warmup: num(v.warmup, "warmup", { min: 0, integer: true }),
    window: num(v.window, "window", { min: 1 }),
    steadySeconds: num(v["steady-seconds"], "steady-seconds", { min: 1 }),
    settleMax: num(v["settle-max"], "settle-max", { min: 1 }),
    settleMin: num(v["settle-min"], "settle-min", { min: 0 }),
    sessionMb: num(v["session-mb"], "session-mb", { min: 1 }),
    cases,
    seed: num(v.seed, "seed", { integer: true }),
    shape: /** @type {import("./fixture.mjs").FixtureShape | undefined} */ (
      v.shape
    ),
    pi: v.pi,
    baselinePi: v["baseline-pi"],
    candidatePi: v["candidate-pi"],
    piArgs: v["pi-arg"] ?? [],
    report: v.report,
    json: v.json,
    fixturesDir: v["fixtures-dir"],
    noGc: v["no-gc"] ?? false,
    quiet: v.quiet ?? false,
    help: v.help ?? false,
  };
}

/**
 * @param {string[]} argv arguments after the "fixture" subcommand
 * @returns {{ mb: number, out: string, seed: number, shape: import("./fixture.mjs").FixtureShape, cwd: string | undefined, help: boolean }}
 */
export function parseFixtureArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        mb: { type: "string" },
        out: { type: "string" },
        seed: { type: "string" },
        shape: { type: "string" },
        cwd: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const v = parsed.values;
  if (!v.help && (v.mb === undefined || v.out === undefined)) {
    throw new UsageError("fixture needs --mb <n> and --out <file.jsonl>");
  }
  const shape = v.shape ?? "default";
  if (
    !FIXTURE_SHAPES.includes(
      /** @type {import("./fixture.mjs").FixtureShape} */ (shape),
    )
  ) {
    throw new UsageError(
      `--shape must be one of ${FIXTURE_SHAPES.join(",")}, got "${shape}"`,
    );
  }
  return {
    mb: num(v.mb, "mb", { min: 0.01 }) ?? 0,
    out: v.out ?? "",
    seed: num(v.seed, "seed", { integer: true }) ?? 1,
    shape: /** @type {import("./fixture.mjs").FixtureShape} */ (shape),
    cwd: v.cwd,
    help: v.help ?? false,
  };
}
