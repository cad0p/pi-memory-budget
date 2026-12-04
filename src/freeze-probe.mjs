// Freeze probe: preloaded into every measured pi process with
// NODE_OPTIONS=--import=<this file>.
//
// It is armed by a one-shot PMB_FREEZE_TOKEN in the environment, which it
// deletes before pi's own code runs, so node processes that pi spawns are not
// probed. It counts, per phase and per attributed owner, the events that freeze
// the TUI (a synchronous subprocess on the main thread, an async subprocess, a
// large synchronous fs operation), samples the event loop for blocks, and
// writes one JSON line per event as it happens so a SIGKILL loses nothing.
//
// Nothing here is gated: the counts are report-only until the budget section
// lands (step 2 of the approved plan). See
// docs/verification.md and the vault plan
// open-source/github/pi-memory-budget/plans/2026-12-03-deterministic-freeze-checks.

import cp from "node:child_process";
import diagnosticsChannel from "node:diagnostics_channel";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isMainThread } from "node:worker_threads";

const TOKEN_VAR = "PMB_FREEZE_TOKEN";
const OUT_VAR = "PMB_FREEZE_OUT";
const ROOTS_VAR = "PMB_FREEZE_ROOTS";
const PI_ROOTS_VAR = "PMB_FREEZE_PI_ROOTS";
const BIG_FS_VAR = "PMB_FREEZE_BIG_FS_KB";
const SAMPLE_VAR = "PMB_FREEZE_SAMPLE_MS";

/** Advisory band floor (ms): the owner-approved perception threshold is 75 ms. */
const BLOCK_ADVISORY_MS = 20;
/** The owner-approved gate threshold for a qualified block. */
const BLOCK_GATE_MS = 75;
/** CPU work of one calibration loop, ms: big enough to time, far under the advisory band. */
const CALIBRATION_TARGET_MS = 5;
/** The loop is not allowed to grow past this while calibrating (a 1 GHz box). */
const CALIBRATION_MAX_ITERATIONS = 1 << 26;
/** Cap on recorded block events, so a starved box cannot fill the file. */
const MAX_BLOCKS = 400;
/** Recent sync calls kept for block-span attribution. */
const SYNC_RING = 64;

if (isMainThread && process.env[TOKEN_VAR]) {
  run();
}

/**
 * @typedef {object} ExtRoot
 * @property {string} id owner id reported for events inside it
 * @property {string} root absolute directory (or file) prefix, its node_modules included
 */

