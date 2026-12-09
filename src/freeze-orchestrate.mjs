// Runs the freeze matrix (scenario x configuration x run) sequentially: never
// more than one pi process at a time, exactly like the memory run.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureFixture } from "./fixture.mjs";
import {
  aggregateRuns,
  BLOCK_ADVISORY_MS,
  BLOCK_GATE_MS,
  freezeDelta,
  summarizeFreeze,
} from "./freeze.mjs";
import { extensionRoots, piRoots } from "./freeze-roots.mjs";
import { measureFreeze } from "./freeze-runner.mjs";
import { freezeGatePhase } from "./freeze-scenarios.mjs";
import {
  assessScenario,
  FREEZE_VALIDITY_DEFAULTS,
} from "./freeze-validity.mjs";
import { piVersion, resolveIsolation, resolvePi } from "./pi.mjs";
import { measurePlatform } from "./platform.mjs";
import { runSetup } from "./setup.mjs";

/**
 * @typedef {object} FreezeOptions
 * @property {string[]} extensions absolute
 * @property {string} cwd
 * @property {Record<string, string>} env
 * @property {Record<string, string>} setup scenario -> command ("*" = every scenario)
 *   freeze scenarios only: the memory run's setup keys are its own, so a
 *   setup.fresh written for the memory run cannot silently drive a freeze
 *   scenario, and a resume-only hook is expressible
 * @property {import("./freeze-scenarios.mjs").FreezeScenario[]} scenarios
 * @property {number} runs
 * @property {number} [warmup] discarded candidate runs before the measured ones of
 *   every scenario (default 1 from the CLI; see `--warmup`)
 * @property {number} sessionMb
 * @property {number} seed
 * @property {import("./fixture.mjs").FixtureShape} shape
 * @property {string | undefined} pi
 * @property {string[]} piArgs
 * @property {string} fixturesDir
 * @property {number} idleMs
 * @property {number} bigFsKb
 * @property {number} sampleMs
 * @property {number} [blockMs] the gate the per-phase block counts are banded at
 *   (`freeze.thresholds.blockMs`, default 75)
 * @property {number} [repeat] how many valid runs must confirm an unspanned
 *   block before it can fail a build (`freeze.repeat`, default 2)
 * @property {import("./freeze-validity.mjs").ValidityThresholds} [validity] the
 *   thresholds the run's own validity signals are judged against
 * @property {boolean} [profile] write a V8 CPU profile of the startup phase
 * @property {string} [profileDir] copy each profile here before the work dir
 *   (and with it the raw profile) is removed
 */

/**
 * One discarded warm-up run, kept for the report: what ran, how long it took and
 * how it ended. Never counted, never gated.
 * @typedef {object} WarmupRun
 * @property {string} scenario
 * @property {"candidate"} config the configuration warmed (the candidate: vanilla
 *   loads no extension graph)
 * @property {number} run 1-based index within the scenario
 * @property {number} durationMs wall time of the discarded run
 * @property {number | null} exitCode pi's exit code, null while it stayed up
 * @property {string | null} exitSignal
 * @property {number | null} readyMs first RPC reply, ms after spawn
 * @property {boolean} exitedDuringMeasurement pi was gone before the idle tail ended
 */

/**
 * @typedef {object} FreezeHooks
 * @property {(msg: string) => void} [log]
 * @property {typeof measureFreeze} [measure] injectable for tests
 */

/**
 * @typedef {object} FreezeResult
 * @property {Record<string, { candidate: import("./freeze.mjs").FreezeSummary, vanilla: import("./freeze.mjs").FreezeSummary, runs: { candidate: import("./freeze.mjs").FreezeSummary[], vanilla: import("./freeze.mjs").FreezeSummary[] } }>} scenarios
 * @property {Record<string, Record<string, ReturnType<typeof freezeDelta>>>} deltas
 *   per phase. A scenario's gate phase is what its count gate reads (startup for
 *   fresh/resume, reload/shutdown/timer for the drivers); the idle delta is
 *   reported, because background work that lands there is not a freeze.
 * @property {Record<string, ReturnType<typeof assessScenario>>} validity per
 *   scenario: every run pair's validity signals and whether the scenario can
 *   decide its block count at all
 * @property {Record<string, unknown>} meta
 */

/**
 * @param {FreezeOptions} o
 * @param {FreezeHooks} [hooks]
 * @returns {Promise<FreezeResult>}
 */
