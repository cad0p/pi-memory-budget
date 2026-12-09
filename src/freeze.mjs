// Aggregation of freeze-probe events (pure, no I/O).
//
// A freeze check is a count of an event class in a scenario, attributed to an
// owner. Counts do not move with machine load; durations are advisory. See the
// approved plan open-source/github/pi-memory-budget/plans/2026-12-03-deterministic-freeze-checks.

/**
 * The counted event classes. The first three are step 1, `syncNonRegularRead`
 * came from the 2026-12-09 freeze (a sync read of pi's own terminal or of a
 * FIFO with no writer — a call that need never return, so the size-based and
 * block-based counters cannot see it), `identicalRewrites` and
 * `longLivedTimers` are step 3, and the pi-internal counters are step 4.
 *
 * A count is stored under the counter's own key and, like every counter, only
 * once an event was attributed to it: a run that measured nothing carries the
 * three base keys, and the report reads a missing key as 0. That is what keeps
 * a summary stable between a run that measured a new class and one that did
 * not, and it keeps the JSON honest ("absent" and "0" both mean no event was
 * counted; the base keys are emitted for every summary for readability).
 */
import { FREEZE_PHASES } from "./freeze-scenarios.mjs";

export const FREEZE_COUNTERS = Object.freeze([
  "syncSpawn",
  "asyncSpawn",
  "bigSyncFs",
  "syncNonRegularRead",
  "identicalRewrites",
  "longLivedTimers",
  "providerRegistrations",
  "providerState",
  "snapshotRebuilds",
  "moduleEvals",
  "moduleReEvals",
]);

/** @typedef {typeof FREEZE_COUNTERS[number]} FreezeCounter */

/** Owners that are not extensions: reported, never charged to a consumer. */
export const NON_EXTENSION_OWNERS = Object.freeze([
  "pi-core",
  "node",
  "unknown",
]);

/** Below this a gap is not even recorded by the probe. */
export const BLOCK_ADVISORY_MS = 20;
/** The owner-approved gate for a qualified block (recorded, gated in step 3). */
export const BLOCK_GATE_MS = 75;
/** Blocks kept per run in the JSON report. */
const MAX_BLOCK_ITEMS = 50;

/**
 * @typedef {import("./freeze-runner.mjs").FreezeEvent} FreezeEvent
 * @typedef {Record<string, number> & { syncSpawn: number, asyncSpawn: number, bigSyncFs: number }} Counts
 * @typedef {object} CallSite
 * @property {string} owner
 * @property {string} kind
 * @property {string} phase
 * @property {string | null} callSite
 * @property {number} count
 * @property {number} maxMs
 * @property {number} totalMs
 * @property {number} maxKb
 * @property {string | null} path first path the counter carried here (the
 *   offending file for bigSyncFs and syncNonRegularRead)
 * @property {string | null} target a non-regular read's target type
 * @typedef {object} BlockItem
 * @property {number} ms
 * @property {number | null} cpuMs
 * @property {number | null} spanMs duration of the sync call the probe saw
 *   covering this gap, null when no call covered it: a call under the gate
 *   spans a gap without being a block itself, and the two are counted apart
 * @property {string} owner
 * @property {string} [ownerFrom]
 * @property {string | null} callSite
 * @property {boolean} spanning
 * @property {boolean} qualified
 * @property {string} phase
 * @typedef {object} FreezeSummary
 * @property {boolean} probeReady the probe announced itself in this process
 * @property {"probe" | "runner" | "none"} phaseSource who closed the startup phase
 * @property {number | null} pid
 * @property {number | null} startupMs first RPC reply
 * @property {number} events
 * @property {number} samples probe sampler ticks
 * @property {Counts} total every counter over the whole run
 * @property {Counts} startup counters in the startup phase
 * @property {Counts} idle counters after the first RPC reply
 * @property {Record<string, Counts>} owners counts per owner over the whole run
 * @property {Record<string, Record<string, Counts>>} ownersByPhase
 *   per owner and phase: a scenario's gate reads its own phase (startup for
 *   fresh/resume, reload/shutdown/timer for the driver scenarios), the idle
 *   one is reported only
 * @property {RunExit | null} run how the pi process ended
 * @property {CallSite[]} callSites aggregated call sites, most frequent first
 * @property {{ byPhase: Record<string, { over20: number, overGate: number, qualified: number, qualifiedSpanning: number, qualifiedUnspanned: number, maxMs: number }>, gateMs: number, over20: number, over75: number, qualifiedOver75: number, maxMs: number, items: BlockItem[], dropped: number }} blocks
 *   byPhase.<scenario gate phase> is what the gate reads. qualifiedSpanning counts the
 *   extension's own sync calls at or over the gate (a sync subprocess or a
 *   large sync fs call, either of which blocks the main thread for its whole
 *   duration) and qualifiedUnspanned the sampled gaps only CPU can explain;
 *   the two need different rules, so they are counted apart.
 * @property {{ startup: Calibration | null, idle: Calibration | null }} calibration the
 *   probe's fixed cpu loop, timed once in each phase: the in-process validity
 *   signal
 * @property {HostPressure | null} pressure host pressure read around the run
 * @property {string[]} seams pi-internal seams the harness could not attach
 *   (for example `modelRuntime`): a counter read through a missing seam is
 *   INCONCLUSIVE, never a silent 0
 * @property {number} factories harness factory executions in this process: one
 *   per normal start, two after a reload (proof that the reload happened)
 */

