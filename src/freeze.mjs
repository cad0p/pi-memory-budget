// Aggregation of freeze-probe events (pure, no I/O).
//
// A freeze check is a count of an event class in a scenario, attributed to an
// owner. Counts do not move with machine load; durations are advisory. See the
// approved plan open-source/github/pi-memory-budget/plans/2026-12-03-deterministic-freeze-checks.

/** The counted event classes of step 1. */
export const FREEZE_COUNTERS = Object.freeze([
  "syncSpawn",
  "asyncSpawn",
  "bigSyncFs",
]);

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
 * @typedef {{ syncSpawn: number, asyncSpawn: number, bigSyncFs: number }} Counts
 * @typedef {object} CallSite
 * @property {string} owner
 * @property {string} kind
 * @property {"startup" | "idle"} phase
 * @property {string | null} callSite
 * @property {number} count
 * @property {number} maxMs
 * @property {number} totalMs
 * @property {number} maxKb
 * @typedef {object} BlockItem
 * @property {number} ms
 * @property {number | null} cpuMs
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
 * @property {CallSite[]} callSites aggregated call sites, most frequent first
 * @property {{ over20: number, over75: number, qualifiedOver75: number, maxMs: number, items: BlockItem[], dropped: number }} blocks
 */

/** @returns {Counts} */
function zero() {
  return { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 };
}

/**
 * @param {FreezeEvent[]} events
 * @param {{ idleCutMs?: number | null }} [opts] idleCutMs: the runner's own
 *   measurement of when the first RPC reply arrived. It is the fallback for
 *   closing the startup phase when the probe did not see the reply (a pi build
 *   that writes RPC to fd 1 through fs instead of process.stdout would leave
 *   the probe's phase on `startup` for ever and charge idle work to startup).
 * @returns {FreezeSummary}
 */
export function summarizeFreeze(events, opts = {}) {
  /** @type {Record<string, Counts>} */
  const owners = {};
  const total = zero();
  const startup = zero();
  const idle = zero();
  /** @type {Map<string, CallSite>} */
  const sites = new Map();
  /** @type {BlockItem[]} */
  const blocks = [];
  let dropped = 0;
  let samples = 0;
  let startupMs = null;
  let pid = null;
  let probeReady = false;
  let phaseSource = /** @type {"probe" | "runner" | "none"} */ ("none");
  /** @param {FreezeEvent} e @returns {"startup" | "idle"} */
  const phaseOf = (e) => {
    if (e.phase === "idle") return "idle";
    if (phaseSource === "probe") return "startup";
    const cut = opts.idleCutMs;
    return typeof cut === "number" && e.t > cut ? "idle" : "startup";
  };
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
    if (e.kind === "block") {
      const ms = typeof e.ms === "number" ? e.ms : 0;
      blocks.push({
        ms,
        cpuMs: typeof e.cpuMs === "number" ? e.cpuMs : null,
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
      bucket = zero();
      owners[owner] = bucket;
    }
    const which = /** @type {"syncSpawn" | "asyncSpawn" | "bigSyncFs"} */ (
      e.kind
    );
    bucket[which] += 1;
    total[which] += 1;
    const phase = phaseOf(e);
    if (phase === "startup") startup[which] += 1;
    else idle[which] += 1;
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
      };
      sites.set(key, site);
    }
    site.count += 1;
    site.maxMs = Math.max(site.maxMs, e.ms ?? 0);
    site.totalMs += e.ms ?? 0;
    site.maxKb = Math.max(site.maxKb, e.kb ?? 0);
  }
  if (phaseSource === "none" && typeof opts.idleCutMs === "number") {
    phaseSource = "runner";
    startupMs = opts.idleCutMs;
  }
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
    callSites: [...sites.values()].sort(
      (a, b) => b.count - a.count || b.maxMs - a.maxMs,
    ),
    blocks: {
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
 * @param {FreezeSummary} candidate
 * @param {FreezeSummary} vanilla
 * @returns {{ owner: string, candidate: Counts, vanilla: Counts, delta: Counts }[]}
 */
export function freezeDelta(candidate, vanilla) {
  /** @type {Set<string>} */
  const names = new Set([
    ...Object.keys(candidate.owners),
    ...Object.keys(vanilla.owners),
  ]);
  return [...names]
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((owner) => {
      const c = candidate.owners[owner] ?? zero();
      const v = vanilla.owners[owner] ?? zero();
      return {
        owner,
        candidate: { ...c },
        vanilla: { ...v },
        delta: {
          syncSpawn: c.syncSpawn - v.syncSpawn,
          asyncSpawn: c.asyncSpawn - v.asyncSpawn,
          bigSyncFs: c.bigSyncFs - v.bigSyncFs,
        },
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
 * Collapses several runs of the same configuration into one summary. Counts
 * are deterministic, so the median is the run value itself in the normal case
 * and absorbs the rare first-run cache miss when it is not; durations stay
 * advisory. Returns the only run when there is one.
 * @param {FreezeSummary[]} runs
 * @returns {FreezeSummary}
 */
export function medianSummary(runs) {
  const ok = runs.filter((r) => r?.probeReady);
  const use = ok.length ? ok : runs.filter(Boolean);
  if (use.length <= 1) return use[0];
  /** @type {Record<string, Counts>} */
  const owners = {};
  for (const name of new Set(use.flatMap((r) => Object.keys(r.owners)))) {
    owners[name] = medianCounts(
      use.map(
        (r) => r.owners[name] ?? { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 },
      ),
    );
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
    total: medianCounts(use.map((r) => r.total)),
    startup: medianCounts(use.map((r) => r.startup)),
    idle: medianCounts(use.map((r) => r.idle)),
    owners,
    callSites: medianCallSites(use),
    blocks: {
      // Blocks are advisory: the worst run is what a reviewer must look at, so
      // these are maxima, not medians (a block seen once still counts).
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
 * Call sites across several runs. The count is the median, so it reconciles
 * with the per-owner table (a median too); durations and sizes are the worst
 * seen, because a duration is advisory and a reviewer looks at the worst.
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
      } else {
        out.set(key, { site: { ...s }, counts: [s.count] });
      }
    }
  }
  return [...out.values()]
    .map(({ site, counts }) => ({ ...site, count: medianOf(counts) }))
    .sort((a, b) => b.count - a.count || b.maxMs - a.maxMs);
}

/** @param {Counts[]} list @returns {Counts} */
function medianCounts(list) {
  return {
    syncSpawn: medianOf(list.map((c) => c.syncSpawn)),
    asyncSpawn: medianOf(list.map((c) => c.asyncSpawn)),
    bigSyncFs: medianOf(list.map((c) => c.bigSyncFs)),
  };
}

/** @param {number[]} v @returns {number} */
function medianOf(v) {
  if (v.length === 0) return 0;
  const s = [...v].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