export async function runFreeze(o, hooks = {}) {
  const log = hooks.log ?? (() => {});
  const measure = hooks.measure ?? measureFreeze;
  const pi = resolvePi({ pi: o.pi, cwd: o.cwd });
  const version = await piVersion(pi, o.cwd);
  log(`pi ${version} (${pi.source}: ${pi.command})`);
  // The isolation flags are the ones this pi advertises, not the ones this
  // package was written against: a flag the CLI does not know kills the
  // process before the first reply (issue #34).
  const { selection: isolation, notes: isolationNotes } =
    await resolveIsolation([{ name: "pi", pi }], o.cwd);
  for (const note of isolationNotes) log(note);
  log(`isolation: ${isolation.flags.join(" ")} (${isolation.source})`);

  const roots = extensionRoots(o.extensions);
  const piDirs = piRoots(pi, o.cwd);
  // C4 compares rewrites where an extension would make them: pi's agent dir
  // (its cache files, the alias cache, the session index) and the run's cwd.
  // Both each root and its realpath: on macOS /var is a symlink to
  // /private/var, and the path a write carries may be either form.
  const c4Roots = [
    ...new Set(
      [
        path.join(os.homedir(), ".pi", "agent"),
        path.join(o.cwd),
        // The e2e suite points this at its scratch dir, so the C4 fixture never
        // writes into the repository or the real agent dir.
        ...(process.env.PMB_FREEZE_C4_EXTRA ?? "")
          .split(path.delimiter)
          .filter(Boolean),
      ].flatMap((p) => {
        try {
          return [p, fs.realpathSync(p)];
        } catch {
          return [p];
        }
      }),
    ),
  ];
  log(
    `owners: ${roots.map((r) => r.id).join(", ") || "(none)"}; pi core: ${piDirs.join(", ") || "(matched by path shape)"}`,
  );

  /** @type {Record<string, string | null>} */
  const sessions = {};
  for (const scenario of o.scenarios) {
    if (scenario !== "resume") {
      // Only resume opens a session; the driver scenarios start fresh and then
      // drive their phase, so a 200 MiB fixture would slow them for nothing.
      sessions[scenario] = null;
      continue;
    }
    const t = Date.now();
    const { file, generated } = ensureFixture(
      o.fixturesDir,
      o.sessionMb,
      o.seed,
      o.shape,
    );
    log(
      `fixture ${scenario}: ${file} (${(fs.statSync(file).size / 1048576).toFixed(0)} MiB, shape ${o.shape}, ${generated ? `generated in ${((Date.now() - t) / 1000).toFixed(1)}s` : "cached"})`,
    );
    sessions[scenario] = file;
  }

  fs.mkdirSync(o.fixturesDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(o.fixturesDir, "freeze-"));
  /** @type {FreezeResult["scenarios"]} */
  const scenarios = {};
  /** @type {string[]} */
  const profiles = [];
  /** @type {FreezeResult["validity"]} */
  const validity = {};
  const warmup = Math.max(0, o.warmup ?? 0);
  /** @type {WarmupRun[]} */
  const warmups = [];

  /**
   * One pi process for one scenario and configuration: the session copy, the
   * setup hook and the run itself. The measured runs and the warm-up go
   * through the same function, so a warm-up cannot differ from the run it
   * warms (same pi, arguments, environment, cwd and fixtures).
   * @param {{ scenario: import("./freeze-scenarios.mjs").FreezeScenario, name: "candidate" | "vanilla", run: number, warmUp?: boolean }} a
   * @returns {Promise<{ r: import("./freeze-runner.mjs").FreezeRun, sessionFile: string | null }>}
   */
  const measureOnce = async ({ scenario, name, run, warmUp = false }) => {
    const tag = warmUp ? `warmup-${run}` : String(run);
    const extensions = name === "candidate" ? o.extensions : [];
    let sessionFile = null;
    const src = sessions[scenario];
    if (src) {
      // The session copy and the probe's event file must never share a
      // name: the runner clears the event file before it spawns pi.
      sessionFile = path.join(
        workDir,
        `${scenario}-${name}-${tag}.session.jsonl`,
      );
      fs.copyFileSync(src, sessionFile, fs.constants.COPYFILE_FICLONE);
    }
    const setup = o.setup[scenario] ?? o.setup["*"];
    const env = { ...process.env, ...o.env };
    if (setup)
      await runSetup(setup, o.cwd, {
        ...env,
        PMB_CASE: scenario,
        PMB_CONFIG: name,
        PMB_RUN: String(run),
        PMB_SESSION_FILE: sessionFile ?? "",
      });
    const r = await measure({
      pi,
      extensions,
      sessionFile,
      cwd: o.cwd,
      env,
      outFile: path.join(workDir, `${scenario}-${name}-${tag}.events.jsonl`),
      roots,
      piRoots: piDirs,
      c4Roots,
      idleMs: o.idleMs,
      bigFsKb: o.bigFsKb,
      sampleMs: o.sampleMs,
      extraArgs: o.piArgs,
      isolationFlags: isolation.flags,
      // A warm-up is discarded, so a profile of it would only overwrite the
      // measured runs' files.
      profile: warmUp ? false : o.profile,
      scenario,
      script:
        scenario === "turn"
          ? [{ text: "pmb-ok", sync: true }]
          : scenario === "child"
            ? [
                {
                  tool: "Agent",
                  args: {
                    prompt: "Reply with ok",
                    description: "freeze child",
                    subagent_type: "general-purpose",
                  },
                },
                { text: "child-ok" },
                { text: "parent-done" },
              ]
            : undefined,
    });
    return { r, sessionFile };
  };

  try {
    for (const scenario of o.scenarios) {
      /** @type {Record<"candidate" | "vanilla", import("./freeze.mjs").FreezeSummary[]>} */
      const collected = { candidate: [], vanilla: [] };
      // Warm-up (issue #35): discarded candidate runs before any measured run
      // of this scenario. The candidate only: vanilla loads no extension
      // graph, so the files it evaluates are pi's own bundle and this
      // package's harness, none of them inside the measured roots — a warm-up
      // for it would spend a run to warm nothing the delta can see. Never
      // counted, never gated; a warm-up that crashes is a hard error, because
      // one whose result nobody checked could silently stop warming anything.
      for (let i = 1; i <= warmup; i++) {
        log(
          `warmup ${i}/${warmup} scenario=${scenario} config=candidate (discarded, not counted)`,
        );
        const started = Date.now();
        let out;
        try {
          out = await measureOnce({
            scenario,
            name: "candidate",
            run: i,
            warmUp: true,
          });
        } catch (e) {
          throw new Error(
            `the warm-up run ${i}/${warmup} of ${scenario} failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        const { r } = out;
        if (out.sessionFile) fs.rmSync(out.sessionFile, { force: true });
        const record = {
          scenario,
          config: /** @type {"candidate"} */ ("candidate"),
          run: i,
          durationMs: Date.now() - started,
          exitCode: r.exitCode,
          exitSignal: r.exitSignal,
          readyMs: r.readyMs,
          exitedDuringMeasurement: r.exitedDuringMeasurement,
        };
        if (r.exitedDuringMeasurement || !r.probed)
          throw new Error(
            `the warm-up run ${i}/${warmup} of ${scenario} did not measure a live pi (code ${String(r.exitCode)}, signal ${String(r.exitSignal)}${r.probed ? "" : ", the probe never loaded"}): a warm-up whose result is unchecked could silently stop warming anything. Fix the candidate before the gate can mean anything.
${r.stderrTail}`,
          );
        warmups.push(record);
        log(
          `  warm-up: ${record.durationMs} ms, first reply ${r.readyMs === null ? "n/a" : `${r.readyMs.toFixed(0)} ms`}, exit ${String(r.exitCode)} (not counted)`,
        );
      }
      for (let run = 1; run <= o.runs; run++) {
        for (const name of /** @type {const} */ (["vanilla", "candidate"])) {
          log(
            `run ${run}/${o.runs} scenario=${scenario} config=${name} (idle tail ${o.idleMs} ms)`,
          );
          const { r, sessionFile } = await measureOnce({ scenario, name, run });
          if (r.profileFile) {
            if (o.profileDir) {
              fs.mkdirSync(o.profileDir, { recursive: true });
              const dest = path.join(
                o.profileDir,
                `${scenario}-${name}-${run}.cpuprofile`,
              );
              fs.copyFileSync(r.profileFile, dest);
              profiles.push(dest);
            } else {
              profiles.push(r.profileFile);
            }
          }
          const s = summarizeFreeze(r.events, {
            blockMs: o.blockMs,
            pressure: r.pressure,
            run: {
              exitT: r.exitT,
              code: r.exitCode,
              signal: r.exitSignal,
              exitedDuringMeasurement: r.exitedDuringMeasurement,
            },
          });
          if (s.phaseSource === "none")
            log(
              "  warning: the probe never saw an RPC reply; every event stays in the startup phase, so those counts are an upper bound",
            );
          if (r.exitedDuringMeasurement)
            log(
              `  warning: pi exited ${r.exitT === null ? "" : `after ${(r.exitT * 1000).toFixed(0)} ms `}(code ${String(r.exitCode)}, signal ${String(r.exitSignal)}) before the idle tail ended: the idle phase is truncated`,
            );
          if (!s.probeReady) {
            throw new Error(
              `the freeze probe did not load in the ${name} run of ${scenario}: no probe event, so no count can be trusted\n${r.stderrTail}`,
            );
          }
          collected[name].push(s);
          log(
            `  ready ${s.startupMs === null ? "n/a" : `${s.startupMs.toFixed(0)} ms`}, startup syncSpawn ${s.startup.syncSpawn} asyncSpawn ${s.startup.asyncSpawn} bigSyncFs ${s.startup.bigSyncFs}, idle syncSpawn ${s.idle.syncSpawn}, blocks ${s.blocks.over20} over 20 ms / ${s.blocks.over75} over 75 ms (max ${s.blocks.maxMs.toFixed(0)} ms)`,
          );
          if (sessionFile) fs.rmSync(sessionFile, { force: true });
        }
      }
      scenarios[scenario] = {
        candidate: aggregateRuns(collected.candidate),
        vanilla: aggregateRuns(collected.vanilla),
        runs: collected,
      };
      validity[scenario] = assessScenario(
        collected.candidate,
        collected.vanilla,
        o.validity ?? FREEZE_VALIDITY_DEFAULTS,
        Math.max(1, o.repeat ?? 2),
      );
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  /** @type {FreezeResult["deltas"]} */
  const deltas = {};
  for (const [scenario, s] of Object.entries(scenarios)) {
    // The scenario's own gate phase first, then the two reporting phases, so a
    // driver scenario's counts are judged where they happened.
    const phases = [...new Set([freezeGatePhase(scenario), "startup", "idle"])];
    deltas[scenario] = Object.fromEntries(
      phases.map((phase) => [
        phase,
        freezeDelta(s.candidate, s.vanilla, phase),
      ]),
    );
  }

  const meta = {
    piVersion: version,
    piSource: pi.source,
    piCommand: { command: pi.command, args: pi.args },
    // What the run did about isolation: the flags passed, the ones this pi
    // does not advertise and why (each with what the measurement loses), and
    // whether the set came from `pi --help` or the fallback. A reader of a
    // report must be able to see that the isolation was partial.
    isolation,

    platform: `${measurePlatform()}-${process.arch}, node ${process.version}`,
    scenarios: o.scenarios,
    runs: o.runs,
    // What the run did about the one-off: how many discarded runs, per
    // scenario and configuration, how long each took and how it ended. A
    // warm-up is part of the measurement's conditions, so a reader must be
    // able to see it happened (issue #35).
    warmup: {
      count: warmup,
      configs: warmup > 0 ? ["candidate"] : [],
      // What a warm-up can actually warm. The freeze runner forces jiti's
      // file cache off by default, and with no cache there is no transpiled
      // artifact to persist: every run transpiles. `--env JITI_FS_CACHE=1`
      // (what pi-steering passes) puts the transpile in play, and the warm-up
      // then removes it from the measured run.
      jitiFsCache: o.env.JITI_FS_CACHE ?? "false",
      runs: warmups,
    },
    idleMs: o.idleMs,
    bigFsKb: o.bigFsKb,
    sampleMs: o.sampleMs,
    blockGateMs: o.blockMs ?? BLOCK_GATE_MS,
    repeat: Math.max(1, o.repeat ?? 2),
    validityThresholds: o.validity ?? FREEZE_VALIDITY_DEFAULTS,
    blockAdvisoryMs: BLOCK_ADVISORY_MS,
    profiles,
    sessionMb: o.sessionMb,
    seed: o.seed,
    shape: o.shape,
    extensions: o.extensions,
    owners: roots.map((r) => ({ id: r.id, root: r.root })),
    piRoots: piDirs,
    cwd: o.cwd,
    generatedAt: new Date().toISOString(),
  };
  return { scenarios, deltas, validity, meta };
}