/** One timed pass of the probe's calibration loop.
 * @typedef {object} Calibration
 * @property {"startup" | "idle"} where
 * @property {number} iterations
 * @property {number} wallMs
 * @property {number | null} cpuMs
 * @property {number | null} ratio wall / cpu, never under 1
 */

/** @typedef {import("./freeze-pressure.mjs").HostPressure} HostPressure */

/** One row of a per-phase candidate-minus-vanilla comparison.
 * @typedef {{ owner: string, phase: string, candidate: Counts, vanilla: Counts, delta: Counts }} FreezeDeltaRow */

/** The three base counters every summary carries. @returns {Counts} */
export function zeroCounts() {
  return { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 };
}

/** @param {Record<string, number>} bucket @param {string} counter @param {number} [by] */
function bump(bucket, counter, by = 1) {
  bucket[counter] = (bucket[counter] ?? 0) + by;
}

/**
 * @typedef {object} RunExit
 * @property {number | null} exitT seconds after spawn at which pi exited, null while it was still up
 * @property {number | null} code
 * @property {string | null} signal
 * @property {boolean} exitedDuringMeasurement pi was gone before the idle tail ended
 */

/**
 * The phase of an event is the phase the probe stamped on it. There is no
 * runner-side fallback cut: the runner's clock (spawn) and the probe's clock
 * (process start) differ by node's own boot, so a cut made across the two
 * charges idle work to startup, silently, which is the reverse of what a gate
 * needs. When the probe never saw the reply every event stays in startup and
 * `phaseSource` says `none`, so the counts read as the upper bound they are.
 * @param {FreezeEvent[]} events
 * @param {{ run?: RunExit | null, blockMs?: number, pressure?: HostPressure | null }} [opts] blockMs: the gate the
 *   per-phase block counts are banded at (default 75, the owner-approved gate;
 *   `freeze.thresholds.blockMs` can move it, and the counts follow it).
 *   pressure: the host readings the runner took around this run.
 * @returns {FreezeSummary}
 */