function run() {
  const token = process.env[TOKEN_VAR];
  delete process.env[TOKEN_VAR];
  if (!token) return;
  const out = process.env[OUT_VAR];
  if (!out) return;
  // Read the probe's own configuration, then remove every probe variable: a
  // node process pi spawns must not even look armed. The token is what arms
  // the probe; the rest is where it would write.
  /** @type {ExtRoot[]} */
  const extRoots = parseRoots(process.env[ROOTS_VAR]);
  /** @type {string[]} */
  const piRoots = parseStringList(process.env[PI_ROOTS_VAR]);
  const bigFsKb = positiveNumber(process.env[BIG_FS_VAR], 256);
  const sampleMs = positiveNumber(process.env[SAMPLE_VAR], 10);
  for (const k of Object.keys(process.env))
    if (k.startsWith("PMB_FREEZE_")) delete process.env[k];

  // Captured before any wrapping: the probe must never count or re-enter itself.
  const raw = {
    writeSync: fs.writeSync,
    openSync: fs.openSync,
    statSync: fs.statSync,
    spawnSync: cp.spawnSync,
    execSync: cp.execSync,
    execFileSync: cp.execFileSync,
    readFileSync: fs.readFileSync,
    writeFileSync: fs.writeFileSync,
    appendFileSync: fs.appendFileSync,
    copyFileSync: fs.copyFileSync,
    readSync: fs.readSync,
    stdoutWrite: process.stdout.write.bind(process.stdout),
  };
  /** @type {number} */
  let fd;
  try {
    fd = raw.openSync(out, "a");
  } catch {
    return;
  }
  const now = () => performance.now();
  const t0 = now();
  const probeFile = import.meta.filename;
  const nodeDir = process.execPath.replace(/\/[^/]*$/, "");

  /** @type {"startup" | "idle"} */
  let phase = "startup";
  /** Iterations of the calibration loop that cost ~CALIBRATION_TARGET_MS of CPU. */
  let calibrationIters = 0;
  let writing = false;
  let dropped = 0;
  let blockCount = 0;
  let sampleTicks = 0;
  const cpuSupported = typeof process.threadCpuUsage === "function";

  /** @param {Record<string, unknown>} ev */
  function emit(ev) {
    if (writing) return;
    writing = true;
    try {
      raw.writeSync(
        fd,
        `${JSON.stringify({ t: number(now() - t0, 2), phase, ...ev })}\n`,
      );
    } catch {
      // a probe that cannot write must not break pi
    } finally {
      writing = false;
    }
  }

  /** A recorded sync call, for block-span attribution and duration reporting.
   * @typedef {{ start: number, end: number, kind: string, api: string, owner: string, callSite: string | null }} SyncCall
   * @type {SyncCall[]} */
  const recentSync = [];
  /** Depth of nested fs wrappers (fs.writeFileSync internally calls writeSync). */
  let fsDepth = 0;

  /**
   * @param {"syncSpawn" | "bigSyncFs"} kind
   * @param {string} api
   * @param {number} start
   * @param {string | null} callSite
   * @param {string} owner
   * @param {Record<string, unknown>} extra
   */
  function record(kind, api, start, callSite, owner, extra) {
    const end = now();
    emit({
      kind,
      api,
      owner,
      callSite,
      ms: number(end - start, 2),
      ...extra,
    });
    recentSync.push({ start, end, kind, api, owner, callSite });
    if (recentSync.length > SYNC_RING) recentSync.shift();
  }

  // --- attribution ---------------------------------------------------------

  /** @param {string} stack */
  function attribute(stack) {
    const files = frames(stack);
    /** @type {{ file: string, line: number, col: number } | null} */
    let firstUseful = null;
    /** @type {{ root: ExtRoot, frame: { file: string, line: number, col: number } } | null} */
    let ext = null;
    /** @type {{ kind: "pi-core" | "node", frame: { file: string, line: number, col: number } } | null} */
    let inner = null;
    for (const f of files) {
      if (f.file === probeFile) continue;
      const root = matchRoot(f.file, extRoots);
      if (root) {
        ext = { root, frame: f };
        break;
      }
      if (firstUseful === null && !f.file.startsWith("node:")) firstUseful = f;
    }
    if (!ext) {
      for (const f of files) {
        if (f.file === probeFile) continue;
        if (matchList(f.file, piRoots) || isPiFrame(f.file)) {
          inner = { kind: "pi-core", frame: f };
          break;
        }
        if (f.file.startsWith("node:") || f.file.startsWith(nodeDir)) {
          inner = { kind: "node", frame: f };
          break;
        }
      }
    }
    if (ext) return { owner: ext.root.id, callSite: site(ext.frame) };
    if (inner) return { owner: inner.kind, callSite: site(inner.frame) };
    return {
      owner: "unknown",
      callSite: firstUseful ? site(firstUseful) : null,
    };
  }

  // --- C1: synchronous subprocesses on the main thread ----------------------

  /** @param {string} name @param {(...args: any[]) => any} fn */
  function wrapSyncSpawn(name, fn) {
    /** @this {any} @param {...any} args */
    function wrapped(...args) {
      if (writing) return fn.apply(this, args);
      const start = now();
      /** @type {string | null} */
      let callSite = null;
      /** @type {string} */
      let owner = "unknown";
      try {
        const stack = captureStack();
        const a = attribute(stack);
        owner = a.owner;
        callSite = a.callSite;
      } catch {
        // attribution is best effort; the count still matters
      }
      try {
        return fn.apply(this, args);
      } finally {
        record("syncSpawn", name, start, callSite, owner, {
          command: String(args[0] ?? ""),
        });
      }
    }
    return wrapped;
  }

  // --- C2: async subprocesses ---------------------------------------------

  diagnosticsChannel
    .channel("tracing:child_process.spawn:start")
    .subscribe((/** @type {any} */ msg) => {
      if (writing) return;
      const start = now();
      let a = {
        owner: "unknown",
        callSite: /** @type {string | null} */ (null),
      };
      try {
        a = attribute(captureStack());
      } catch {
        // best effort
      }
      emit({
        kind: "asyncSpawn",
        api: "spawn",
        owner: a.owner,
        callSite: a.callSite,
        command: String(msg?.options?.file ?? msg?.options?.args?.[0] ?? ""),
        ms: number(now() - start, 2),
      });
    });

  // --- C3: large synchronous fs operations ---------------------------------

  /** @param {unknown} v @returns {number} bytes */
  function sizeOf(v) {
    if (typeof v === "string") return Buffer.byteLength(v);
    if (Buffer.isBuffer(v)) return v.length;
    if (ArrayBuffer.isView(v)) return v.byteLength;
    return 0;
  }

  /**
   * @param {string} api
   * @param {number} start
   * @param {number} bytes
   * @param {string} [path]
   */
  function recordFs(api, start, bytes, path) {
    if (bytes < bigFsKb * 1024) return;
    /** @type {{ owner: string, callSite: string | null }} */
    let a = { owner: "unknown", callSite: null };
    try {
      a = attribute(captureStack());
    } catch {
      // best effort
    }
    /** @type {Record<string, unknown>} */
    const extra = { kb: number(bytes / 1024, 1), sizeBytes: bytes };
    if (path !== undefined) extra.path = path;
    record("bigSyncFs", api, start, a.callSite, a.owner, extra);
  }

  /**
   * Wraps a synchronous fs call. The size is read from the result or from the
   * data argument; a call under the threshold costs nothing (no stack, no
   * event). fs' own writeFileSync/appendFileSync/copyFileSync call writeSync
   * internally, and that inner call is the same bytes: only the outermost
   * wrapper records, or one logical write would count twice.
   * @param {(...args: any[]) => any} fn
   * @param {string} api
   * @param {(args: any[], result: any) => number} bytes
   */
  function wrapFs(fn, api, bytes) {
    /** @this {any} @param {...any} args */
    function wrapped(...args) {
      if (writing) return fn.apply(this, args);
      fsDepth++;
      const depth = fsDepth;
      const start = now();
      let result;
      try {
        result = fn.apply(this, args);
      } finally {
        fsDepth--;
      }
      if (depth === 1)
        recordFs(
          api,
          start,
          bytes(args, result),
          typeof args[0] === "string" ? args[0] : undefined,
        );
      return result;
    }
    return wrapped;
  }

  /**
   * Wraps a synchronous child_process export. All three are required: on Node
   * 26 `execSync` and `execFileSync` call the module-local `spawnSync`, not the
   * export, so wrapping only `spawnSync` would report nothing for them.
   */
  const c1 = /** @type {Record<string, (...args: any[]) => any>} */ (
    /** @type {unknown} */ (cp)
  );
  for (const name of ["spawnSync", "execSync", "execFileSync"]) {
    const fn = c1[name];
    if (typeof fn === "function") {
      const wrapped = wrapSyncSpawn(name, fn);
      c1[name] = wrapped;
    }
  }

  const f = /** @type {Record<string, any>} */ (/** @type {unknown} */ (fs));
  f.readFileSync = wrapFs(raw.readFileSync, "readFileSync", (_a, r) =>
    sizeOf(r),
  );
  f.writeFileSync = wrapFs(raw.writeFileSync, "writeFileSync", (a) =>
    sizeOf(a[1]),
  );
  f.appendFileSync = wrapFs(raw.appendFileSync, "appendFileSync", (a) =>
    sizeOf(a[1]),
  );
  f.copyFileSync = wrapFs(raw.copyFileSync, "copyFileSync", (a) => {
    try {
      return raw.statSync(String(a[0])).size;
    } catch {
      return 0;
    }
  });
  // readSync and writeSync report the bytes transferred as their return value.
  f.readSync = wrapFs(raw.readSync, "readSync", (_a, r) =>
    typeof r === "number" ? r : 0,
  );
  f.writeSync = wrapFs(raw.writeSync, "writeSync", (a, r) =>
    typeof r === "number" && r > 0 ? r : sizeOf(a[1]) || sizeOf(a[2]),
  );
  // ESM named imports (`import { execSync } from "node:child_process"`) must see
  // the wrappers too; pi's TypeScript loader requires extensions through jiti,
  // which does not go through Node's loader for those imports.
  syncBuiltinESMExports();

  // --- phases ---------------------------------------------------------------

  // The startup phase ends at the first RPC reply, which is a complete JSON
  // line on stdout. Anything looser is wrong in both directions: a substring
  // test on a chunk matches content inside an unrelated frame (a session entry
  // echoed by an extension, a partial line), and closing startup on it would
  // charge real startup work to idle — the one thing this counter must not do.
  // Chunks are buffered across writes and every complete line is parsed.
  let stdoutBuf = Buffer.alloc(0);
  /** @param {unknown} chunk @returns {boolean} */
  const sawRpcResponse = (chunk) => {
    if (phase !== "startup") return false;
    const bytes = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : typeof chunk === "string"
          ? Buffer.from(chunk, "utf8")
          : null;
    if (bytes === null) return false;
    stdoutBuf = Buffer.concat([stdoutBuf, bytes]);
    // A line that never completes is not a reply; keep the tail bounded.
    if (stdoutBuf.length > 262144) stdoutBuf = stdoutBuf.subarray(-65536);
    for (;;) {
      const nl = stdoutBuf.indexOf(10);
      if (nl < 0) return false;
      const line = stdoutBuf.subarray(0, nl).toString("utf8");
      stdoutBuf = stdoutBuf.subarray(nl + 1);
      if (!line.includes('"response"')) continue;
      try {
        if (JSON.parse(line)?.type === "response") return true;
      } catch {
        // a torn or non-JSON line is not a reply
      }
    }
  };
  /** @type {any} */
  const stdout = /** @type {any} */ (process.stdout);
  const stdoutWrite = (/** @type {any[]} */ ...args) => {
    if (sawRpcResponse(args[0])) {
      phase = "idle";
      emit({
        kind: "phase",
        to: "idle",
        why: "first-rpc-response",
        startupMs: number(now() - t0, 0),
      });
      // Second calibration, in the phase the run is judged in: the first one
      // measured the host before pi loaded, this one measures it while pi is
      // up. Deferred so it cannot delay the reply the phase closed on.
      setTimeout(calibrate, 0).unref?.();
    }
    return /** @type {any} */ (raw.stdoutWrite).apply(process.stdout, args);
  };
  stdout.write = stdoutWrite;

  // --- calibration: is the host quiet enough for a block count to mean
  // something? --------------------------------------------------------------

  /**
   * A fixed amount of CPU work. Whatever wall time it takes beyond its own CPU
   * time is time the host kept the main thread off a core: a gap in this loop
   * is scheduler noise, not an extension blocking the loop, and the same
   * descheduling is what inflates (or invents) a measured "block".
   * @param {number} iterations
   * @returns {number} a checksum, so the loop cannot be optimized away
   */
  function spin(iterations) {
    let x = 1;
    for (let i = 0; i < iterations; i++)
      x = (x * 1103515245 + 12345) & 0x7fffffff;
    return x;
  }

  /** @returns {number} main-thread CPU in ms, NaN when unsupported */
  function threadCpuMs() {
    const v = threadCpu();
    return v ? (v.user + v.system) / 1000 : Number.NaN;
  }

  /**
   * Grows the loop until one pass costs ~CALIBRATION_TARGET_MS of CPU, once per
   * process. Calibrating by CPU time (not wall) is the point: the loop size must
   * not follow how busy the machine is, or the ratio it produces would be a
   * measure of the loop, not of the host.
   */
  function calibrateSize() {
    if (calibrationIters > 0 || !cpuSupported) return;
    let iters = 1 << 12;
    for (;;) {
      const c0 = threadCpuMs();
      spin(iters);
      const spent = threadCpuMs() - c0;
      // A clock that answers null/non-finite (a node built without per-thread
      // cpu time still exposes the function) must not double the loop to the
      // cap: that would burn ~0.2-0.5 s of CPU inside the measured process.
      if (!Number.isFinite(spent)) return;
      if (
        spent >= CALIBRATION_TARGET_MS ||
        iters >= CALIBRATION_MAX_ITERATIONS
      ) {
        // A slow box needs fewer iterations for the same CPU, a fast one more.
        // The clamp below bounds the iteration count, not the duration: it keeps
        // a wild first pass from producing a loop in the seconds, which is what
        // a scaled iteration count would otherwise do at 2^26.
        const scale = spent > 0 ? CALIBRATION_TARGET_MS / spent : 1;
        calibrationIters = Math.max(
          1 << 12,
          Math.min(CALIBRATION_MAX_ITERATIONS, Math.round(iters * scale)),
        );
        return;
      }
      iters *= 2;
    }
  }

  /** One timed pass of the calibrated loop, recorded with its CPU time. */
  function calibrate() {
    if (!cpuSupported) return;
    calibrateSize();
    if (calibrationIters === 0) return;
    const w0 = now();
    const c0 = threadCpuMs();
    const checksum = spin(calibrationIters);
    const wallMs = now() - w0;
    const cpu = threadCpuMs() - c0;
    emit({
      kind: "calibration",
      where: phase === "idle" ? "idle" : "startup",
      iterations: calibrationIters,
      wallMs: number(wallMs, 3),
      cpuMs: Number.isFinite(cpu) ? number(cpu, 3) : null,
      // Below 1 the loop is faster than its own CPU time (timer granularity),
      // which means "no descheduling"; the ratio is never reported under 1.
      ratio:
        Number.isFinite(cpu) && cpu > 0
          ? number(Math.max(1, wallMs / cpu), 3)
          : null,
      checksum: checksum % 1000,
    });
    // The probe's own loop (sizing it plus the timed pass) is not a block of
    // pi's: restart the sampler's window after it, so its cpu time is charged
    // to nobody. At most one 10 ms interval of startup goes unmeasured.
    last = now();
    cpuLast = cpuSupported ? threadCpu() : null;
  }

  // --- event-loop blocks (the 75 ms gate reads these) ----------------------

  /** @type {{ user: number, system: number } | null} */
  let cpuLast = cpuSupported ? threadCpu() : null;
  let last = now();

  /** @returns {{ user: number, system: number } | null} */
  function threadCpu() {
    const u = /** @type {any} */ (process).threadCpuUsage;
    if (typeof u !== "function") return null;
    const v = u.call(process);
    if (!v || typeof v.user !== "number") return null;
    return v;
  }

  /** @param {number} start @param {number} end @returns {SyncCall | null} */
  function spanningCall(start, end) {
    const gap = end - start;
    if (gap <= 0) return null;
    /** @type {SyncCall | null} */
    let best = null;
    let bestOverlap = 0;
    for (let i = recentSync.length - 1; i >= 0; i--) {
      const c = recentSync[i];
      if (c.end < start) break;
      const overlap = Math.min(c.end, end) - Math.max(c.start, start);
      // A sync call counts as spanning the gap when it covers at least half of
      // it: the call is then the reason the loop was blocked, not a bystander
      // that happened to run inside the same gap.
      if (overlap >= gap * 0.5 && overlap > bestOverlap) {
        best = c;
        bestOverlap = overlap;
      }
    }
    return best;
  }

  const sampler = setInterval(() => {
    const at = now();
    const ms = at - last;
    sampleTicks++;
    const cpuNow = cpuSupported ? threadCpu() : null;
    const cpuMs =
      cpuNow && cpuLast
        ? (cpuNow.user - cpuLast.user + (cpuNow.system - cpuLast.system)) / 1000
        : null;
    if (ms >= BLOCK_ADVISORY_MS) {
      if (blockCount < MAX_BLOCKS) {
        blockCount++;
        // A block is charged to a sync call only when that call covers at
        // least half of the gap it is blamed for ("spanning"), which is the
        // plan's rule. A call that merely ran somewhere recently is not
        // evidence: an unrelated 2.8 ms read must not claim a 150 ms block.
        const span = spanningCall(last, at);
        const cpu = cpuMs !== null ? number(cpuMs, 1) : null;
        emit({
          kind: "block",
          ms: number(ms, 1),
          gateMs: BLOCK_GATE_MS,
          overGate: ms >= BLOCK_GATE_MS,
          cpuMs: cpu,
          spanning: span !== null,
          // The spanning call's own duration, so a caller can tell a call that
          // IS a block (at or over the gate) from a short call that merely
          // covered the gap: the first is charged to the call, the second must
          // leave the gap in the host-dependent class rather than drop it.
          spanMs: span ? number(span.end - span.start, 2) : null,
          spanKind: span ? span.kind : null,
          spanApi: span ? span.api : null,
          owner: span ? span.owner : "any",
          ownerFrom: span ? "spanning-sync" : "none",
          callSite: span ? span.callSite : null,
          qualified: span !== null || (cpu !== null && cpu >= ms * 0.5),
        });
      } else {
        dropped++;
      }
    }
    last = at;
    cpuLast = cpuNow;
  }, sampleMs);
  // The sampler must never hold the process open or change its lifetime.
  sampler.unref?.();

  process.on("exit", () => {
    emit({
      kind: "summary",
      samples: sampleTicks,
      blocks: blockCount,
      blocksDropped: dropped,
      threadCpuSupported: cpuSupported,
      uptimeMs: number(now() - t0, 0),
    });
  });

  emit({ kind: "ready", pid: process.pid, sampleMs, bigFsKb });
  // First calibration: the host as the run found it, before pi's own code.
  calibrate();
}

