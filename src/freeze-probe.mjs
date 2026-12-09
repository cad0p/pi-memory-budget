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
import { Session } from "node:inspector";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { isMainThread } from "node:worker_threads";

const TOKEN_VAR = "PMB_FREEZE_TOKEN";
const OUT_VAR = "PMB_FREEZE_OUT";
const ROOTS_VAR = "PMB_FREEZE_ROOTS";
const PI_ROOTS_VAR = "PMB_FREEZE_PI_ROOTS";
const BIG_FS_VAR = "PMB_FREEZE_BIG_FS_KB";
const SAMPLE_VAR = "PMB_FREEZE_SAMPLE_MS";
const C4_ROOTS_VAR = "PMB_FREEZE_C4_ROOTS";
const C4_MAX_KB_VAR = "PMB_FREEZE_C4_MAX_KB";
const PROFILE_VAR = "PMB_FREEZE_PROFILE";

/** The plan's ceiling for a file whose previous bytes are compared. */
const IDENTICAL_MAX_BYTES = 4 * 1024 * 1024;
/** A timer shorter than this is not "long-lived" (plan C9). */
const LONG_TIMER_MS = 10_000;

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
  // The dirs whose rewrites are compared (the agent dir and the run's cwd).
  /** @type {string[]} */
  const c4Roots = parseStringList(process.env[C4_ROOTS_VAR]);
  const c4MaxBytes = Math.min(
    IDENTICAL_MAX_BYTES,
    positiveNumber(process.env[C4_MAX_KB_VAR], 4096) * 1024,
  );
  // Diagnostic only: profiling is off unless the runner asked for it, and it
  // is stopped when the startup phase closes, so the profile is the block's
  // suspect list and nothing else.
  const profileOut = process.env[PROFILE_VAR] ?? null;
  for (const k of Object.keys(process.env))
    if (k.startsWith("PMB_FREEZE_")) delete process.env[k];

  // Captured before any wrapping: the probe must never count or re-enter itself.
  // `raw.writeFileSync` etc. are read before the wrappers below replace the
  // exports, so an internal read or write never re-enters a wrapper.
  const raw = {
    writeSync: fs.writeSync,
    openSync: fs.openSync,
    statSync: fs.statSync,
    fstatSync: fs.fstatSync,
    promises: {
      readFile: fs.promises.readFile.bind(fs.promises),
      stat: fs.promises.stat.bind(fs.promises),
      writeFile: fs.promises.writeFile.bind(fs.promises),
    },
    writeFile: fs.writeFile,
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
  // /dev/null is the one character device whose read is defined to return EOF
  // at once (and the routine `stdio: "ignore"` target). Exempt by device
  // number, so the /dev/stdin -> /proc/self/fd/0 -> /dev/null chain is exempt
  // too, and a symlink or a bind mount of it is still /dev/null.
  /** @type {{ dev: number, rdev: number } | null} */
  let nullDevice = null;
  try {
    const st = raw.statSync("/dev/null");
    nullDevice = { dev: st.dev, rdev: st.rdev };
  } catch {
    nullDevice = null;
  }

  /** @type {"startup" | "idle" | "reload" | "shutdown" | "timer"} */
  let phase = "startup";
  /** @type {Session | null} */
  let profiler = null;

  function startProfile() {
    if (!profileOut || profiler) return;
    try {
      const session = new Session();
      session.connect();
      profiler = session;
      session.post("Profiler.enable", () => {
        session.post("Profiler.setSamplingInterval", { interval: 1000 }, () => {
          session.post("Profiler.start", (e) => {
            if (!e) return;
            profiler = null;
            try {
              session.disconnect();
            } catch {
              // diagnostic only
            }
          });
        });
      });
    } catch {
      profiler = null;
    }
  }

  function stopProfile() {
    const session = profiler;
    if (!session || !profileOut) return;
    profiler = null;
    try {
      session.post("Profiler.stop", (err, res) => {
        try {
          if (!err && res?.profile)
            raw.writeFileSync(profileOut, JSON.stringify(res.profile));
        } catch {
          // diagnostic only
        }
        try {
          session.disconnect();
        } catch {
          // already gone
        }
      });
    } catch {
      try {
        session.disconnect();
      } catch {
        // already gone
      }
    }
  }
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

  /** @param {unknown} v @returns {number} bytes of a write payload */
  function payloadBytes(v) {
    if (typeof v === "string") return Buffer.byteLength(v);
    if (Buffer.isBuffer(v)) return v.length;
    if (ArrayBuffer.isView(v)) return v.byteLength;
    return 0;
  }

  /** @param {unknown} v @param {unknown} options @returns {Buffer | null} */
  function payloadBuffer(v, options) {
    if (typeof v === "string") {
      const encoding =
        typeof options === "string"
          ? options
          : options && typeof options === "object" && "encoding" in options
            ? /** @type {{ encoding?: BufferEncoding }} */ (options).encoding
            : undefined;
      return Buffer.from(v, /** @type {BufferEncoding} */ (encoding ?? "utf8"));
    }
    if (Buffer.isBuffer(v)) return v;
    if (ArrayBuffer.isView(v))
      return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    return null;
  }

  /** @param {string} file @returns {boolean} */
  function withinC4(file) {
    const abs = file.startsWith("/")
      ? file
      : process.cwd().replace(/[\\/]$/, "") + "/" + file;
    for (const root of c4Roots)
      if (abs === root || abs.startsWith(root + "/")) return true;
    return false;
  }

  /**
   * C4: a write whose bytes equal the file's current content. The previous
   * content is read with the captured (unwrapped) fs functions, so the
   * comparison itself is never counted, and only files inside the configured
   * roots up to the size ceiling are considered: an identical rewrite of a
   * session file is not interesting, an identical rewrite of the alias cache
   * every session is.
   * @param {unknown} file
   * @param {unknown} data
   * @param {unknown} options
   * @returns {boolean}
   */
  function identicalRewriteSync(file, data, options) {
    if (c4Roots.length === 0 || typeof file !== "string") return false;
    if (!withinC4(file)) return false;
    const next = payloadBuffer(data, options);
    if (next === null || next.length > c4MaxBytes) return false;
    try {
      const st = raw.statSync(file);
      if (!st.isFile() || st.size > c4MaxBytes) return false;
      const prev = raw.readFileSync(file);
      return prev.length === next.length && prev.equals(next);
    } catch {
      return false;
    }
  }

  /**
   * The async form of the same check, used by fs.writeFile and
   * fs.promises.writeFile: the previous bytes are read before the write is
   * issued, with a stat first, so a large file is never read.
   * @param {unknown} file
   * @param {unknown} data
   * @param {unknown} options
   * @returns {Promise<boolean>}
   */
  async function identicalRewriteAsync(file, data, options) {
    if (c4Roots.length === 0 || typeof file !== "string") return false;
    if (!withinC4(file)) return false;
    const next = payloadBuffer(data, options);
    if (next === null || next.length > c4MaxBytes) return false;
    try {
      const st = await raw.promises.stat(file);
      if (!st.isFile() || st.size > c4MaxBytes) return false;
      const prev = await raw.promises.readFile(file);
      return prev.length === next.length && prev.equals(next);
    } catch {
      return false;
    }
  }

  /**
   * @param {string} api
   * @param {string} path
   * @param {number} bytes
   * @param {string | null} callSite
   * @param {string} owner
   */
  function emitIdentical(api, path, bytes, callSite, owner) {
    emit({
      kind: "identicalRewrites",
      api,
      path,
      owner,
      callSite,
      kb: number(bytes / 1024, 1),
      sizeBytes: bytes,
    });
  }

  /** @returns {{ owner: string, callSite: string | null }} */
  function attributeHere() {
    try {
      return attribute(captureStack());
    } catch {
      return { owner: "unknown", callSite: null };
    }
  }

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

  // --- C7: extension module evaluations ------------------------------------
  //
  // A counter of module *evaluations*, not of requests to load one. Three
  // channels publish, and each means something different:
  //
  //  - vm.runInThisContext: jiti's transpiled .ts/ESM path. Every call runs the
  //    file's code, so every call is an evaluation, and a later one is a
  //    re-evaluation.
  //  - tracing:module.import:start: node publishes it for every `import()`
  //    call, *before* the ESM module-map lookup (node's loader.import), so a
  //    call is not an evaluation. An ESM URL is evaluated at most once per
  //    realm, so the first import of a resolved file is that one evaluation and
  //    every later import is a module-map hit. jiti imports a .js dependency
  //    once per importing edge without caching the edge: seven `import()` calls
  //    for one file, one evaluation, no re-evaluation. There is no timing
  //    window anywhere: identity decides.
  //  - tracing:module.require:start: published for every `require()` call,
  //    including `require.cache` hits, so only a resolved file that is not in
  //    `require.cache` at the event is an evaluation. A deleted cache entry
  //    required again is a real re-evaluation and is counted as one.
  //
  // Importing a CJS file publishes both channels (require(esm) only the require
  // one). The require side then sees the file already in `require.cache`, and
  // while that import is still in flight (`importInFlight`) its one load can
  // never be counted twice, whatever order node publishes the two in.

  /**
   * One evaluation of a module inside an extension root. The first evaluation
   * of a file is a moduleEvals event; every later one is also a
   * moduleReEvals event, which is the never-acceptable class (pi's loader
   * caches one cwd, so a second child re-evaluates the whole set).
   */
  const evaluated = new Map();
  /** @param {string} file @param {string} api */
  function countModuleEval(file, api) {
    const root = matchRoot(file, extRoots);
    if (!root) return;
    const previous = evaluated.get(file) ?? 0;
    evaluated.set(file, previous + 1);
    emit({
      kind: "moduleEvals",
      api,
      owner: root.id,
      callSite: file,
      path: file,
    });
    if (previous > 0)
      emit({
        kind: "moduleReEvals",
        api,
        owner: root.id,
        callSite: file,
        path: file,
      });
  }

  // jiti evaluates transpiled .ts and ESM-syntax files through
  // vm.runInThisContext; wrapping it catches the path the module channels do
  // not see. Plain .js goes through node's own loader and publishes there.
  const vmModule = /** @type {Record<string, any>} */ (
    /** @type {unknown} */ (vm)
  );
  const rawRunInThisContext = vmModule.runInThisContext;
  if (typeof rawRunInThisContext === "function") {
    vmModule.runInThisContext = function (
      /** @type {string} */ code,
      /** @type {any} */ options,
    ) {
      const result = rawRunInThisContext.call(this, code, options);
      try {
        const file = options?.filename;
        if (typeof file === "string") countModuleEval(file, "vm");
      } catch {
        // counting must never break an evaluation
      }
      return result;
    };
  }

  // The CJS module cache, which is also what require(esm) populates: the file a
  // require(names) resolves to is the key node itself uses.
  const requireCache = createRequire(import.meta.url).cache;
  /** Files whose first (and so only) ESM evaluation has been seen. */
  const importedFiles = new Set();
  /** Files whose first import has not finished yet (see above). */
  const importInFlight = new Set();
  /** @type {Map<string, ReturnType<typeof createRequire>>} */
  const requireByParent = new Map();
  /** @param {string} parent @returns {ReturnType<typeof createRequire>} */
  function requireFor(parent) {
    let req = requireByParent.get(parent);
    if (!req) {
      req = createRequire(parent);
      requireByParent.set(parent, req);
    }
    return req;
  }

  /**
   * The file a module-channel message names, when it names one directly: an
   * absolute path, a `file:` URL, or a relative specifier resolved against the
   * publishing parent. A bare specifier is not resolved here — that would cost
   * one resolution for every module the process loads, and the values jiti and
   * node publish for an extension's own files are already resolved (a bare one
   * is resolved on the require side only, and only for an extension's parent).
   * @param {unknown} raw @param {unknown} parent
   * @returns {string | null}
   */
  function channelFile(raw, parent) {
    if (typeof raw !== "string" || raw === "") return null;
    try {
      if (raw.startsWith("file://")) return fileURLToPath(new URL(raw));
      if (raw.startsWith("/")) return raw;
      if (raw.startsWith("./") || raw.startsWith("../")) {
        if (typeof parent !== "string" || !parent.startsWith("file://"))
          return null;
        return fileURLToPath(new URL(raw, parent));
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * The file a `require(id)` resolves to, or null when it is not a file (a
   * builtin) or cannot be resolved without node's own resolution. A relative
   * id is resolved against the requiring file; a bare one only when the
   * requiring file is inside an extension root, because a package it names can
   * only be that extension's file then.
   * @param {unknown} id @param {unknown} parentFilename
   * @returns {string | null}
   */
  function requireFile(id, parentFilename) {
    if (typeof id !== "string" || id === "" || id.startsWith("node:"))
      return null;
    if (id.startsWith("/")) return id;
    if (typeof parentFilename !== "string" || !parentFilename.startsWith("/"))
      return null;
    const relative = id.startsWith("./") || id.startsWith("../");
    if (!relative && !matchRoot(parentFilename, extRoots)) return null;
    try {
      return requireFor(parentFilename).resolve(id);
    } catch {
      return null;
    }
  }

  diagnosticsChannel
    .channel("tracing:module.import:start")
    .subscribe((/** @type {any} */ msg) => {
      try {
        const file = channelFile(msg?.url, msg?.parentURL);
        if (file === null || !matchRoot(file, extRoots)) return;
        if (importedFiles.has(file)) return;
        importedFiles.add(file);
        // Already evaluated as CJS: the import is a cache hit and runs nothing.
        if (file in requireCache) return;
        importInFlight.add(file);
        countModuleEval(file, "import");
      } catch {
        // best effort
      }
    });

  // The import's own end (or failure) closes the window in which a require
  // event for the same file is the CJS body of this import.
  for (const channel of [
    "tracing:module.import:end",
    "tracing:module.import:error",
  ]) {
    diagnosticsChannel.channel(channel).subscribe((/** @type {any} */ msg) => {
      try {
        const file = channelFile(msg?.url, msg?.parentURL);
        if (file !== null) importInFlight.delete(file);
      } catch {
        // best effort
      }
    });
  }

  diagnosticsChannel
    .channel("tracing:module.require:start")
    .subscribe((/** @type {any} */ msg) => {
      try {
        const file = requireFile(msg?.id, msg?.parentFilename);
        if (file === null || !matchRoot(file, extRoots)) return;
        if (file in requireCache || importInFlight.has(file)) return;
        countModuleEval(file, "require");
      } catch {
        // best effort
      }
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
   * The shape of a synchronous read target that can block the main thread, or
   * null when the read is safe. A character device, a FIFO and a socket can
   * wait forever (a terminal or pipe with no end, a FIFO with no writer, a
   * socket with no data); a regular file cannot. /dev/null is the single
   * exemption: its read returns EOF at once, by kernel definition.
   * @param {import("node:fs").Stats | null} st
   * @returns {"char-device" | "fifo" | "socket" | null}
   */
  function nonRegularTarget(st) {
    if (!st) return null;
    if (st.isCharacterDevice()) {
      if (
        nullDevice &&
        st.dev === nullDevice.dev &&
        st.rdev === nullDevice.rdev
      )
        return null;
      return "char-device";
    }
    if (st.isFIFO()) return "fifo";
    if (st.isSocket()) return "socket";
    return null;
  }

  /**
   * The target's type, read without opening it: stat follows a symlink (this
   * is how /dev/stdin resolves to /proc/self/fd/0), fstat answers for an fd.
   * A target that cannot be stat'ed is not counted: the read itself would fail
   * with ENOENT/EBADF rather than block.
   * @param {unknown} file path, URL, Buffer or fd
   * @returns {import("node:fs").Stats | null}
   */
  function statTarget(file) {
    try {
      return typeof file === "number"
        ? raw.fstatSync(file)
        : raw.statSync(/** @type {any} */ (file));
    } catch {
      return null;
    }
  }

  /** @param {unknown} file @returns {string} */
  function displayPath(file) {
    if (typeof file === "string") return file;
    if (typeof file === "number") return `fd:${file}`;
    if (Buffer.isBuffer(file)) return file.toString();
    if (file instanceof URL) return file.href;
    return String(file);
  }

  /**
   * A synchronous read whose target is not a regular file. Emitted BEFORE the
   * operation: the operation is the one that may never return, so an event
   * written after it would never be written at all (the incident of
   * 2026-12-09 was a read-to-EOF on pi's own terminal). A stack is captured
   * only on a hit, so a regular-file read pays one stat and nothing else.
   * @param {string} api
   * @param {unknown} file path, URL, Buffer or fd
   * @param {import("node:fs").Stats | null} st
   */
  function countNonRegularRead(api, file, st) {
    const target = nonRegularTarget(st);
    if (!target) return;
    /** @type {{ owner: string, callSite: string | null }} */
    let a = { owner: "unknown", callSite: null };
    try {
      a = attribute(captureStack());
    } catch {
      // attribution is best effort; the count still matters
    }
    emit({
      kind: "syncNonRegularRead",
      api,
      owner: a.owner,
      callSite: a.callSite,
      path: displayPath(file),
      target,
    });
  }

  /**
   * Whether an open asks for a read that can block. Node's default is "r"; a
   * numeric flag is a read unless O_WRONLY is set (O_RDONLY is 0, O_RDWR is 2,
   * and the access mode is the low two bits).
   *
   * O_NONBLOCK is exempt, because it is the fix for this class, not an
   * instance of it: pi-steering's readRegularFile opens
   * `O_RDONLY|O_NONBLOCK|O_NOCTTY` and then `fstatSync(fd).isFile()`, so on a
   * FIFO with no writer, a terminal or a socket the open returns at once and
   * nothing is read. String flags cannot express O_NONBLOCK, so the exemption
   * is numeric-only.
   *
   * A read that still goes through is counted by the readSync/readFileSync(fd)
   * wrappers below, whatever the fd was opened with. On an O_NONBLOCK fd that
   * read returns EAGAIN instead of blocking; the counter records the shape of
   * the call (a sync read of a non-regular file on the main thread), not a
   * guess about which kernel answer it would have got.
   * @param {unknown} flags
   * @returns {boolean}
   */
  function opensForBlockingRead(flags) {
    if (flags === undefined || flags === null) return true;
    if (typeof flags === "number")
      return (
        (flags & fs.constants.O_WRONLY) === 0 &&
        (flags & fs.constants.O_NONBLOCK) === 0
      );
    if (typeof flags !== "string" || flags === "") return true;
    return flags.includes("r") || flags.includes("+");
  }

  /**
   * Wraps a synchronous fs call. The size is read from the result or from the
   * data argument; a call under the threshold costs nothing (no stack, no
   * event). fs' own writeFileSync/appendFileSync/copyFileSync call writeSync
   * internally, and that inner call is the same bytes: only the outermost
   * wrapper records, or one logical write would count twice. `before` runs on
   * that outermost call BEFORE the operation, for a counter that must record an
   * event even when the operation never returns.
   * @param {(...args: any[]) => any} fn
   * @param {string} api
   * @param {(args: any[], result: any) => number} bytes
   * @param {(args: any[]) => void} [before]
   */
  function wrapFs(fn, api, bytes, before) {
    /** @this {any} @param {...any} args */
    function wrapped(...args) {
      if (writing) return fn.apply(this, args);
      fsDepth++;
      const depth = fsDepth;
      if (depth === 1 && before) {
        try {
          before(args);
        } catch {
          // counting must never break a call, nor re-enter a wrapper
        }
      }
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
  f.readFileSync = wrapFs(
    raw.readFileSync,
    "readFileSync",
    (_a, r) => sizeOf(r),
    (a) => countNonRegularRead("readFileSync", a[0], statTarget(a[0])),
  );
  // openSync transfers no bytes, so it is never a bigSyncFs event; it is
  // wrapped only to classify the target of a read open before the open can
  // block (a FIFO with no writer blocks inside open()).
  f.openSync = wrapFs(
    raw.openSync,
    "openSync",
    () => 0,
    (a) => {
      if (opensForBlockingRead(a[1]))
        countNonRegularRead("openSync", a[0], statTarget(a[0]));
    },
  );
  // C3 + C4 for the synchronous write: the record and the big-write check are
  // the same call, so the previous content is read once, before the write.
  /** @type {(...args: any[]) => any} */
  f.writeFileSync = (...args) => {
    const [file, data, options] = args;
    if (writing) return raw.writeFileSync(file, data, options);
    fsDepth++;
    const depth = fsDepth;
    const start = now();
    const identical =
      depth === 1 ? identicalRewriteSync(file, data, options) : false;
    try {
      return raw.writeFileSync(file, data, options);
    } finally {
      fsDepth--;
      if (depth === 1) {
        const bytes = sizeOf(data);
        recordFs(
          "writeFileSync",
          start,
          bytes,
          typeof file === "string" ? file : undefined,
        );
        if (identical && typeof file === "string") {
          const at = attributeHere();
          emitIdentical("writeFileSync", file, bytes, at.callSite, at.owner);
        }
      }
    }
  };
  f.appendFileSync = wrapFs(raw.appendFileSync, "appendFileSync", (a) =>
    sizeOf(a[1]),
  );
  // C4 for the callback form: only the callback form is instrumented, because
  // the no-callback form throws synchronously and must keep doing so.
  /** @type {(...args: any[]) => any} */
  f.writeFile = (...args) => {
    const [file, data, options, callback] = args;
    const cb =
      typeof options === "function"
        ? options
        : typeof callback === "function"
          ? callback
          : null;
    const opts = typeof options === "function" ? undefined : options;
    if (!cb || writing || typeof file !== "string")
      return raw.writeFile(file, data, options, callback);
    const at = attributeHere();
    const bytes = payloadBytes(data);
    void identicalRewriteAsync(file, data, opts)
      .then((identical) => {
        raw.writeFile(file, data, opts, (/** @type {any} */ err) => {
          try {
            if (!err && identical)
              emitIdentical("writeFile", file, bytes, at.callSite, at.owner);
          } finally {
            /** @type {(...a: any[]) => void} */ (cb)(err);
          }
        });
      })
      .catch(() => raw.writeFile(file, data, opts, cb));
  };
  // C4 for the promise form: the previous bytes are read before the write is
  // issued, never by blocking the loop with a synchronous read.
  const fsp = /** @type {Record<string, any>} */ (
    /** @type {unknown} */ (fs.promises)
  );
  /** @type {(...args: any[]) => Promise<any>} */
  fsp.writeFile = async (...args) => {
    const [file, data, options] = args;
    if (writing) return raw.promises.writeFile(file, data, options);
    const at = attributeHere();
    const bytes = payloadBytes(data);
    const identical = await identicalRewriteAsync(file, data, options);
    const result = await raw.promises.writeFile(file, data, options);
    if (identical && typeof file === "string")
      emitIdentical("promises.writeFile", file, bytes, at.callSite, at.owner);
    return result;
  };
  f.copyFileSync = wrapFs(raw.copyFileSync, "copyFileSync", (a) => {
    try {
      return raw.statSync(String(a[0])).size;
    } catch {
      return 0;
    }
  });
  // readSync and writeSync report the bytes transferred as their return value.
  f.readSync = wrapFs(
    raw.readSync,
    "readSync",
    (_a, r) => (typeof r === "number" ? r : 0),
    (a) => countNonRegularRead("readSync", a[0], statTarget(a[0])),
  );
  f.writeSync = wrapFs(raw.writeSync, "writeSync", (a, r) =>
    typeof r === "number" && r > 0 ? r : sizeOf(a[1]) || sizeOf(a[2]),
  );
  // ESM named imports (`import { execSync } from "node:child_process"`) must see
  // the wrappers too; pi's TypeScript loader requires extensions through jiti,
  // which does not go through Node's loader for those imports.
  syncBuiltinESMExports();

  // --- C9: long-lived timers ------------------------------------------------

  /**
   * Timers at or over 10 s are the shape that keeps a process busy after the
   * session is gone (a scheduler armed per child, a distill tick). The probe
   * keeps the handles so it can report those still armed at the end of a
   * phase, and so the `timer` scenario can fire each one once.
   *
   * The global functions are wrapped, not `node:timers`: pi and the extensions
   * use the globals. A handle created by a module that captured `setTimeout`
   * from `node:timers` before the probe loaded cannot exist — this file is the
   * first thing the process evaluates.
   */
  const rawSetTimeout = globalThis.setTimeout;
  const rawSetInterval = globalThis.setInterval;
  const rawClearTimeout = globalThis.clearTimeout;
  const rawClearInterval = globalThis.clearInterval;
  const longTimers = new Map();
  const handleIds = new WeakMap();
  let timerSeq = 0;

  /** @param {"setTimeout" | "setInterval"} kind @param {any} rawFn */
  function wrapLongTimer(kind, rawFn) {
    /** @this {any} @param {(...a: any[]) => void} fn @param {number} delay @param {...any} args */
    return function (fn, delay, ...args) {
      if (
        typeof fn !== "function" ||
        typeof delay !== "number" ||
        delay < LONG_TIMER_MS ||
        writing
      )
        return rawFn.call(globalThis, fn, delay, ...args);
      const at = attributeHere();
      const id = ++timerSeq;
      /** @type {any} */
      let handle;
      /** @param {...any} cbArgs */
      const fire = (...cbArgs) => {
        if (kind === "setTimeout") longTimers.delete(id);
        return fn.apply(this, cbArgs);
      };
      handle = rawFn.call(globalThis, fire, delay, ...args);
      longTimers.set(id, {
        id,
        kind,
        delay,
        owner: at.owner,
        callSite: at.callSite,
        createdPhase: phase,
        fire: fn,
        handle,
        cleared: false,
      });
      if (handle && typeof handle === "object") handleIds.set(handle, id);
      return handle;
    };
  }

  /** @param {any} rawClear @param {any} handle */
  function clearLongTimer(rawClear, handle) {
    const id = handle && typeof handle === "object" ? handleIds.get(handle) : 0;
    if (id) {
      const t = longTimers.get(id);
      if (t) t.cleared = true;
      longTimers.delete(id);
    }
    return rawClear.call(globalThis, handle);
  }

  /** @type {any} */ (globalThis).setTimeout = wrapLongTimer(
    "setTimeout",
    rawSetTimeout,
  );
  /** @type {any} */ (globalThis).setInterval = wrapLongTimer(
    "setInterval",
    rawSetInterval,
  );
  /** @type {any} */ (globalThis).clearTimeout = (/** @type {any} */ h) =>
    clearLongTimer(rawClearTimeout, h);
  /** @type {any} */ (globalThis).clearInterval = (/** @type {any} */ h) =>
    clearLongTimer(rawClearInterval, h);

  /**
   * One event per timer still armed at the end of `phaseName`, so the call
   * site table names where it was created and a per-owner count is exact.
   * @param {"startup" | "idle" | "timer"} phaseName
   */
  function emitArmedLongTimers(phaseName) {
    for (const t of longTimers.values()) {
      if (t.createdPhase !== phaseName) continue;
      emit({
        kind: "longLivedTimers",
        owner: t.owner,
        callSite: t.callSite,
        api: t.kind,
        ms: t.delay,
      });
    }
  }

  /**
   * The seam a harness command uses (the `timer` scenario): fire every armed
   * long timer once inside a `timer` phase, then let its work drain. The one
   * place a phase is wrapped around a callback the probe itself invokes; the
   * plan allows ALS only here, and a global phase is enough because the probe
   * owns the call.
   */
  const seam = {
    /** @param {number} [drainMs] @returns {Promise<number>} timers fired */
    async fireTimers(drainMs = 500) {
      const list = [...longTimers.values()];
      if (!list.length) return 0;
      phase = "timer";
      emit({ kind: "phase", to: "timer", why: "timer-scenario" });
      for (const t of list) {
        if (t.kind === "setTimeout") longTimers.delete(t.id);
        try {
          t.fire();
        } catch {
          // a timer that throws is pi's failure, not the probe's
        }
      }
      await new Promise((resolve) => rawSetTimeout(resolve, drainMs));
      phase = "idle";
      emit({ kind: "phase", to: "idle", why: "timer-drained" });
      return list.length;
    },
    /** @returns {string} */
    phase: () => phase,
    /**
     * The scenario driver flips the phase around work the probe cannot see
     * (a reload, a shutdown). Seriality is pi's: it processes RPC commands one
     * at a time, and the harness command owns the transition.
     * @param {"startup" | "reload" | "shutdown" | "timer" | "idle"} to
     */
    setPhase(to) {
      phase = to;
      emit({ kind: "phase", to, why: "harness" });
    },
  };
  /** @type {any} */ (globalThis)[Symbol.for("pmb.freeze.probe")] = seam;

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
      // The startup phase ends here: a timer still armed from it is the count
      // C9 gates, and it must be emitted before the phase flips.
      emitArmedLongTimers("startup");
      stopProfile();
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
    stopProfile();
    // A timer still armed when the process ends belongs to the phase it was
    // created in. Startup timers were already emitted when the phase closed;
    // emitting `phase` covers the probe run that never saw an RPC reply, and
    // the idle phase covers everything after it. A startup timer is never
    // charged twice, because the phase is no longer startup once it closed.
    emitArmedLongTimers(/** @type {"startup" | "idle" | "timer"} */ (phase));
    emit({
      kind: "summary",
      samples: sampleTicks,
      blocks: blockCount,
      blocksDropped: dropped,
      threadCpuSupported: cpuSupported,
      uptimeMs: number(now() - t0, 0),
    });
  });

  startProfile();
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