export function summarizeFreeze(events, opts = {}) {
  /** @type {Record<string, Counts>} */
  const owners = {};
  /** @type {Record<string, Record<string, Counts>>} */
  const ownersByPhase = { startup: {}, idle: {} };
  const total = zeroCounts();
  const startup = zeroCounts();
  const idle = zeroCounts();
  /** @type {Map<string, CallSite>} */
  const sites = new Map();
  const gateMs = opts.blockMs ?? BLOCK_GATE_MS;
  /** @type {Record<string, number>} an extension's own sync calls at or over the gate, per phase */
  const syncOverGate = {};
  /** @type {BlockItem[]} */
  const blocks = [];
  let dropped = 0;
  let samples = 0;
  let factories = 0;
  /** @type {Set<string>} */
  const seams = new Set();
  let startupMs = null;
  let pid = null;
  let probeReady = false;
  let phaseSource = /** @type {"probe" | "none"} */ ("none");
  /** @type {{ startup: Calibration | null, idle: Calibration | null }} */
  const calibration = { startup: null, idle: null };
  /** @param {FreezeEvent} e @returns {string} */
  const phaseOf = (e) =>
    typeof e.phase === "string" && FREEZE_PHASES.includes(e.phase)
      ? e.phase
      : "startup";
  for (const e of events) {
    if (e.kind === "ready") {
      probeReady = true;
      if (typeof e.pid === "number") pid = e.pid;
      continue;
    }
    if (e.kind === "phase") {
      if (e.to === "idle") {
        phaseSource = "probe";
        if (typeof e.startupMs === "number") startupMs = e.startupMs;
      }
      continue;
    }
    if (e.kind === "summary") {
      if (typeof e.samples === "number") samples = e.samples;
      if (typeof e.blocksDropped === "number") dropped = e.blocksDropped;
      continue;
    }
    if (e.kind === "harnessFactory") {
      factories += 1;
      continue;
    }
    if (e.kind === "seam") {
      if (typeof e.seam === "string") seams.add(e.seam);
      continue;
    }
    if (e.kind === "calibration") {
      // The first pass in each phase is the one the validity rule reads: a
      // later one is a re-measurement the probe never makes.
      const where = e.where === "idle" ? "idle" : "startup";
      if (calibration[where] === null)
        calibration[where] = {
          where,
          iterations: typeof e.iterations === "number" ? e.iterations : 0,
          wallMs: typeof e.wallMs === "number" ? e.wallMs : 0,
          cpuMs: typeof e.cpuMs === "number" ? e.cpuMs : null,
          ratio: typeof e.ratio === "number" ? e.ratio : null,
        };
      continue;
    }
    if (e.kind === "block") {
      const ms = typeof e.ms === "number" ? e.ms : 0;
      blocks.push({
        ms,
        cpuMs: typeof e.cpuMs === "number" ? e.cpuMs : null,
        spanMs: typeof e.spanMs === "number" ? e.spanMs : null,
        owner: e.owner ?? "any",
        ownerFrom: e.ownerFrom,
        callSite: e.callSite ?? null,
        spanning: e.spanning === true,
        qualified: e.qualified === true,
        phase: phaseOf(e),
      });
      continue;
    }
    if (!FREEZE_COUNTERS.includes(e.kind)) continue;
    const owner = e.owner ?? "unknown";
    let bucket = owners[owner];
    if (!bucket) {
      bucket = zeroCounts();
      owners[owner] = bucket;
    }
    const which = e.kind;
    // A phase-end summary event carries how many timers were still armed
    // (`count`), not one event per timer: incrementing by 1 would turn "2
    // timers still armed" into "one long-lived timer".
    // Two counters are a state, not one event: a phase-end timer count and
    // the providers present at the first session_start.
    const by =
      (which === "longLivedTimers" || which === "providerState") &&
      typeof e.count === "number"
        ? e.count
        : 1;
    // A zero provider state is a measurement: "this run saw no configured
    // provider", not "the harness failed". It stays a 0 row (the per-owner
    // bucket exists); a zero timer state has nothing to report.
    if (by <= 0 && which !== "providerState") continue;
    bump(bucket, which, by);
    bump(total, which, by);
    const phase = phaseOf(e);
    // A sync call at or over the gate IS a block: its own duration is the gap,
    // measured directly, so no sampler and no scheduler can hide it. Counted
    // here rather than from the sampled gap, which on a descheduled host can be
    // much longer than the call and would then not look "spanned" at all.
    //
    // Both sync classes count: a spawnSync/execSync/execFileSync and a large
    // sync fs read or write block the main thread for their whole duration, and
    // the size-based bigSyncFs counter does not say how long that was. An
    // extension that declares the call (a 2 MiB read it has to do) still gets
    // the block row, because "I make one large sync read" and "I freeze the TUI
    // for 200 ms doing it" are different claims.
    //
    // Only the extension's own call is charged: pi-core and node work is never
    // charged to a consumer (decision 4 of the plan), and an "unknown" call — a
    // dependency hoisted out of the extension root — is not evidence about the
    // extension either.
    if (
      (which === "syncSpawn" || which === "bigSyncFs") &&
      (e.ms ?? 0) >= gateMs &&
      !NON_EXTENSION_OWNERS.includes(owner)
    )
      syncOverGate[phase] = (syncOverGate[phase] ?? 0) + 1;
    let byPhase = ownersByPhase[phase];
    if (!byPhase) {
      byPhase = {};
      ownersByPhase[phase] = byPhase;
    }
    let phaseBucket = byPhase[owner];
    if (!phaseBucket) {
      phaseBucket = zeroCounts();
      byPhase[owner] = phaseBucket;
    }
    bump(phaseBucket, which, by);
    if (phase === "startup") bump(startup, which, by);
    else if (phase === "idle") bump(idle, which, by);
    const key = `${owner}\u0000${which}\u0000${phase}\u0000${e.callSite ?? ""}`;
    let site = sites.get(key);
    if (!site) {
      site = {
        owner,
        kind: which,
        phase,
        callSite: e.callSite ?? null,
        count: 0,
        maxMs: 0,
        totalMs: 0,
        maxKb: 0,
        // The first one is the evidence a reviewer needs; the count still
        // covers every event at this site, so a later path cannot hide one.
        path: e.path ?? null,
        target: e.target ?? null,
      };
      sites.set(key, site);
    }
    site.count += 1;
    site.maxMs = Math.max(site.maxMs, e.ms ?? 0);
    site.totalMs += e.ms ?? 0;
    site.maxKb = Math.max(site.maxKb, e.kb ?? 0);
  }
  /** @param {string} phase */
  const bandOf = (phase) => {
    const inPhase = blocks.filter((b) => b.phase === phase);
    const qualified = inPhase.filter((b) => b.ms >= gateMs && b.qualified);
    return {
      over20: inPhase.filter((b) => b.ms >= BLOCK_ADVISORY_MS).length,
      overGate: inPhase.filter((b) => b.ms >= gateMs).length,
      qualified: qualified.length,
      // Two classes, two rules. A sync call over the gate is deterministic
      // evidence: it is counted from the call itself (its duration), not from
      // the sampled gap, because on a descheduled host the gap is longer than
      // the call and the gap would not look spanned at all. Everything else is
      // the host-dependent class, which the repeat rule and the validity rule
      // exist for.
      qualifiedSpanning: syncOverGate[phase] ?? 0,
      // A gap a SUB-gate call covers belongs here, not in the bucket above and
      // not nowhere: a 40 ms call that covers half of an 80 ms gap spans the
      // gap without being a block itself, and dropping the gap because it
      // looked "spanned" would let a real 80 ms freeze through as a PASS. Only
      // a gap an extension-owned call at or over the gate explains is charged
      // to that call's count instead.
      qualifiedUnspanned: qualified.filter(
        (b) =>
          !(
            b.spanning &&
            (b.spanMs ?? 0) >= gateMs &&
            !NON_EXTENSION_OWNERS.includes(b.owner)
          ),
      ).length,
      maxMs: inPhase.length ? Math.max(...inPhase.map((b) => b.ms)) : 0,
    };
  };
  blocks.sort((a, b) => b.ms - a.ms);
  return {
    probeReady,
    phaseSource,
    pid,
    startupMs,
    events: events.length,
    samples,
    total,
    startup,
    idle,
    owners,
    ownersByPhase,
    run: opts.run ?? null,
    calibration,
    pressure: opts.pressure ?? null,
    seams: [...seams].sort(),
    factories,
    callSites: [...sites.values()].sort(
      (a, b) => b.count - a.count || b.maxMs - a.maxMs,
    ),
    blocks: {
      // Per-phase bands: the gate reads the scenario's own phase, and a
      // scenario-wide count would let background work decide a build.
      byPhase: Object.fromEntries(
        FREEZE_PHASES.filter(
          (p) =>
            p === "startup" ||
            p === "idle" ||
            blocks.some((b) => b.phase === p),
        ).map((p) => [p, bandOf(p)]),
      ),
      gateMs,
      over20: blocks.filter((b) => b.ms >= BLOCK_ADVISORY_MS).length,
      over75: blocks.filter((b) => b.ms >= BLOCK_GATE_MS).length,
      qualifiedOver75: blocks.filter(
        (b) => b.ms >= BLOCK_GATE_MS && b.qualified,
      ).length,
      maxMs: blocks.length ? blocks[0].ms : 0,
      items: blocks.slice(0, MAX_BLOCK_ITEMS),
      dropped,
    },
  };
}