// --- helpers ---------------------------------------------------------------

/** @param {unknown} v @param {number} d @returns {number} */
function number(v, d) {
  return typeof v === "number" && Number.isFinite(v) ? Number(v.toFixed(d)) : 0;
}

/** @param {string | undefined} v @param {number} d @returns {number} */
function positiveNumber(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

/** @returns {string} */
function captureStack() {
  // Raise the frame limit only while the stack is being formatted, then put
  // pi's own value back: the probe must not change how pi reports its errors.
  const prev = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try {
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = prev;
    return stack;
  } finally {
    Error.stackTraceLimit = prev;
  }
}

/** @param {string} stack @returns {{ file: string, line: number, col: number }[]} */
function frames(stack) {
  /** @type {{ file: string, line: number, col: number }[]} */
  const out = [];
  for (const line of stack.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("at ")) continue;
    let s = t.slice(3);
    if (s.startsWith("async ")) s = s.slice(6);
    const open = s.lastIndexOf("(");
    if (open >= 0 && s.endsWith(")")) s = s.slice(open + 1, -1);
    const m = /^(.*):(\d+):(\d+)$/.exec(s);
    if (!m) {
      if (s.startsWith("node:") || s.startsWith("file:"))
        out.push({ file: s, line: 0, col: 0 });
      continue;
    }
    let file = m[1];
    if (file.startsWith("file://")) {
      try {
        file = decodeURIComponent(file.slice(7));
      } catch {
        file = file.slice(7);
      }
    }
    out.push({ file, line: Number(m[2]), col: Number(m[3]) });
  }
  return out;
}

