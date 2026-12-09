// budget.json loading and merging with CLI options.

import fs from "node:fs";
import path from "node:path";
import { UsageError } from "./args.mjs";
import { resolveBudgets } from "./budget.mjs";
import { CASES, DEFAULT_CASES, isCase } from "./cases.mjs";
import { FIXTURE_SHAPES } from "./fixture.mjs";
import { FREEZE_SCENARIOS, isFreezeScenario } from "./freeze-scenarios.mjs";

/**
 * @typedef {object} ConfigFile
 * @property {Record<string, number>} [budgets]
 * @property {Record<string, string | { reason: string }>} [waivers] budget key -> reason
 * @property {string[]} [extensions]
 * @property {string[]} [baselineExtensions]
 * @property {string} [cwd]
 * @property {Record<string, string>} [env]
 * @property {string | Record<string, string>} [setup] shell command, or case name ("*" for all) -> command
 * @property {string | Record<string, string>} [freezeSetup] the same for freeze
 *   scenarios ("fresh", "resume", "*"). A separate key, not a shared one: the
 *   two subcommands have different phases, and a hook written for the memory
 *   run's `fresh` must not silently run for the freeze run's `fresh`.
 * @property {number} [runs]
 * @property {number} [warmup] discarded candidate runs before the measured ones
 *   (default 1 for freeze, 0 for the memory run: see the README)
 * @property {number} [window]
 * @property {number} [steadySeconds]
 * @property {number} [settleMax]
 * @property {number} [settleMin]
 * @property {number} [sessionMb]
 * @property {string[]} [cases]
 * @property {number} [seed]
 * @property {import("./fixture.mjs").FixtureShape} [shape] shape override for long/long2x fixtures
 * @property {string} [baselinePi] pi command for vanilla/baseline configurations
 * @property {string} [candidatePi] pi command for the candidate configuration
 * @property {string[]} [piArgs]
 * @property {boolean} [gc] GC normalization (default true)
 * @property {Record<string, unknown>} [freeze] the freeze gate: scenarios, defaults,
 *   expect, thresholds and waivers. Validated by src/freeze-budget.mjs, which
 *   owns the section's shape; the memory run ignores it.
 */

const KNOWN = new Set([
  "budgets",
  "waivers",
  "extensions",
  "baselineExtensions",
  "cwd",
  "env",
  "setup",
  "freezeSetup",
  "runs",
  "warmup",
  "window",
  "steadySeconds",
  "settleMax",
  "settleMin",
  "sessionMb",
  "cases",
  "seed",
  "shape",
  "baselinePi",
  "candidatePi",
  "piArgs",
  "gc",
  "freeze",
  "$schema",
]);

/**
 * @param {string} file
 * @returns {ConfigFile}
 */
export function loadConfigFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(
      `cannot read config ${file}: ${e instanceof Error ? e.message : e}`,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new UsageError(`${file}: expected a JSON object`);
  for (const k of Object.keys(raw)) {
    if (!KNOWN.has(k))
      throw new UsageError(
        `${file}: unknown key "${k}" (known: ${[...KNOWN].join(", ")})`,
      );
  }
  if (raw.gc !== undefined && typeof raw.gc !== "boolean")
    throw new UsageError(`${file}: "gc" must be a boolean`);
  for (const k of ["runs", "warmup"]) {
    const v = raw[k];
    if (v === undefined) continue;
    const min = k === "runs" ? 1 : 0;
    if (!Number.isInteger(v) || v < min)
      throw new UsageError(
        `${file}: "${k}" must be an integer >= ${min}, got ${JSON.stringify(v)}`,
      );
  }
  return raw;
}

/**
 * @typedef {object} ResolvedOptions
 * @property {string[]} extensions absolute
 * @property {string[]} baselineExtensions absolute
 * @property {string} cwd absolute
 * @property {Record<string, string>} env
 * @property {Record<string, string>} setup case -> command ("*" = every case)
 * @property {Record<string, string>} freezeSetup freeze scenario -> command ("*" = every scenario)
 * @property {number} runs
 * @property {number} warmup discarded runs of the candidate config before the measured
 *   ones (CLI > config > the subcommand's default: 1 for freeze, 0 for the memory run)
 * @property {number} window
 * @property {number} steadySeconds
 * @property {number} settleMax
 * @property {number} settleMin
 * @property {number} sessionMb
 * @property {string[]} cases
 * @property {number} seed
 * @property {import("./fixture.mjs").FixtureShape} shape
 * @property {string | undefined} pi
 * @property {string | undefined} baselinePi
 * @property {string | undefined} candidatePi
 * @property {string[]} piArgs
 * @property {boolean} gc
 * @property {string} fixturesDir
 * @property {import("./budget.mjs").Budgets} budgets
 * @property {Record<string, string>} waivers
 * @property {Record<string, unknown> | undefined} freeze the raw freeze section, if any
 * @property {string | undefined} configPath the config file that was read (--record writes it)
 * @property {Record<string, unknown>} rawConfig the parsed config, so --record can
 *   round-trip it without losing keys it does not own
 */

