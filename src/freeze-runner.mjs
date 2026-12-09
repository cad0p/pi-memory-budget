// Runs one pi process with the freeze probe loaded and collects its events.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { sleep, stopChild, track } from "./child.mjs";
import { hostSnapshot, pressureOf } from "./freeze-pressure.mjs";
import { buildPiArgs } from "./pi.mjs";
import { PI_QUIET_ENV } from "./runner.mjs";

/** The preload probe, passed to pi through NODE_OPTIONS=--import. */
export const FREEZE_PROBE = fileURLToPath(
  new URL("./freeze-probe.mjs", import.meta.url),
);

/** The harness extension, loaded with -e in every freeze run (candidate and
 * vanilla alike): the seam for pi's model runtime and the scenario commands. */
export const FREEZE_HARNESS = fileURLToPath(
  new URL("./freeze-harness.js", import.meta.url),
);

/** The scripted provider, loaded with -e only in turn/child runs (candidate
 * and vanilla alike): the offline model those scenarios talk to. */
export const FREEZE_PROVIDER = fileURLToPath(
  new URL("./freeze-provider.js", import.meta.url),
);

/**
 * @typedef {object} FreezeEvent
 * @property {number} t ms since the probe loaded
 * @property {import("./freeze-scenarios.mjs").FreezePhase} phase
 * @property {string} kind "ready" | "phase" | "syncSpawn" | "asyncSpawn" | "bigSyncFs" | "syncNonRegularRead" | "block" | "summary"
 * @property {string} [owner] attributed owner id, "pi-core", "node", "unknown" or "any"
 * @property {string | null} [callSite] first frame inside the owner's root
 * @property {number} [ms] duration for the sync counters, measured gap for a block
 * @property {number | null} [cpuMs] main-thread CPU inside a measured gap
 * @property {boolean} [spanning] a recorded sync call covered at least half the gap
 * @property {number | null} [spanMs] that call's own duration: a call under the
 *   gate spans a gap without being a block itself
 * @property {boolean} [qualified] the block would count under the 75 ms gate rule
 * @property {boolean} [overGate] the gap is over the 75 ms gate
 * @property {number} [kb]
 * @property {string} [api]
 * @property {string} [command]
 * @property {string} [path]
 * @property {"char-device" | "fifo" | "socket"} [target] the type of a
 *   synchronous read target that is not a regular file
 * @property {string} [ownerFrom]
 * @property {string} [spanKind]
 * @property {string} [spanApi]
 * @property {string} [why]
 * @property {string} [to]
 * @property {"startup" | "idle"} [where] calibration: the phase it ran in
 * @property {number} [iterations] calibration: loop iterations
 * @property {number} [wallMs] calibration: wall time of the loop
 * @property {number | null} [ratio] calibration: wall / cpu, never under 1
 * @property {number} [checksum] calibration: keeps the loop from being optimized out
 * @property {number} [startupMs]
 * @property {number} [samples]
 * @property {number} [blocks]
 * @property {number} [blocksDropped]
 * @property {number} [pid]
 * @property {number} [count] a phase-end timer summary: timers still armed,
 *   or the providers present at the first session_start
 * @property {string} [seam] a harness seam report ("modelRuntime")
 * @property {boolean} [ok] that seam attached
 * @property {string} [detail] why it did not
 * @property {string} [provider] a registration's provider id
 * @property {string} [step] a harness phase step ("start" for a reload)
 */

/**
 * @typedef {object} FreezeSpec
 * @property {{ command: string, args: string[] }} pi
 * @property {string[]} extensions
 * @property {string | null} sessionFile
 * @property {string} cwd
 * @property {NodeJS.ProcessEnv} env
 * @property {string} outFile JSONL the probe appends its events to
 * @property {string[]} [isolationFlags] the isolation flags this pi advertises
 *   (from resolveIsolation; default: all of them)
 * @property {{ id: string, root: string }[]} roots
 * @property {string[]} piRoots
 * @property {string[]} [c4Roots] dirs whose writes are compared for identical
 *   rewrites (agent dir and cwd); absent means C4 is off
 * @property {number} [idleMs] idle tail after the first RPC reply (default 2000)
 * @property {number} [readyTimeoutMs] error when pi never answers (default 90000)
 * @property {number} [bigFsKb] sync fs size threshold in KiB (default 256)
 * @property {number} [sampleMs] probe's block sampler interval (default 10)
 * @property {string[]} [extraArgs]
 * @property {{ text?: string, tool?: string, args?: Record<string, unknown>, sync?: boolean }[]} [script]
 *   the scripted provider's answers, one per model request (turn/child only)
 * @property {string} [scenario] which scenario drives the run (default fresh):
 *   turn/child drive a scripted model turn; reload/shutdown/timer send the
 *   harness command after the first reply
 * @property {boolean} [profile] write a V8 CPU profile of the startup phase to
 *   <outFile>.cpuprofile (diagnostic; adds sampling overhead)
 */