/**
 * Candidate minus vanilla, per owner and counter, over the owners present in
 * either run. A vanilla-only owner (pi's own code changing) shows as negative
 * and is reported, never gated.
 *
 * The phase is required, not defaulted: a gate reads one phase, and the phase
 * whose counts are being subtracted must be visible at the call site rather
 * than implied by whatever the summary happened to hold.
 * @param {FreezeSummary} candidate
 * @param {FreezeSummary} vanilla
 * @param {string} phase
 * @returns {FreezeDeltaRow[]}
 */
export function freezeDelta(candidate, vanilla, phase) {
  /** @param {FreezeSummary} s @returns {Record<string, Counts>} */
  const side = (s) =>
    phase === "total" ? s.owners : (s.ownersByPhase?.[phase] ?? {});
  const cSide = side(candidate);
  const vSide = side(vanilla);
  /** @type {Set<string>} */
  const names = new Set([...Object.keys(cSide), ...Object.keys(vSide)]);
  return [...names]
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((owner) => {
      const c = cSide[owner] ?? zeroCounts();
      const v = vSide[owner] ?? zeroCounts();
      /** @type {Counts} */
      const delta = zeroCounts();
      // Extra counters are added only when either side counted one, so a
      // summary that measured none of them keeps the three base keys.
      for (const counter of FREEZE_COUNTERS) {
        const d = (c[counter] ?? 0) - (v[counter] ?? 0);
        if (counter in delta || d !== 0) delta[counter] = d;
      }
      return {
        owner,
        phase,
        candidate: { ...c },
        vanilla: { ...v },
        delta,
      };
    });
}