/**
 * CLI values win over the config file, which wins over defaults. Relative
 * paths from the CLI resolve against the process cwd, from the config file
 * against the file's directory.
 * @param {import("./args.mjs").RunOptions} cli
 * @param {string} tmpdir
 * @param {{ runs?: number, warmup?: number }} [defaults] subcommand defaults, below a
 *   config value
 * @returns {ResolvedOptions}
 */
export function resolveOptions(cli, tmpdir, defaults = {}) {
  const cfgPath = cli.config ? path.resolve(cli.config) : undefined;
  const cfg = cfgPath ? loadConfigFile(cfgPath) : {};
  const cfgDir = cfgPath ? path.dirname(cfgPath) : process.cwd();
  /** @param {string[]} list @param {string} base */
  const abs = (list, base) => list.map((p) => path.resolve(base, p));

  const extensions = [
    ...abs(cfg.extensions ?? [], cfgDir),
    ...abs(cli.extensions, process.cwd()),
  ];
  const baselinePi = cli.baselinePi ?? cfg.baselinePi;
  const candidatePi = cli.candidatePi ?? cfg.candidatePi;
  const piComparison = baselinePi !== undefined || candidatePi !== undefined;
  if (extensions.length === 0 && !piComparison)
    throw new UsageError(
      "run needs at least one --extension <path> (or 'extensions' in the config); for a pi-vs-pi comparison pass --baseline-pi and/or --candidate-pi instead",
    );
  const cwd = cli.cwd
    ? path.resolve(cli.cwd)
    : cfg.cwd
      ? path.resolve(cfgDir, cfg.cwd)
      : process.cwd();

  /** @type {Record<string, string>} */
  const env = { ...(cfg.env ?? {}) };
  for (const e of cli.env) {
    const i = e.indexOf("=");
    env[e.slice(0, i)] = e.slice(i + 1);
  }
  /** @type {Record<string, string>} */
  const setup =
    typeof cfg.setup === "string"
      ? { "*": cfg.setup }
      : { ...(cfg.setup ?? {}) };
  for (const k of Object.keys(setup)) {
    if (k !== "*" && !isCase(k))
      throw new UsageError(
        `setup key "${k}" must be "*" or one of ${CASES.join(", ")}`,
      );
  }
  /** @type {Record<string, string>} */
  const freezeSetup =
    typeof cfg.freezeSetup === "string"
      ? { "*": cfg.freezeSetup }
      : { ...(cfg.freezeSetup ?? {}) };
  for (const k of Object.keys(freezeSetup)) {
    if (k !== "*" && !isFreezeScenario(k))
      throw new UsageError(
        `freezeSetup key "${k}" must be "*" or one of ${FREEZE_SCENARIOS.join(", ")}`,
      );
  }
  const cases = cli.cases ?? cfg.cases ?? [...DEFAULT_CASES];
  const bad = cases.filter((c) => !isCase(c));
  if (bad.length)
    throw new UsageError(`unknown case(s) in config: ${bad.join(", ")}`);
  const shape = cli.shape ?? cfg.shape ?? "default";
  if (!FIXTURE_SHAPES.includes(shape))
    throw new UsageError(
      `unknown fixture shape "${shape}" (expected ${FIXTURE_SHAPES.join(", ")})`,
    );
  const { budgets, waivers } = resolveBudgets(
    cfg.budgets,
    /** @type {Record<string, unknown> | undefined} */ (cfg.waivers),
  );

  return {
    extensions,
    baselineExtensions: [
      ...abs(cfg.baselineExtensions ?? [], cfgDir),
      ...abs(cli.baselineExtensions, process.cwd()),
    ],
    cwd,
    env,
    setup,
    freezeSetup,
    runs: cli.runs ?? cfg.runs ?? defaults.runs ?? 3,
    warmup: cli.warmup ?? cfg.warmup ?? defaults.warmup ?? 0,
    window: cli.window ?? cfg.window ?? 30,
    steadySeconds: cli.steadySeconds ?? cfg.steadySeconds ?? 10,
    settleMax: cli.settleMax ?? cfg.settleMax ?? 120,
    settleMin: cli.settleMin ?? cfg.settleMin ?? 30,
    sessionMb: cli.sessionMb ?? cfg.sessionMb ?? 200,
    cases,
    seed: cli.seed ?? cfg.seed ?? 1,
    shape,
    pi: cli.pi,
    baselinePi,
    candidatePi,
    piArgs: [...(cfg.piArgs ?? []), ...cli.piArgs],
    gc: cli.noGc ? false : cfg.gc !== false,
    fixturesDir: cli.fixturesDir
      ? path.resolve(cli.fixturesDir)
      : path.join(tmpdir, "pi-memory-budget"),
    budgets,
    waivers,
    freeze: /** @type {Record<string, unknown> | undefined} */ (cfg.freeze),
    configPath: cfgPath,
    rawConfig: /** @type {Record<string, unknown>} */ (cfg),
  };
}
