// Runs the (configuration x case x run) matrix sequentially: never more than
// one pi process at a time.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluate } from "./budget.mjs";
import { caseShape, caseSizeMultiplier } from "./cases.mjs";
import { ensureFixture } from "./fixture.mjs";
import { GC_HARNESS, piVersion, resolveIsolation, resolvePi } from "./pi.mjs";
import { hasSmaps, measurePlatform } from "./platform.mjs";
import { measureRun } from "./runner.mjs";
import { runSetup } from "./setup.mjs";

/**
 * @typedef {object} Hooks
 * @property {(msg: string) => void} [log]
 * @property {typeof measureRun} [measure] injectable for tests
 */

/**
 * @param {import("./config.mjs").ResolvedOptions} o
 * @param {Hooks} [hooks]
 */
export async function runBudget(o, hooks = {}) {
  const log = hooks.log ?? (() => {});
  const measure = hooks.measure ?? measureRun;
  const defaultPi = resolvePi({ pi: o.pi, cwd: o.cwd });
  /** @param {string | undefined} cmd @param {string} source */
  const explicitPi = (cmd, source) => {
    if (cmd === undefined) return defaultPi;
    return { ...resolvePi({ pi: cmd, cwd: o.cwd }), source };
  };
  // The vanilla no-extension reference and a baseline-extension build are the
  // reference side; candidate extensions run on the candidate pi. With no
  // extension at all this is the pi-core comparison mode: baseline pi versus
  // candidate pi, measured through exactly the same matrix and checks.
  const referencePi = explicitPi(o.baselinePi, "--baseline-pi");
  const candidatePi = explicitPi(o.candidatePi, "--candidate-pi");
  /** @param {{command: string, args: string[]}} x @param {{command: string, args: string[]}} y */
  const sameCommand = (x, y) =>
    x.command === y.command && x.args.join("\u0000") === y.args.join("\u0000");
  const samePi = sameCommand(referencePi, candidatePi);
  /** @type {Map<string, string>} */
  const versionCache = new Map();
  /** @param {{command: string, args: string[]}} spec */
  const versionOf = async (spec) => {
    const key = `${spec.command}\u0000${spec.args.join("\u0000")}`;
    let v = versionCache.get(key);
    if (v === undefined) {
      v = await piVersion(spec, o.cwd);
      versionCache.set(key, v);
    }
    return v;
  };
  const referenceVersion = await versionOf(referencePi);
  const candidateVersion = samePi
    ? referenceVersion
    : await versionOf(candidatePi);
  if (samePi) {
    log(
      `pi ${referenceVersion} (${referencePi.source}: ${referencePi.command})`,
    );
  } else {
    log(
      `vanilla/baseline pi ${referenceVersion} (${referencePi.source}: ${referencePi.command})`,
    );
    log(
      `candidate pi ${candidateVersion} (${candidatePi.source}: ${candidatePi.command})`,
    );
  }
  // Isolation flags come from the pis themselves (issue #34): a flag the CLI
  // does not advertise kills the process before it says anything, and when the
  // two sides are different builds the intersection is passed to both, so the
  // comparison isolates exactly as much on each side.
  const isoSides = [
    { name: samePi ? "pi" : "vanilla/baseline pi", pi: referencePi },
    ...(samePi ? [] : [{ name: "candidate pi", pi: candidatePi }]),
  ];
  const { selection: isolation, notes: isolationNotes } =
    await resolveIsolation(isoSides, o.cwd);
  for (const note of isolationNotes) log(note);
  log(`isolation: ${isolation.flags.join(" ")} (${isolation.source})`);
  // Issue #10: the checks read the deduplicated metric where smaps exists.
  // Everywhere else the sampler can only sum RSS, which charges a forked node
  // child for the node binary pi already maps, so nothing is decided there.
  const metric = hasSmaps() ? "dedup" : "rss";
  const reportOnly = !hasSmaps();
  log(
    metric === "dedup"
      ? "metric: deduplicated RSS (shared file-backed pages counted once), summed RSS reported alongside"
      : `metric: summed RSS only (${measurePlatform()} has no /proc/<pid>/smaps): checks are report-only, exit 0 unless the run itself fails`,
  );

  /** @type {Record<string, { file: string, bytes: number, shape: import("./fixture.mjs").FixtureShape, targetMb: number } | null>} */
  const sessions = {};
  for (const c of o.cases) {
    if (c === "fresh") {
      sessions[c] = null;
      continue;
    }
    // long/long2x are the traditional generic cases and can be re-shaped for
    // experiments; the shape-specific cases are fixed so several shapes can be
    // compared side by side in one run.
    const shape = c === "long" || c === "long2x" ? o.shape : caseShape(c);
    if (shape === null) throw new Error(`case ${c} has no fixture shape`);
    const mb = o.sessionMb * caseSizeMultiplier(c);
    const t = Date.now();
    const { file, generated } = ensureFixture(o.fixturesDir, mb, o.seed, shape);
    const bytes = fs.statSync(file).size;
    log(
      `fixture ${c}: ${file} (${(bytes / 1048576).toFixed(0)} MiB, shape ${shape}, ${generated ? `generated in ${((Date.now() - t) / 1000).toFixed(1)}s` : "cached"})`,
    );
    sessions[c] = { file, bytes, shape, targetMb: mb };
  }

  // The GC harness is a normal -e extension loaded in every configuration
  // alike, so its footprint cancels out of every delta.
  const harness = o.gc ? [GC_HARNESS] : [];
  if (o.gc)
    log("gc normalization: --expose-gc + harness extension in every pi run");

  /** @type {Record<string, { extensions: string[], pi: typeof referencePi }>} */
  const configs = {
    vanilla: { extensions: [], pi: referencePi },
    candidate: { extensions: o.extensions, pi: candidatePi },
  };
  if (o.baselineExtensions.length)
    configs.baseline = { extensions: o.baselineExtensions, pi: referencePi };

  /** @type {import("./budget.mjs").Measurements} */
  const measurements = {};
  for (const c of o.cases) {
    measurements[c] = {};
    for (const name of Object.keys(configs)) measurements[c][name] = [];
  }
  fs.mkdirSync(o.fixturesDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(o.fixturesDir, "work-"));
  const warmup = Math.max(0, o.warmup ?? 0);
  /** @type {{ case: string, config: "candidate", run: number, durationMs: number, steadyMb: number | null, exitT: number | null }[]} */
  const warmups = [];

  /**
   * One pi process for one case and configuration: the session copy, the setup
   * hook and the run itself. The measured runs and the warm-up share it, so a
   * warm-up cannot differ from the run it warms.
   * @param {{ c: string, name: string, config: { extensions: string[], pi: typeof referencePi }, run: number, warmUp?: boolean }} a
   * @returns {Promise<{ r: import("./runner.mjs").RunResult, sessionFile: string | null }>}
   */
  const measureOnce = async ({ c, name, config, run, warmUp = false }) => {
    const tag = warmUp ? `warmup-${run}` : String(run);
    let sessionFile = null;
    const src = sessions[c];
    if (src) {
      // pi may append to the session file: every run gets its own copy
      sessionFile = path.join(workDir, `${c}-${name}-${tag}.jsonl`);
      fs.copyFileSync(src.file, sessionFile, fs.constants.COPYFILE_FICLONE);
    }
    const env = { ...process.env, ...o.env };
    const setup = o.setup[c] ?? o.setup["*"];
    if (setup) {
      await runSetup(setup, o.cwd, {
        ...env,
        PMB_CASE: c,
        PMB_CONFIG: name,
        PMB_RUN: String(run),
        PMB_SESSION_FILE: sessionFile ?? "",
      });
    }
    const r = await measure({
      pi: config.pi,
      extensions: config.extensions,
      harnessExtensions: harness,
      gc: o.gc,
      sessionFile,
      cwd: o.cwd,
      env,
      windowSec: o.window,
      steadySec: Math.min(o.steadySeconds, o.window),
      settleMaxSec: o.settleMax,
      settleMinSec: o.settleMin,
      releaseSec: o.budgets.spikeReleaseSeconds,
      extraArgs: o.piArgs,
      isolationFlags: isolation.flags,
      metric,
    });
    return { r, sessionFile };
  };

  try {
    // runs outermost, so a slow drift of the machine hits every configuration alike
    for (let run = 1; run <= o.runs; run++) {
      for (const c of o.cases) {
        // Warm-up (issue #35): discarded candidate runs before the measured
        // runs of this case, same pi, arguments, environment, cwd, setup hook
        // and fixture. The candidate only — vanilla loads no extension graph,
        // so warming it would spend a window to warm nothing the delta sees.
        // Never counted, never gated; a warm-up that fails is a hard error,
        // because one whose result nobody checked could silently stop warming.
        if (run === 1) {
          for (let i = 1; i <= warmup; i++) {
            log(
              `warmup ${i}/${warmup} case=${c} config=candidate (discarded, not counted)`,
            );
            const started = Date.now();
            let out;
            try {
              out = await measureOnce({
                c,
                name: "candidate",
                config: configs.candidate,
                run: i,
                warmUp: true,
              });
            } catch (e) {
              throw new Error(
                `the warm-up run ${i}/${warmup} of ${c} failed: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
            if (out.sessionFile) fs.rmSync(out.sessionFile, { force: true });
            if (out.r.exitT !== null)
              throw new Error(
                `the warm-up run ${i}/${warmup} of ${c} ended before its window did (exited after ${out.r.exitT.toFixed(1)}s): a warm-up whose result is unchecked could silently stop warming anything.\n${out.r.stderrTail}`,
              );
            warmups.push({
              case: c,
              config: "candidate",
              run: i,
              durationMs: Date.now() - started,
              steadyMb: out.r.steadyMb,
              exitT: out.r.exitT,
            });
            log(
              `  warm-up: ${Date.now() - started} ms, steady ${out.r.steadyMb === null ? "not settled" : `${out.r.steadyMb.toFixed(1)} MB`} (not counted)`,
            );
          }
        }
        for (const [name, config] of Object.entries(configs)) {
          log(`run ${run}/${o.runs} case=${c} config=${name} (${o.window}s)`);
          const { r, sessionFile } = await measureOnce({
            c,
            name,
            config,
            run,
          });
          const anon =
            r.anonSteadyMb === null || r.anonSteadyMb === undefined
              ? ""
              : `, anon ${r.anonSteadyMb.toFixed(1)} + file ${(r.fileSteadyMb ?? 0).toFixed(1)} + shmem ${(r.shmemSteadyMb ?? 0).toFixed(1)}`;
          const summed =
            r.metric === "dedup"
              ? `, summed ${r.summedSteadyMb === null ? "n/a" : r.summedSteadyMb.toFixed(1)} MB`
              : "";
          log(
            `  ${r.settled ? `steady ${/** @type {number} */ (r.steadyMb).toFixed(1)} MB (settled at ${/** @type {number} */ (r.settleT).toFixed(0)}s, main ${/** @type {number} */ (r.mainSteadyMb).toFixed(1)} + children ${/** @type {number} */ (r.childrenSteadyMb).toFixed(1)}${anon}${summed})` : "never settled"}, spike ${r.spikeMb.toFixed(1)} MB${r.metric === "dedup" ? ` (summed ${r.summedSpikeMb.toFixed(1)})` : ""}, max ping gap ${r.maxGapMs.toFixed(0)} ms`,
          );
          measurements[c][name].push(r);
          if (o.gc && r.gcReady === false)
            log(
              "  warning: GC harness did not report ready (pi without --expose-gc support?); steady may be garbage-timing noise",
            );
          if (sessionFile) fs.rmSync(sessionFile, { force: true });
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const result = evaluate(measurements, {
    budgets: o.budgets,
    waivers: o.waivers,
    windowSec: o.window,
    metric,
    reportOnly,
  });
  /** @type {Record<string, { bytes: number, shape: string, targetMb: number }>} */
  const fixtures = {};
  for (const [c, info] of Object.entries(sessions)) {
    if (info)
      fixtures[c] = {
        bytes: info.bytes,
        shape: info.shape,
        targetMb: info.targetMb,
      };
  }
  /** @param {typeof referencePi} spec @param {string} version */
  const describePi = (spec, version) => ({
    command: spec.command,
    args: spec.args,
    source: spec.source,
    version,
  });
  const meta = {
    piVersion: samePi
      ? referenceVersion
      : `${referenceVersion} (vanilla/baseline) / ${candidateVersion} (candidate)`,
    piSource: samePi ? referencePi.source : "multiple",
    pi: {
      reference: describePi(referencePi, referenceVersion),
      candidate: describePi(candidatePi, candidateVersion),
      comparison: o.baselinePi !== undefined || o.candidatePi !== undefined,
      same: samePi,
    },
    // The isolation the run achieved: flags passed, flags skipped with what
    // each one costs, per-pi probe results and whether the set was probed or
    // fell back to all of them. Partial isolation is recorded, never implied.
    isolation,
    fixtures,
    platform: `${measurePlatform()}-${process.arch}, node ${process.version}, ${os.cpus().length} cpus`,
    metric,
    reportOnly,
    runs: o.runs,
    // The one-off the run wanted out of the way, recorded: how many discarded
    // candidate runs per case, how long each took and how it ended. Optional
    // here (default 0): a warm-up costs a whole window, and steady RSS is the
    // number a session settles at, not the work of a first load.
    warmup: {
      count: warmup,
      configs: warmup > 0 ? ["candidate"] : [],
      runs: warmups,
    },
    windowSec: o.window,
    steadySec: Math.min(o.steadySeconds, o.window),
    sessionMb: o.sessionMb,
    settleMaxSec: o.settleMax,
    settleMinSec: o.settleMin,
    seed: o.seed,
    shape: o.shape,
    gc: o.gc,
    cases: o.cases,
    extensions: o.extensions,
    baselineExtensions: o.baselineExtensions,
    cwd: o.cwd,
    generatedAt: new Date().toISOString(),
  };
  return { measurements, result, meta };
}