/** Extension owners first, then pi-core, node, unknown, then anything else.
 * @param {string} name @returns {number} */
function order(name) {
  const i = NON_EXTENSION_OWNERS.indexOf(name);
  return i < 0 ? -1 : i;
}

/**
 * Collapses several runs of the same configuration into one summary.
 *
 * Counts are the WORST run, never a mean: a count is something a run measured
 * ("this extension started one subprocess"), and two runs that disagree mean
 * the extension CAN do it — the first-run cache miss is the usual reason. A
 * mean of 0 and 1 would print "0.5", which is not a count anyone measured and
 * is not even a legal budget value. Durations stay medians, because they are
 * advisory and a single slow run is not the signal they carry.
 * @param {FreezeSummary[]} runs
 * @returns {FreezeSummary}
 */
export function aggregateRuns(runs) {
  const ok = runs.filter((r) => r?.probeReady);
  const use = ok.length ? ok : runs.filter(Boolean);
  if (use.length <= 1) return use[0];
  /** @type {Record<string, Counts>} */
  const owners = {};
  for (const name of new Set(use.flatMap((r) => Object.keys(r.owners)))) {
    owners[name] = worstCounts(use.map((r) => r.owners[name] ?? zeroCounts()));
  }
  /** @type {Record<string, Record<string, Counts>>} */
  const ownersByPhase = {};
  for (const phase of new Set(
    use.flatMap((r) => Object.keys(r.ownersByPhase ?? {})),
  )) {
    ownersByPhase[phase] = {};
    for (const name of new Set(
      use.flatMap((r) => Object.keys(r.ownersByPhase?.[phase] ?? {})),
    )) {
      ownersByPhase[phase][name] = worstCounts(
        use.map((r) => r.ownersByPhase?.[phase]?.[name] ?? zeroCounts()),
      );
    }
  }
  const med = (/** @type {(r: FreezeSummary) => number} */ f) =>
    medianOf(use.map(f));
  return {
    probeReady: use.every((r) => r.probeReady),
    phaseSource: use[0].phaseSource,
    pid: use[0].pid,
    startupMs: med((r) => r.startupMs ?? 0),
    events: med((r) => r.events),
    samples: med((r) => r.samples),
    total: worstCounts(use.map((r) => r.total)),
    startup: worstCounts(use.map((r) => r.startup)),
    idle: worstCounts(use.map((r) => r.idle)),
    owners,
    ownersByPhase,
    // How pi ended is a fact about one process, not a median: keep the last
    // run's, which is the one whose idle tail was cut short if any was.
    run: use[use.length - 1].run ?? null,
    calibration: worstCalibration(use),
    pressure: worstPressure(use),
    seams: [...new Set(use.flatMap((r) => r.seams ?? []))].sort(),
    factories: Math.max(...use.map((r) => r.factories ?? 0)),
    callSites: medianCallSites(use),
    blocks: {
      // Blocks are advisory: the worst run is what a reviewer must look at, so
      // these are maxima, not medians (a block seen once still counts).
      byPhase: Object.fromEntries(
        [
          ...new Set(use.flatMap((r) => Object.keys(r.blocks.byPhase ?? {}))),
        ].map((phase) => [
          phase,
          maxBand(use.map((r) => r.blocks.byPhase?.[phase])),
        ]),
      ),
      gateMs: use[0].blocks.gateMs ?? BLOCK_GATE_MS,
      over20: Math.max(...use.map((r) => r.blocks.over20)),
      over75: Math.max(...use.map((r) => r.blocks.over75)),
      qualifiedOver75: Math.max(...use.map((r) => r.blocks.qualifiedOver75)),
      maxMs: Math.max(...use.map((r) => r.blocks.maxMs)),
      items: use
        .flatMap((r) => r.blocks.items)
        .sort((a, b) => b.ms - a.ms)
        .slice(0, MAX_BLOCK_ITEMS),
      dropped: Math.max(...use.map((r) => r.blocks.dropped)),
    },
  };
}