/**
 * @typedef {object} FreezeRun
 * @property {FreezeEvent[]} events
 * @property {string} stderrTail
 * @property {number | null} readyMs first RPC reply, ms after spawn
 * @property {number | null} exitT seconds after spawn at which pi exited, null while it stayed up
 * @property {number | null} exitCode
 * @property {string | null} exitSignal
 * @property {boolean} exitedDuringMeasurement pi was gone before the idle tail ended
 * @property {number | null} pid
 * @property {boolean} probed whether the probe announced itself
 * @property {import("./freeze-pressure.mjs").HostPressure | null} pressure host
 *   pressure read just before the spawn and just after the process was gone
 * @property {string} outFile
 * @property {string | null} profileFile the .cpuprofile the probe wrote, if profiling
 */

/** A one-shot token: the probe deletes it, so node descendants are not probed. */
function token() {
  return `pmb-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
}

/**
 * Runs one pi process and returns the probe's events.
 * @param {FreezeSpec} spec
 * @returns {Promise<FreezeRun>}
 */
export async function measureFreeze(spec) {
  const idleMs = spec.idleMs ?? 2000;
  const readyTimeoutMs = spec.readyTimeoutMs ?? 90000;
  const scenario = spec.scenario ?? "fresh";
  const scripted = scenario === "turn" || scenario === "child";
  // The child scenario needs an extension to spawn it: vanilla loads none, so
  // its run answers a plain turn instead. The candidate-minus-vanilla delta is
  // then exactly what the extension's child costs, and the vanilla child phase
  // is honestly empty rather than a fake child with no spawner.
  const driveChild = scenario === "child" && spec.extensions.length > 0;
  const script =
    scenario === "child" && !driveChild
      ? [{ text: "pmb-ok", sync: true }]
      : spec.script;
  const args = [
    ...spec.pi.args,
    ...buildPiArgs({
      extensions: spec.extensions,
      // The harness and the scripted provider are not part of the measured
      // set: they are not in `roots`, so their frames attribute as
      // pi-core/unknown and cancel against vanilla.
      harnessExtensions: scripted
        ? [FREEZE_HARNESS, FREEZE_PROVIDER]
        : [FREEZE_HARNESS],
      sessionFile: spec.sessionFile,
      isolationFlags: spec.isolationFlags,
      extraArgs: [
        ...(scripted ? ["--provider", "pmb", "--model", "script"] : []),
        ...(spec.extraArgs ?? []),
      ],
    }),
  ];
  const arm = token();
  const profileFile = spec.profile ? `${spec.outFile}.cpuprofile` : null;
  const env = {
    ...PI_QUIET_ENV,
    // The deterministic transpile path: the same work in every run keeps the
    // advisory timings comparable. It no longer changes how the module counters
    // read a dependency — they count evaluations, not transpile passes or
    // import requests (issue #32 part 2) — only whether jiti evaluates its own
    // transpiler, one more module body (babel.cjs) inside the extension's root
    // and charged to it when the cache is off.
    JITI_FS_CACHE: "false",
    ...(script ? { PMB_HARNESS_SCRIPT: JSON.stringify(script) } : {}),
    ...spec.env,
    NODE_OPTIONS: [spec.env?.NODE_OPTIONS, `--import=${FREEZE_PROBE}`]
      .filter(Boolean)
      .join(" "),
    PMB_FREEZE_TOKEN: arm,
    PMB_FREEZE_OUT: spec.outFile,
    PMB_FREEZE_ROOTS: JSON.stringify(spec.roots),
    PMB_FREEZE_PI_ROOTS: JSON.stringify(spec.piRoots),
    PMB_FREEZE_BIG_FS_KB: String(spec.bigFsKb ?? 256),
    PMB_FREEZE_SAMPLE_MS: String(spec.sampleMs ?? 10),
    PMB_FREEZE_C4_ROOTS: JSON.stringify(spec.c4Roots ?? []),
    PMB_FREEZE_C4_MAX_KB: "4096",
    // The harness reads its own prefix: the probe deletes every PMB_FREEZE_*
    // variable before pi's code (and the harness factory) runs.
    ...(profileFile ? { PMB_FREEZE_PROFILE: profileFile } : {}),
    PMB_HARNESS_OUT: spec.outFile,
    PMB_HARNESS_ROOTS: JSON.stringify(spec.roots),
    PMB_HARNESS_PI_ROOTS: JSON.stringify(spec.piRoots),
  };
  fs.rmSync(spec.outFile, { force: true });
  if (profileFile) fs.rmSync(profileFile, { force: true });
  const pressureBefore = hostSnapshot();
  const child = spawn(spec.pi.command, args, {
    cwd: spec.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  track(child);
  const t0 = performance.now();
  let exited = false;
  /** @type {number | null} */
  let exitT = null;
  /** @type {number | null} */
  let exitCode = null;
  /** @type {string | null} */
  let exitSignal = null;
  /** @type {boolean} */
  let exitedDuringMeasurement = false;
  /** @type {Error | null} */
  let spawnError = null;
  child.on("error", (e) => {
    spawnError = e;
    exited = true;
    exitedDuringMeasurement = true;
  });
  child.on("exit", (code, signal) => {
    exited = true;
    exitT = (performance.now() - t0) / 1000;
    exitCode = code;
    exitSignal = signal;
  });
  child.stdin?.on("error", () => {});

  let stderrTail = "";
  child.stderr?.on("data", (d) => {
    stderrTail = (stderrTail + d).slice(-4000);
  });

  /** @type {number | null} */
  let readyMs = null;
  let buf = "";
  child.stdout?.on("data", (d) => {
    if (readyMs !== null) return;
    buf = (buf + d).slice(-65536);
    if (!buf.includes('"response"')) return;
    for (const line of buf.split("\n")) {
      if (!line.includes('"response"')) continue;
      try {
        if (JSON.parse(line).type !== "response") continue;
      } catch {
        continue;
      }
      readyMs = performance.now() - t0;
      break;
    }
  });

  /** @param {Record<string, unknown>} msg */
  const send = (msg) => {
    if (!exited) child.stdin?.write(`${JSON.stringify(msg)}\n`);
  };
  /** @returns {any[]} the events written so far (probe and harness) */
  const eventsSoFar = () => {
    if (!fs.existsSync(spec.outFile)) return [];
    /** @type {any[]} */
    const out = [];
    for (const line of fs.readFileSync(spec.outFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // a half-written last line while the writer appends is expected
      }
    }
    return out;
  };
  /**
   * @param {() => boolean} done
   * @param {number} withinMs
   */
  const waitFor = async (done, withinMs) => {
    const end = performance.now() + withinMs;
    while (performance.now() < end) {
      if (done()) return true;
      if (exited) return false;
      await sleep(50);
    }
    return false;
  };

  let seq = 0;
  const pinger = setInterval(() => {
    if (exited) return;
    const id = `pmb-${++seq}`;
    child.stdin?.write(`${JSON.stringify({ id, type: "get_state" })}\n`);
  }, 100);

  const deadline = t0 + readyTimeoutMs + idleMs + 15000;
  try {
    while (readyMs === null && !exited && performance.now() < deadline)
      await sleep(20);
    if (spawnError) throw spawnError;
    if (readyMs === null) {
      // Two different failures, two different messages. A pi that is gone
      // never answers, so waiting out readyTimeoutMs would only delay the
      // report; a pi that is alive and silent is the timeout the budget is
      // for. Either way the exit code and the stderr tail are the evidence a
      // reader needs, and the CLI turns this into exit 2 at once.
      const tail = stderrTail.trim();
      const stderrNote = tail
        ? `\npi stderr:\n${tail}`
        : "\npi wrote nothing to stderr";
      if (exited)
        throw new Error(
          `pi exited (${exitSignal ? `signal ${exitSignal}` : `code ${String(exitCode)}`}) ${exitT === null ? "before the run ended" : `${((exitT ?? 0) * 1000).toFixed(0)} ms after spawn`} without answering RPC get_state: the ${scenario} run was not measured${stderrNote}`,
        );
      throw new Error(
        `pi did not answer RPC get_state within ${readyTimeoutMs} ms and is still running: the ${scenario} run cannot be measured${stderrNote}`,
      );
    }
    // Scenario driver: the phase is opened by the harness command, not by the
    // runner, so the counts land where the work happened.
    let expectedExit = false;
    if (scenario === "turn" || scenario === "child") {
      send({ id: "pmb-turn", type: "prompt", message: "/pmb-turn" });
      const opened = await waitFor(
        () =>
          eventsSoFar().some(
            (e) => e.kind === "harnessTurn" && e.step === "start",
          ),
        15000,
      );
      if (!opened) throw new Error("the harness turn phase did not open");
      send({ id: "pmb-prompt", type: "prompt", message: "pmb: run the turn" });
      if (driveChild) {
        const child = await waitFor(
          () =>
            eventsSoFar().some(
              (e) => e.kind === "harnessChild" && e.step === "done",
            ),
          120000,
        );
        if (!child)
          throw new Error(
            "the scripted child's first model request never arrived",
          );
      }
      const ended = await waitFor(
        () =>
          eventsSoFar().some(
            (e) => e.kind === "harnessTurn" && e.step === "done",
          ),
        120000,
      );
      if (!ended) throw new Error("the scripted turn never reached agent_end");
    } else if (scenario === "reload") {
      send({ id: "pmb-reload", type: "prompt", message: "/pmb-reload" });
      const done = await waitFor(
        () =>
          eventsSoFar().some(
            (e) => e.kind === "harnessReload" && e.step === "done",
          ),
        20000,
      );
      if (!done) throw new Error("the harness reload did not complete");
    } else if (scenario === "timer") {
      send({ id: "pmb-timers", type: "prompt", message: "/pmb-fire-timers" });
      const done = await waitFor(
        () => eventsSoFar().some((e) => e.kind === "harnessTimers"),
        15000,
      );
      if (!done)
        throw new Error("the timer scenario never reported its fired set");
    } else if (scenario === "shutdown") {
      expectedExit = true;
      send({ id: "pmb-new", type: "new_session" });
      const seen = await waitFor(
        () => eventsSoFar().some((e) => e.kind === "harnessShutdown"),
        15000,
      );
      if (!seen) throw new Error("no session_shutdown event was reported");
      // The quit variant: closing stdin ends the process; the probe wrote its
      // events as they happened, so nothing is lost.
      child.stdin?.end();
      await waitFor(() => exited, 10000);
    }
    // Idle tail: everything an extension does after the driven phase is
    // reported in idle, never mixed into it. A shutdown scenario has already
    // ended its process by design.
    if (!expectedExit) {
      const tailEnd = performance.now() + idleMs;
      while (!exited && performance.now() < tailEnd) await sleep(20);
      // A pi that died during the tail produced a truncated idle phase. That is
      // reported, never smoothed over: a crash after the first reply would
      // otherwise leave a normal-looking report.
      if (exited) exitedDuringMeasurement = true;
    } else if (!exited) {
      // new_session did not quit the process the way a closed stdin should.
      throw new Error(
        "the shutdown scenario did not exit after stdin was closed",
      );
    }
  } finally {
    clearInterval(pinger);
    await stopChild(child);
  }
  /** @type {FreezeEvent[]} */
  const events = [];
  if (fs.existsSync(spec.outFile)) {
    for (const line of fs.readFileSync(spec.outFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // a truncated last line after a SIGKILL is expected, not an error
      }
    }
  }
  const pressure = pressureOf(pressureBefore, hostSnapshot());
  return {
    events,
    stderrTail,
    readyMs,
    exitT,
    exitCode,
    exitSignal,
    exitedDuringMeasurement,
    pid: child.pid ?? null,
    probed: events.some((e) => e.kind === "ready"),
    pressure,
    outFile: spec.outFile,
    profileFile: profileFile && fs.existsSync(profileFile) ? profileFile : null,
  };
}