/** @param {{ file: string, line: number, col: number } | null} f @returns {string | null} */
function site(f) {
  if (!f) return null;
  return f.line > 0 ? `${f.file}:${f.line}:${f.col}` : f.file;
}

/** @param {string} file @param {ExtRoot[]} roots @returns {ExtRoot | null} */
function matchRoot(file, roots) {
  for (const r of roots) {
    if (file === r.root || file.startsWith(`${r.root}/`)) return r;
  }
  return null;
}

/** @param {string} file @param {string[]} roots @returns {boolean} */
function matchList(file, roots) {
  for (const r of roots) {
    if (file === r || file.startsWith(`${r}/`)) return true;
  }
  return false;
}

/** @param {string} file @returns {boolean} */
function isPiFrame(file) {
  return (
    file.includes("/node_modules/@earendil-works/pi-coding-agent/") ||
    file.includes("/pi-coding-agent/dist/") ||
    file.endsWith("/dist/bundle/cli.js")
  );
}

/** @param {string | undefined} raw @returns {ExtRoot[]} */
function parseRoots(raw) {
  /** @type {ExtRoot[]} */
  const out = [];
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const r of parsed) {
        if (r && typeof r.id === "string" && typeof r.root === "string")
          out.push({ id: r.id, root: r.root.replace(/\/$/, "") });
      }
    }
  } catch {
    // a broken root list means everything attributes as pi-core/unknown, which
    // the report makes visible
  }
  // Longest root first: a nested extension beats the repository that holds it.
  out.sort((a, b) => b.root.length - a.root.length);
  return out;
}

/** @param {string | undefined} raw @returns {string[]} */
function parseStringList(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((x) => typeof x === "string")
          .map((x) => x.replace(/\/$/, ""))
      : [];
  } catch {
    return [];
  }
}