/**
 * The worst calibration pass per phase over several runs: a run whose own cpu
 * loop was descheduled is the one a reader must see, so this is a maximum and
 * the gate reads the per-run values, not this summary.
 * @param {FreezeSummary[]} runs
 * @returns {{ startup: Calibration | null, idle: Calibration | null }}
 */
export function worstCalibration(runs) {
  /** @param {"startup" | "idle"} where @returns {Calibration | null} */
  const of = (where) => {
    const list = runs
      .map((r) => r.calibration?.[where])
      .filter((c) => c !== null && c !== undefined);
    if (!list.length) return null;
    return list.reduce((a, b) => ((b.ratio ?? 0) > (a.ratio ?? 0) ? b : a));
  };
  return { startup: of("startup"), idle: of("idle") };
}

/**
 * The worst host pressure over several runs: the rule reads a maximum, because
 * one loaded run makes the block count untrustworthy.
 * @param {FreezeSummary[]} runs
 * @returns {HostPressure | null}
 */
function worstPressure(runs) {
  const list = /** @type {HostPressure[]} */ (
    runs.map((r) => r.pressure).filter((p) => p !== null && p !== undefined)
  );
  if (!list.length) return null;
  /** @param {number | null} a @param {number | null} b @returns {number | null} */
  const max = (a, b) =>
    a === null || a === undefined
      ? (b ?? null)
      : b === null || b === undefined
        ? a
        : Math.max(a, b);
  return list.reduce((a, b) => ({
    loadPerCore: max(a.loadPerCore, b.loadPerCore),
    cpuSome10: max(a.cpuSome10, b.cpuSome10),
    cpuFull10: max(a.cpuFull10, b.cpuFull10),
    stealShare: max(a.stealShare, b.stealShare),
    samples: a.samples,
    platform: a.platform,
  }));
}

/**
 * Call sites across several runs. The count is the worst run, so it
 * reconciles with the per-owner table; durations and sizes are the worst seen
 * too, because a duration is advisory and a reviewer looks at the worst.
 * @param {FreezeSummary[]} runs
 * @returns {CallSite[]}
 */
function medianCallSites(runs) {
  /** @type {Map<string, { site: CallSite, counts: number[] }>} */
  const out = new Map();
  for (const r of runs) {
    for (const s of r.callSites) {
      const key = `${s.owner}\u0000${s.kind}\u0000${s.phase}\u0000${s.callSite ?? ""}`;
      const prev = out.get(key);
      if (prev) {
        prev.counts.push(s.count);
        prev.site.maxMs = Math.max(prev.site.maxMs, s.maxMs);
        prev.site.totalMs = Math.max(prev.site.totalMs, s.totalMs);
        prev.site.maxKb = Math.max(prev.site.maxKb, s.maxKb);
        prev.site.path ??= s.path ?? null;
        prev.site.target ??= s.target ?? null;
      } else {
        out.set(key, { site: { ...s }, counts: [s.count] });
      }
    }
  }
  return [...out.values()]
    .map(({ site, counts }) => ({ ...site, count: Math.max(0, ...counts) }))
    .sort((a, b) => b.count - a.count || b.maxMs - a.maxMs);
}

/**
 * Worst band over several runs: a block seen once still counts, so every
 * figure is a maximum, never a median.
 * @param {(Record<string, number> | undefined)[]} bands
 * @returns {{ over20: number, overGate: number, qualified: number, qualifiedSpanning: number, qualifiedUnspanned: number, maxMs: number }}
 */
function maxBand(bands) {
  /** @param {string} k */
  const get = (k) => Math.max(0, ...bands.map((b) => Number(b?.[k] ?? 0)));
  return {
    over20: get("over20"),
    overGate: get("overGate"),
    qualified: get("qualified"),
    qualifiedSpanning: get("qualifiedSpanning"),
    qualifiedUnspanned: get("qualifiedUnspanned"),
    maxMs: get("maxMs"),
  };
}

/**
 * The largest count each counter reached in any run: a count is a fact one run
 * measured, and an extension that counted 1 in one run can count 1 again.
 * @param {Counts[]} list @returns {Counts}
 */
function worstCounts(list) {
  /** @type {Counts} */
  const out = zeroCounts();
  const seen = new Set(list.flatMap((c) => Object.keys(c)));
  for (const counter of FREEZE_COUNTERS) {
    if (!seen.has(counter) && !(counter in out)) continue;
    out[counter] = Math.max(0, ...list.map((c) => Number(c[counter] ?? 0)));
  }
  return out;
}

/** @param {number[]} v @returns {number} */
function medianOf(v) {
  if (v.length === 0) return 0;
  const s = [...v].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
