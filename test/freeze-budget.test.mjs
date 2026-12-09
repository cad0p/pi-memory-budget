// The freeze gate: config validation, evaluation, waivers and --record.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UsageError } from "../src/args.mjs";
import { aggregateRuns, freezeDelta, summarizeFreeze } from "../src/freeze.mjs";
import {
  ANY_OWNER,
  evaluateFreeze,
  FREEZE_DEFAULT_LIMITS,
  FREEZE_DEFAULT_REPEAT,
  FREEZE_DEFAULT_THRESHOLDS,
  FREEZE_GATE_COUNTERS,
  recordFreeze,
  resolveFreezeConfig,
} from "../src/freeze-budget.mjs";
import { renderFreezeMarkdown } from "../src/freeze-report.mjs";
import { extensionRoots } from "../src/freeze-roots.mjs";
import {
  assessScenario,
  FREEZE_VALIDITY_DEFAULTS,
} from "../src/freeze-validity.mjs";

/** A quiet host: every validity signal passes.
 * @type {import("../src/freeze-pressure.mjs").HostPressure}
 */
const QUIET = Object.freeze({
  loadPerCore: 0.4,
  cpuSome10: 2,
  cpuFull10: 0,
  stealShare: 0,
  samples: { before: null, after: null },
  platform: "linux/proc",
});

/** A loaded host: load and cpu pressure both over their limits.
 * @type {import("../src/freeze-pressure.mjs").HostPressure}
 */
const LOADED = Object.freeze({
  loadPerCore: 5,
  cpuSome10: 70,
  cpuFull10: 40,
  stealShare: 0,
  samples: { before: null, after: null },
  platform: "linux/proc",
});

/**
 * The events of one run: startup counters, optional blocks, a calibration pass
 * (so the run has an in-process validity signal) and the phase boundary.
 * @param {Partial<{ syncSpawn: number, asyncSpawn: number, bigSyncFs: number }>} [c]
 * @param {{ blocks?: number, spanning?: number, calibrationRatio?: number, bigFsMs?: number }} [o]
 */
function candidateEvents(c = {}, o = {}) {
  /** @type {import("../src/freeze-runner.mjs").FreezeEvent[]} */
  const ev = [
    { t: 0, phase: "startup", kind: "ready", pid: 1 },
    {
      t: 1,
      phase: "startup",
      kind: "calibration",
      where: "startup",
      wallMs: o.calibrationRatio ?? 1,
      cpuMs: 1,
      ratio: o.calibrationRatio ?? 1,
      iterations: 1,
    },
  ];
  for (let i = 0; i < (c.syncSpawn ?? 0); i++)
    ev.push({ t: 2, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 1 });
  for (let i = 0; i < (c.asyncSpawn ?? 0); i++)
    ev.push({ t: 3, phase: "startup", kind: "asyncSpawn", owner: "fx", ms: 1 });
  for (let i = 0; i < (c.bigSyncFs ?? 0); i++)
    ev.push({
      t: 4,
      phase: "startup",
      kind: "bigSyncFs",
      owner: "fx",
      kb: 300,
      ms: o.bigFsMs ?? 0,
    });
  // Every other counted class, one event each: a step-3/4 counter must reach
  // the gate the same way the three base ones do.
  const allCounts = /** @type {Record<string, number>} */ (c);
  for (const counter of [
    "syncNonRegularRead",
    "identicalRewrites",
    "longLivedTimers",
    "providerRegistrations",
    "providerState",
    "snapshotRebuilds",
    "moduleEvals",
    "moduleReEvals",
  ]) {
    for (let i = 0; i < (allCounts[counter] ?? 0); i++)
      ev.push({ t: 4.2, phase: "startup", kind: counter, owner: "fx", ms: 1 });
  }
  for (let i = 0; i < (o.blocks ?? 0); i++)
    ev.push({
      t: 4.5,
      phase: "startup",
      kind: "block",
      ms: 120,
      cpuMs: 118,
      qualified: true,
      spanning: false,
      owner: "any",
      ownerFrom: "none",
    });
  for (let i = 0; i < (o.spanning ?? 0); i++) {
    // A sync call over the gate is what makes a block deterministic: its own
    // duration is the gap, measured directly.
    ev.push({
      t: 4.55,
      phase: "startup",
      kind: "syncSpawn",
      owner: "fx",
      api: "execFileSync",
      ms: 130,
    });
    ev.push({
      t: 4.6,
      phase: "startup",
      kind: "block",
      ms: 130,
      cpuMs: 2,
      qualified: true,
      spanning: true,
      owner: "fx",
      ownerFrom: "spanning-sync",
    });
  }
  ev.push({ t: 5, phase: "idle", kind: "phase", to: "idle", startupMs: 5 });
  return ev;
}

/** Vanilla's events: no extension, a calibration pass, an optional block.
 * @param {{ blocks?: number }} [o]
 */
function vanillaEvents(o = {}) {
  /** @type {import("../src/freeze-runner.mjs").FreezeEvent[]} */
  const ev = [
    { t: 0, phase: "startup", kind: "ready", pid: 2 },
    {
      t: 1,
      phase: "startup",
      kind: "calibration",
      where: "startup",
      wallMs: 1,
      cpuMs: 1,
      ratio: 1,
      iterations: 1,
    },
  ];
  for (let i = 0; i < (o.blocks ?? 0); i++)
    ev.push({
      t: 4,
      phase: "startup",
      kind: "block",
      ms: 120,
      cpuMs: 118,
      qualified: true,
      spanning: false,
      owner: "pi-core",
      ownerFrom: "none",
    });
  ev.push({ t: 5, phase: "idle", kind: "phase", to: "idle", startupMs: 5 });
  return ev;
}

/**
 * A FreezeResult-shaped object: a candidate with the given startup counts, a
 * vanilla with none, and deltas computed the way the orchestrator does it.
 * \`runs\` builds one run pair per entry, for the confirm-by-repeat rule.
 * @param {Record<string, number>} [c]
 * @param {{ owners?: { id: string, root: string }[], unclosed?: boolean, seams?: string[], blocks?: boolean | number, spanning?: number, blockMs?: number, runs?: { blocks?: number, spanning?: number, pressure?: any, calibrationRatio?: number, bigFsMs?: number }[], pressure?: any, repeat?: number, vanillaBlocks?: number | number[] }} [o]
 */
function resultOf(c = {}, o = {}) {
  const blockMs = o.blockMs ?? FREEZE_DEFAULT_THRESHOLDS.blockMs;
  const defaults = [
    {
      blocks: o.blocks === true ? 1 : (o.blocks ?? 0),
      spanning: o.spanning ?? 0,
      pressure: o.pressure ?? QUIET,
      calibrationRatio: 1,
    },
  ];
  /** @type {{ blocks?: number, spanning?: number, pressure?: any, calibrationRatio?: number, bigFsMs?: number }[]} */
  const specs = /** @type {any} */ (o.runs ?? defaults);
  /** @type {import("../src/freeze.mjs").FreezeSummary[]} */
  const candRuns = specs.map((spec) =>
    summarizeFreeze(
      candidateEvents(c, {
        blocks: spec.blocks,
        spanning: spec.spanning,
        calibrationRatio: spec.calibrationRatio,
        bigFsMs: spec.bigFsMs,
      }),
      { blockMs, pressure: spec.pressure ?? QUIET },
    ),
  );
  /** @type {import("../src/freeze.mjs").FreezeSummary[]} */
  const vanRuns = specs.map((_spec, i) =>
    summarizeFreeze(
      vanillaEvents({
        // A number for every run, or one entry per run: the vanilla signal
        // reads the SPREAD of these counts, so a test needs both shapes.
        blocks: Array.isArray(o.vanillaBlocks)
          ? (o.vanillaBlocks[i] ?? 0)
          : (o.vanillaBlocks ?? 0),
      }),
      { blockMs, pressure: QUIET },
    ),
  );
  const cand = aggregateRuns(candRuns);
  const van = aggregateRuns(vanRuns);
  if (o.unclosed) {
    // a probe that never saw the reply: everything stays in startup and the
    // report says so (phaseSource none), so nothing in that scenario gates
    cand.phaseSource = "none";
  }
  if (o.seams) cand.seams = o.seams;
  return {
    scenarios: {
      fresh: {
        candidate: cand,
        vanilla: van,
        runs: { candidate: candRuns, vanilla: vanRuns },
      },
    },
    deltas: {
      fresh: {
        startup: freezeDelta(cand, van, "startup"),
        idle: freezeDelta(cand, van, "idle"),
      },
    },
    validity: {
      fresh: assessScenario(
        candRuns,
        vanRuns,
        FREEZE_VALIDITY_DEFAULTS,
        o.repeat ?? 2,
      ),
    },
    meta: {
      owners: o.owners ?? [{ id: "fx", root: "/ext" }],
      repeat: o.repeat ?? 2,
      validityThresholds: FREEZE_VALIDITY_DEFAULTS,
      // The fields the markdown report prints: a result without them is not a
      // result the report can render at all.
      scenarios: ["fresh"],
      piVersion: "test",
      platform: "linux-test",
      runs: specs.length,
      idleMs: 2000,
      bigFsKb: 256,
      sampleMs: 10,
      blockGateMs: blockMs,
    },
  };
}

const cfg = (/** @type {Record<string, unknown>} */ raw) =>
  resolveFreezeConfig(raw, { scenarios: ["fresh"] });

test("freeze config: defaults, thresholds and the sections it accepts", () => {
  const c = cfg({});
  assert.deepEqual(c.defaults, { ...FREEZE_DEFAULT_LIMITS });
  assert.equal(
    c.repeat,
    FREEZE_DEFAULT_REPEAT,
    "confirm-by-repeat defaults to 2",
  );
  assert.deepEqual(c.validity, { ...FREEZE_VALIDITY_DEFAULTS });
  assert.deepEqual(c.thresholds, { ...FREEZE_DEFAULT_THRESHOLDS });
  assert.deepEqual(c.scenarios, ["fresh"]);
  assert.deepEqual(c.expect, {});
  assert.deepEqual(c.waivers, {});
  const full = cfg({
    scenarios: ["fresh", "resume"],
    defaults: { asyncSpawn: 2 },
    expect: { fx: { fresh: { syncSpawn: 1, asyncSpawn: 2 } } },
    thresholds: { blockMs: 100, bigSyncFsKb: 512 },
    waivers: { "fx.fresh.syncSpawn": "tracked in fx#1" },
  });
  assert.deepEqual(full.scenarios, ["fresh", "resume"]);
  assert.equal(full.defaults.asyncSpawn, 2);
  assert.equal(full.defaults.syncSpawn, 0, "an unset default keeps its 0");
  assert.deepEqual(full.expect.fx.fresh, { syncSpawn: 1, asyncSpawn: 2 });
  assert.deepEqual(full.thresholds, { blockMs: 100, bigSyncFsKb: 512 });
  assert.equal(full.waivers["fx.fresh.syncSpawn"], "tracked in fx#1");
  assert.deepEqual(FREEZE_GATE_COUNTERS, [
    "syncSpawn",
    "asyncSpawn",
    "bigSyncFs",
    "syncNonRegularRead",
    "identicalRewrites",
    "longLivedTimers",
    "providerRegistrations",
    "snapshotRebuilds",
    "moduleReEvals",
    "qualifiedBlocks",
  ]);
});

test("freeze config: every typo is refused, because a typo is a gate that does nothing", () => {
  /** @type {[Record<string, unknown>, RegExp][]} */
  const cases = [
    [{ typo: 1 }, /unknown key "typo"/],
    [{ scenarios: ["long"] }, /unknown scenario\(s\) long/],
    [{ scenarios: [] }, /non-empty array/],
    [{ defaults: { nope: 1 } }, /defaults: unknown counter "nope"/],
    [
      { defaults: { syncSpawn: -1 } },
      /defaults.syncSpawn must be a non-negative integer/,
    ],
    [{ defaults: { syncSpawn: 1.5 } }, /non-negative integer/],
    [{ expect: { fx: { long: { syncSpawn: 1 } } } }, /unknown scenario "long"/],
    [{ expect: { fx: { fresh: { nope: 1 } } } }, /unknown counter "nope"/],
    [{ expect: { fx: { fresh: { syncSpawn: -2 } } } }, /non-negative integer/],
    [{ thresholds: { blockMs: 0 } }, /blockMs must be a positive number/],
    [{ thresholds: { nope: 75 } }, /thresholds: unknown key "nope"/],
    [
      { waivers: { syncSpawn: "no scoping" } },
      /<extension>\.<scenario>\.<counter>/,
    ],
    [{ waivers: { "fx.long.syncSpawn": "x" } }, /names scenario "long"/],
    [{ waivers: { "fx.fresh.nope": "x" } }, /names counter "nope"/],
    [{ waivers: { "fx.fresh.syncSpawn": "  " } }, /non-empty reason/],
    [{ waivers: { "fx.fresh.syncSpawn": {} } }, /non-empty reason/],
  ];
  for (const [raw, re] of cases)
    assert.throws(
      () => cfg(raw),
      (e) => e instanceof UsageError && re.test(e.message),
      `${JSON.stringify(raw)} should be refused`,
    );
});

test("gate: an undeclared syncSpawn FAILs, a declared one PASSes", () => {
  const g = cfg({});
  const fail = evaluateFreeze(resultOf({ syncSpawn: 1 }), g);
  assert.equal(fail.verdict, "FAIL");
  assert.equal(fail.ok, false);
  const row = fail.checks.find((c) => c.id === "fx.fresh.syncSpawn");
  assert.ok(row, JSON.stringify(fail.checks));
  assert.equal(row.status, "FAIL");
  assert.equal(row.measured, 1);
  assert.equal(row.expected, 0);
  assert.equal(row.limitSource, "default");
  assert.match(String(row.note), /never-acceptable class/);

  const declared = cfg({ expect: { fx: { fresh: { syncSpawn: 1 } } } });
  const pass = evaluateFreeze(resultOf({ syncSpawn: 1 }), declared);
  assert.equal(pass.verdict, "PASS");
  const declaredRow = pass.checks.find((c) => c.id === "fx.fresh.syncSpawn");
  assert.equal(declaredRow?.limitSource, "expect");
  assert.equal(declaredRow?.status, "PASS");
});

test("gate: a sync read of a non-regular file is never acceptable unless declared", () => {
  const fail = evaluateFreeze(resultOf({ syncNonRegularRead: 1 }), cfg({}));
  assert.equal(fail.verdict, "FAIL");
  const row = fail.checks.find((c) => c.id === "fx.fresh.syncNonRegularRead");
  assert.ok(row, JSON.stringify(fail.checks));
  assert.equal(row.measured, 1);
  assert.equal(row.expected, 0);
  assert.equal(row.limitSource, "default");
  assert.match(String(row.note), /never-acceptable class/);

  // A hand-declared maximum is a deliberate decision, reported as one: the
  // hard-zero default stays for every extension that did not decide.
  const declared = evaluateFreeze(
    resultOf({ syncNonRegularRead: 1 }),
    cfg({ expect: { fx: { fresh: { syncNonRegularRead: 1 } } } }),
  );
  assert.equal(declared.verdict, "PASS");
  assert.equal(
    declared.checks.find((c) => c.id === "fx.fresh.syncNonRegularRead")
      ?.limitSource,
    "expect",
  );
  assert.throws(
    () => cfg({ defaults: { syncNonRegularRead: 1 } }),
    /never-acceptable class and its default stays 0/,
  );
});

test("--record refuses a non-regular read and leaves it for a human", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-record-read-"));
  try {
    const file = path.join(dir, "budget.json");
    const raw = { freeze: { scenarios: ["fresh"] } };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    const config = cfg(raw.freeze);
    const rec = recordFreeze(
      file,
      raw,
      resultOf({ asyncSpawn: 1, syncNonRegularRead: 1 }),
      config,
    );
    assert.deepEqual(rec.recorded, [
      "fx.fresh.asyncSpawn=1",
      "fx.fresh.bigSyncFs=0",
    ]);
    const skip = rec.skipped.find(
      (s) => s.id === "fx.fresh.syncNonRegularRead",
    );
    assert.ok(skip, JSON.stringify(rec.skipped));
    assert.equal(skip.measured, 1);
    assert.equal(skip.fatal, true, "a human must move the read or waive it");
    assert.match(skip.why, /never-acceptable class/);
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(
      written.freeze.expect.fx.fresh.syncNonRegularRead,
      undefined,
      "the never-acceptable count is never written",
    );
    assert.equal(
      evaluateFreeze(resultOf({ syncNonRegularRead: 1 }), cfg(written.freeze))
        .verdict,
      "FAIL",
      "what --record refused still fails the gate",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gate: beating a declared maximum PASSes with the ratchet note, exceeding it FAILs", () => {
  const loose = cfg({ expect: { fx: { fresh: { asyncSpawn: 3 } } } });
  const pass = evaluateFreeze(resultOf({ asyncSpawn: 1 }), loose);
  const row = pass.checks.find((c) => c.id === "fx.fresh.asyncSpawn");
  assert.equal(row?.status, "PASS");
  assert.equal(row?.note, "can be tightened to 1");
  assert.equal(pass.verdict, "PASS");

  const tight = cfg({ expect: { fx: { fresh: { asyncSpawn: 1 } } } });
  const over = evaluateFreeze(resultOf({ asyncSpawn: 2 }), tight);
  assert.equal(over.verdict, "FAIL");
  const overRow = over.checks.find((c) => c.id === "fx.fresh.asyncSpawn");
  assert.match(String(overRow?.note), /measured 2, expected at most 1/);
});

test("gate: an undeclared non-default counter FAILs until it is declared", () => {
  const g = cfg({});
  const r = evaluateFreeze(resultOf({ bigSyncFs: 2 }), g);
  const row = r.checks.find((c) => c.id === "fx.fresh.bigSyncFs");
  assert.equal(row?.status, "FAIL");
  assert.equal(row?.expected, undefined);
  assert.equal(row?.limitSource, "none");
  assert.match(String(row?.note), /declare the expected count/);
});

test("gate: forms of clean, and a waiver that carries its reason", () => {
  const clean = evaluateFreeze(resultOf({}), cfg({}));
  assert.equal(clean.verdict, "PASS");
  // The three never-acceptable classes are always rows, even at 0: a reviewer
  // must see that they were looked at. Nothing else appears.
  assert.deepEqual(
    clean.checks.map((c) => [c.id, c.measured, c.status]),
    [
      ["fx.fresh.syncSpawn", 0, "PASS"],
      ["fx.fresh.syncNonRegularRead", 0, "PASS"],
      ["any.fresh.qualifiedBlocks", 0, "PASS"],
    ],
    "nothing declared and nothing measured, apart from the default rows",
  );

  const waived = evaluateFreeze(
    resultOf({ syncSpawn: 1 }),
    cfg({
      waivers: {
        "fx.fresh.syncSpawn": "distill still builds the worktree in the parent",
      },
    }),
  );
  assert.equal(waived.verdict, "PASS");
  const row = waived.checks.find((c) => c.id === "fx.fresh.syncSpawn");
  assert.equal(row?.status, "WAIVED");
  assert.equal(row?.reason, "distill still builds the worktree in the parent");
  assert.match(String(row?.note), /^would FAIL:/);
  assert.deepEqual(waived.unusedWaivers, []);
});

test("gate: a waiver that does not fire is reported, not silently kept", () => {
  const r = evaluateFreeze(
    resultOf({}),
    cfg({ waivers: { "fx.fresh.syncSpawn": "stale" } }),
  );
  assert.deepEqual(r.unusedWaivers, ["fx.fresh.syncSpawn"]);
  const row = r.checks.find((c) => c.id === "fx.fresh.syncSpawn");
  assert.equal(row?.unusedWaiver, true);
  assert.match(String(row?.note), /waiver is unused/);
  assert.equal(r.verdict, "PASS", "a stale waiver cannot fail a build");
});

test("gate: pi-core, node and unknown are never charged to an extension", () => {
  const r = resultOf({ syncSpawn: 1 });
  // pi's own sync spawn is charged to pi-core, which has no check at all
  r.scenarios.fresh.candidate.ownersByPhase.startup["pi-core"] = {
    syncSpawn: 5,
    asyncSpawn: 0,
    bigSyncFs: 0,
  };
  const ev = evaluateFreeze(r, cfg({}));
  assert.equal(
    ev.checks.some((c) => c.owner === "pi-core" || c.owner === "unknown"),
    false,
    JSON.stringify(ev.checks),
  );
  // the extension's own count still decides
  assert.equal(ev.verdict, "FAIL");
  assert.equal(
    ev.checks.filter((c) => c.status === "FAIL").length,
    1,
    "exactly the extension's counter fails",
  );
});

test("gate: blocks are one scenario-level counter, and the band follows thresholds.blockMs", () => {
  const g = cfg({});
  // One run cannot confirm a block no sync call spans: the count is seen, the
  // build is not decided on it (exit 3), and the note says why.
  const single = evaluateFreeze(resultOf({}, { blocks: true }), g);
  const singleRow = single.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.ok(singleRow, JSON.stringify(single.checks));
  assert.equal(singleRow.measured, 0, "nothing is confirmed by one run");
  assert.equal(singleRow.status, "INCONCLUSIVE");
  assert.equal(single.verdict, "INCONCLUSIVE");
  assert.match(String(singleRow.note), /need 2 valid runs/);

  // Two valid runs that both see it: the block FAILs the build.
  const twice = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 1 }, { blocks: 1 }] }),
    g,
  );
  const row = twice.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.equal(row?.measured, 1);
  // The default is still 0 (a block is never acceptable), but pi's own startup
  // blocks past the gate on a 4-vCPU runner, so a clean extension measures 1
  // there and --record may declare it: the row then becomes a ratchet.
  assert.equal(row?.expected, 0);
  assert.equal(row?.limitSource, "default");
  assert.equal(row?.status, "FAIL");
  assert.equal(twice.verdict, "FAIL");
  const declared = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 1 }, { blocks: 1 }] }),
    cfg({ expect: { [ANY_OWNER]: { fresh: { qualifiedBlocks: 1 } } } }),
  );
  assert.equal(
    declared.checks.find((c) => c.counter === "qualifiedBlocks")?.status,
    "PASS",
    "the recorded count is the ratchet",
  );
  const over = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 2 }, { blocks: 2 }] }),
    cfg({ expect: { [ANY_OWNER]: { fresh: { qualifiedBlocks: 1 } } } }),
  );
  assert.equal(
    over.checks.find((c) => c.counter === "qualifiedBlocks")?.status,
    "FAIL",
    "one more block than the ratchet fails",
  );

  // The same 120 ms block is not over a 200 ms gate, so the run is clean.
  const loose = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 1 }, { blocks: 1 }], blockMs: 200 }),
    cfg({ thresholds: { blockMs: 200 } }),
  );
  assert.equal(loose.verdict, "PASS");
  const looseRow = loose.checks.find((c) => c.counter === "qualifiedBlocks");
  assert.equal(
    looseRow?.measured,
    0,
    "a 120 ms block under a 200 ms gate is not counted",
  );
  assert.equal(looseRow?.status, "PASS");
});

test("gate: a loaded host makes the block row INCONCLUSIVE, never FAIL and never PASS", () => {
  const g = cfg({});
  // A 120 ms block in every run, but the host was loaded: the count exists and
  // cannot decide, so the verdict is INCONCLUSIVE (exit 3) and the note names
  // the signal that stood in the way.
  const r = evaluateFreeze(
    resultOf(
      {},
      {
        runs: [
          { blocks: 1, pressure: LOADED },
          { blocks: 1, pressure: LOADED },
        ],
      },
    ),
    g,
  );
  assert.equal(r.verdict, "INCONCLUSIVE");
  assert.equal(r.ok, false);
  const row = r.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.equal(row?.status, "INCONCLUSIVE");
  assert.match(String(row?.note), /no run was valid/);
  assert.match(String(row?.note), /the worst valid run/);
  assert.equal(
    r.checks.some((c) => c.status === "FAIL"),
    false,
    "a loaded host never fails a build",
  );

  // Same loaded host, no block at all: nothing to decide, so it PASSes. A
  // quiet box and a busy one agree when the count is zero.
  const clean = evaluateFreeze(
    resultOf({}, { runs: [{ pressure: LOADED }, { pressure: LOADED }] }),
    g,
  );
  assert.equal(clean.verdict, "PASS");
  assert.equal(
    clean.checks.find((c) => c.counter === "qualifiedBlocks")?.status,
    "PASS",
  );
});

test("gate: an unspanned block needs repeat valid runs, a spanned one does not", () => {
  const g = cfg({});
  // Seen once in two valid runs: a hiccup, not a regression.
  const once = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 1 }, { blocks: 0 }] }),
    g,
  );
  const onceRow = once.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.equal(onceRow?.measured, 0, "one sighting is not confirmed");
  assert.equal(onceRow?.status, "PASS");

  // A block a counted sync call spans is deterministic evidence: the worst
  // valid run decides it, and the sync counter gates beside it.
  const spanned = evaluateFreeze(
    resultOf({}, { runs: [{ spanning: 1 }, { spanning: 0 }] }),
    cfg({ expect: { fx: { fresh: { syncSpawn: 1 } } } }),
  );
  const spannedRow = spanned.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.equal(spannedRow?.measured, 1);
  assert.equal(spannedRow?.status, "FAIL");

  // repeat 1: a single valid run confirms again.
  const single = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 1 }], repeat: 1 }),
    cfg({ repeat: 1 }),
  );
  assert.equal(
    single.checks.find((c) => c.counter === "qualifiedBlocks")?.status,
    "FAIL",
  );
});

test("gate: a large sync fs call over the gate fails the block row on a loaded host too", () => {
  // A 2 MiB sync read that takes 200 ms blocks the main thread for 200 ms, but
  // the size-based bigSyncFs counter says nothing about the duration: an
  // extension may declare the read and still freeze the TUI doing it. The
  // gate counts the call itself, so a loaded host cannot suppress it.
  const r = resultOf(
    { bigSyncFs: 1 },
    { runs: [{ bigFsMs: 200 }], pressure: LOADED },
  );
  const ev = evaluateFreeze(
    r,
    cfg({ expect: { fx: { fresh: { bigSyncFs: 1 } } } }),
  );
  const row = ev.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.equal(row?.measured, 1, JSON.stringify(ev.checks));
  assert.equal(row?.status, "FAIL");
  assert.equal(ev.verdict, "FAIL");
  assert.equal(
    ev.checks.find((c) => c.id === "fx.fresh.bigSyncFs")?.status,
    "PASS",
    "the declared read passes its own counter; the block row is the second claim",
  );
  // Under the gate the same call is only the count it already is.
  const under = evaluateFreeze(
    resultOf({ bigSyncFs: 1 }, { runs: [{ bigFsMs: 40 }], pressure: LOADED }),
    cfg({ expect: { fx: { fresh: { bigSyncFs: 1 } } } }),
  );
  const underRow = under.checks.find((c) => c.counter === "qualifiedBlocks");
  assert.equal(underRow?.measured, 0, "under the gate: not a block");
  assert.equal(underRow?.status, "PASS", "nothing seen is nothing to confirm");
});

test('gate: an extension id that collides with "any" is refused, never credited to the block row', () => {
  // freeze-roots refuses the run outright (UsageError); if such a root ever
  // reaches the evaluator anyway, the row ids must stay unambiguous and the
  // extension must still get its own per-owner checks.
  const r = resultOf(
    { syncSpawn: 1 },
    { owners: [{ id: "any", root: "/tmp/any" }] },
  );
  const ev = evaluateFreeze(r, cfg({}));
  const ids = ev.checks.map((c) => c.id);
  assert.equal(
    new Set(ids).size,
    ids.length,
    `row ids must be unique: ${JSON.stringify(ids)}`,
  );
  assert.equal(
    ids.filter((id) => id === `${ANY_OWNER}.fresh.qualifiedBlocks`).length,
    1,
    "one block row",
  );
  assert.deepEqual(
    ev.checks
      .filter((c) => c.owner === ANY_OWNER)
      .map((c) => c.counter)
      .sort(),
    ["qualifiedBlocks"],
    "the reserved owner keeps only the scenario-level counter",
  );
  // A real extension whose package.json says "any": freeze-roots must refuse
  // it rather than let its counts vanish into the scenario-level owner.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-reserved-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), `{"name":"any"}\n`);
    fs.writeFileSync(path.join(dir, "index.ts"), "export default () => {}\n");
    assert.throws(
      () => extensionRoots([path.join(dir, "index.ts")]),
      /reserves for its own owners/,
      "a reserved package name is a validation error, not a silent PASS",
    );
    fs.writeFileSync(path.join(dir, "package.json"), `{"name":"fx-ok"}\n`);
    // Each root is also registered by realpath, so one file can produce two
    // entries with the same id (a no-op root, not a second owner).
    assert.deepEqual(
      [
        ...new Set(
          extensionRoots([path.join(dir, "index.ts")]).map((x) => x.id),
        ),
      ],
      ["fx-ok"],
      "a normal id passes",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gate: a waiver of the block row must be keyed under any, and any cannot waive a per-owner counter", () => {
  assert.throws(
    () =>
      resolveFreezeConfig(
        { waivers: { "fx.fresh.qualifiedBlocks": "too noisy here" } },
        { scenarios: ["fresh"] },
      ),
    /key it as any\.fresh\.qualifiedBlocks/,
  );
  assert.throws(
    () =>
      resolveFreezeConfig(
        { waivers: { "any.fresh.syncSpawn": "not the extension's call" } },
        { scenarios: ["fresh"] },
      ),
    /cannot be keyed under "any"/,
  );
  const ok = resolveFreezeConfig(
    { waivers: { "any.fresh.qualifiedBlocks": "the runner is shared" } },
    { scenarios: ["fresh"] },
  );
  assert.equal(ok.waivers["any.fresh.qualifiedBlocks"], "the runner is shared");
});

test("--record refuses a fractional count instead of writing a config it cannot load", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-record-frac-"));
  try {
    const file = path.join(dir, "budget.json");
    const raw = {
      extensions: ["ext/index.ts"],
      freeze: { scenarios: ["fresh"] },
    };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    const r = resultOf({ asyncSpawn: 1 });
    // The summary is the worst run, so a fractional count can only come from a
    // caller that built one by hand — which is exactly what this guards.
    r.scenarios.fresh.candidate.ownersByPhase.startup.fx.asyncSpawn = 0.5;
    r.deltas.fresh.startup[0].delta.asyncSpawn = 0.5;
    assert.throws(
      () => recordFreeze(file, raw, r, cfg(raw.freeze)),
      /not an integer/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("report: the Validity prose reports the row's own verdict, never a second opinion", () => {
  /** @param {any} r @param {any} g */
  const md = (r, g) =>
    renderFreezeMarkdown({
      result: r,
      gate: g,
      evaluation: evaluateFreeze(r, g),
    });
  // Clean extension on a loaded host: nothing was seen, so the row PASSes even
  // though the host could not have decided a block. The prose must say that and
  // must not claim an INCONCLUSIVE row the Gate table does not show.
  const clean = md(resultOf({}, { pressure: LOADED }), cfg({}));
  assert.match(clean, /The block row is PASS \(nothing to confirm\)/);
  assert.doesNotMatch(clean, /The block row is INCONCLUSIVE/);
  // A block seen but unconfirmable: INCONCLUSIVE, exit 3, prose agrees.
  const noisy = md(
    resultOf({}, { runs: [{ blocks: 1 }], pressure: LOADED }),
    cfg({}),
  );
  assert.match(noisy, /The block row is INCONCLUSIVE \(exit 3\)/);
  assert.match(noisy, /## Freeze check: INCONCLUSIVE/);
  // Both sides counted a block, so the delta is 0: a PASS that says why.
  const cancelled = md(
    resultOf({}, { runs: [{ blocks: 1 }, { blocks: 1 }], vanillaBlocks: 1 }),
    cfg({}),
  );
  assert.match(
    cancelled,
    /the candidate counted 1 unspanned block\(s\) and vanilla 1/,
  );
});

test("validity: the rule table — each signal alone can invalidate a run, an unavailable one cannot", () => {
  /** @type {[string, Record<string, unknown>, boolean, string[]][]} */
  const cases = [
    ["quiet host", {}, true, []],
    [
      "descheduled calibration",
      { runs: [{ calibrationRatio: 6 }, { calibrationRatio: 6 }] },
      false,
      ["calibration"],
    ],
    [
      // The CI shape: pi's own startup blocks on a 4-vCPU runner, the same
      // count every run. That is a property of pi on that host, not a loaded
      // machine, so it must not invalidate the run (measured: 1 in all 24 CI
      // runs). The signal reads the spread, not the count.
      "vanilla counted the same block in every run",
      { runs: [{}, {}], vanillaBlocks: 1 },
      true,
      [],
    ],
    [
      "vanilla's own block count moved between runs",
      { runs: [{}, {}], vanillaBlocks: [0, 1] },
      false,
      ["vanillaBlocks"],
    ],
    [
      // One run cannot measure a spread, and the signal must not fall back to
      // the absolute maximum the CI data refuted: it is unavailable, and the
      // remaining signals judge the run by themselves.
      "a single run leaves the vanilla spread unavailable, not zero",
      { runs: [{ blocks: 1 }], vanillaBlocks: [1] },
      true,
      [],
    ],
    [
      "cpu pressure",
      {
        runs: [
          { pressure: { ...QUIET, cpuSome10: 40 } },
          { pressure: { ...QUIET, cpuSome10: 40 } },
        ],
      },
      false,
      ["cpuPressure"],
    ],
    [
      "load per core",
      {
        runs: [
          { pressure: { ...QUIET, loadPerCore: 3 } },
          { pressure: { ...QUIET, loadPerCore: 3 } },
        ],
      },
      false,
      ["load"],
    ],
    [
      "steal",
      {
        runs: [
          { pressure: { ...QUIET, stealShare: 0.2 } },
          { pressure: { ...QUIET, stealShare: 0.2 } },
        ],
      },
      false,
      ["steal"],
    ],
    [
      "no pressure seam",
      { runs: [{ pressure: null }, { pressure: null }] },
      true,
      [],
    ],
  ];
  for (const [name, o, valid, failed] of cases) {
    const r = resultOf({}, /** @type {any} */ (o));
    const v = r.validity.fresh;
    assert.equal(v.runs[0].valid, valid, name);
    assert.deepEqual(v.runs[0].failed, failed, name);
  }
});

test("validity: a scenario decides only when enough runs are valid", () => {
  const r = resultOf(
    {},
    {
      runs: [{ blocks: 1, pressure: LOADED }, { blocks: 1 }, { blocks: 1 }],
      repeat: 2,
    },
  );
  assert.equal(r.validity.fresh.validRuns, 2);
  assert.equal(r.validity.fresh.decides, true, "two valid runs are enough");
  const thin = evaluateFreeze(
    resultOf({}, { runs: [{ blocks: 1, pressure: LOADED }, { blocks: 1 }] }),
    cfg({ repeat: 2 }),
  );
  assert.equal(thin.verdict, "INCONCLUSIVE", "one valid run cannot confirm");
  assert.match(
    String(thin.checks.find((c) => c.counter === "qualifiedBlocks")?.note),
    /1 of 2 run\(s\) valid, need 2/,
  );
});

test("gate: an unclosed startup phase is INCONCLUSIVE, never a silent pass or a fail", () => {
  const r = evaluateFreeze(
    resultOf({ syncSpawn: 1 }, { unclosed: true }),
    cfg({}),
  );
  assert.equal(r.verdict, "INCONCLUSIVE");
  assert.equal(r.ok, false);
  const row = r.checks.find((c) => c.id === "fx.fresh.syncSpawn");
  assert.equal(row?.status, "INCONCLUSIVE");
  assert.match(String(row?.note), /never closed/);
  assert.equal(
    r.checks.some((c) => c.status === "FAIL"),
    false,
    "no verdict is invented from an upper bound",
  );
});

test("--record reports a block count the host could not confirm instead of writing one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-record-block-"));
  try {
    const file = path.join(dir, "budget.json");
    const raw = {
      extensions: ["ext/index.ts"],
      freeze: { scenarios: ["fresh"] },
    };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    const config = cfg(raw.freeze);
    // Two valid runs would confirm the block; a loaded host's runs cannot, so
    // the number the run has is 0 and the number it saw is 1. Writing either
    // would declare a maximum this run did not measure.
    const rec = recordFreeze(
      file,
      raw,
      resultOf(
        { asyncSpawn: 1 },
        { runs: [{ blocks: 1, pressure: LOADED }], pressure: LOADED },
      ),
      config,
    );
    assert.deepEqual(rec.recorded, [
      "fx.fresh.asyncSpawn=1",
      "fx.fresh.bigSyncFs=0",
    ]);
    const block = rec.skipped.find((s) => s.id === "any.fresh.qualifiedBlocks");
    assert.ok(block, JSON.stringify(rec.skipped));
    assert.match(block.why, /could not confirm/);
    // Not fatal: nothing a human must fix, only a host that could not measure.
    assert.equal(block.fatal, false);
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(written.freeze.expect, {
      fx: { fresh: { asyncSpawn: 1, bigSyncFs: 0 } },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--record writes the measured counts, skips never-acceptable classes, and refuses an unclosed run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-record-"));
  try {
    const file = path.join(dir, "budget.json");
    const raw = {
      extensions: ["ext/index.ts"],
      freeze: { scenarios: ["fresh"] },
    };
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    const config = cfg(raw.freeze);
    const rec = recordFreeze(
      file,
      raw,
      resultOf({ asyncSpawn: 1, syncSpawn: 1 }),
      config,
    );
    // 0 is recorded too: leaving a stale maximum behind would keep the gate
    // allowing a count the extension no longer has.
    assert.deepEqual(rec.recorded, [
      "fx.fresh.asyncSpawn=1",
      "fx.fresh.bigSyncFs=0",
    ]);
    assert.equal(rec.skipped.length, 1);
    assert.match(rec.skipped[0].why, /never-acceptable class/);
    const written = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(written.freeze.expect, {
      fx: { fresh: { asyncSpawn: 1, bigSyncFs: 0 } },
    });
    assert.deepEqual(
      written.extensions,
      ["ext/index.ts"],
      "other keys survive",
    );

    // A second run with the recorded config reconciles what it could record;
    // the never-acceptable count it refused still FAILs, which is why the
    // command exits nonzero when it skips one.
    const after = evaluateFreeze(
      resultOf({ asyncSpawn: 1, syncSpawn: 1 }),
      cfg(written.freeze),
    );
    assert.equal(
      after.checks.find((c) => c.counter === "asyncSpawn")?.status,
      "PASS",
    );
    assert.equal(
      after.checks.find((c) => c.counter === "syncSpawn")?.status,
      "FAIL",
    );

    assert.throws(
      () =>
        recordFreeze(
          file,
          { freeze: { scenarios: ["fresh"] } },
          resultOf({ asyncSpawn: 1 }, { unclosed: true }),
          config,
        ),
      /refused: the probe never closed the candidate startup phase/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing modelRuntime seam is INCONCLUSIVE, never a silent 0", () => {
  const ev = evaluateFreeze(
    resultOf({ providerRegistrations: 0 }, { seams: ["modelRuntime"] }),
    cfg({}),
  );
  assert.equal(ev.verdict, "INCONCLUSIVE");
  const seam = ev.checks.find((c) => c.counter === "@seam");
  assert.ok(seam, JSON.stringify(ev.checks));
  assert.equal(seam.status, "INCONCLUSIVE");
  assert.match(String(seam.note), /ctx\.modelRegistry\.runtime/);
  assert.equal(ev.ok, false);
});

test("a step-3/4 counter gates: undeclared non-zero FAILs, declared PASSes", () => {
  const counters = [
    "identicalRewrites",
    "longLivedTimers",
    "providerRegistrations",
    "snapshotRebuilds",
    "moduleReEvals",
  ];
  for (const counter of counters) {
    const undeclared = evaluateFreeze(resultOf({ [counter]: 1 }), cfg({}));
    const row = undeclared.checks.find(
      (c) => c.owner === "fx" && c.counter === counter,
    );
    assert.ok(
      row,
      `${counter} produced no check: ${JSON.stringify(undeclared.checks)}`,
    );
    assert.equal(row.status, "FAIL", counter);
    assert.match(String(row.note), /declare the expected count/);
    const declared = evaluateFreeze(
      resultOf({ [counter]: 1 }),
      cfg({
        defaults: {},
        expect: { fx: { fresh: { [counter]: 1 } } },
      }),
    );
    const ok = declared.checks.find(
      (c) => c.owner === "fx" && c.counter === counter,
    );
    assert.equal(
      ok?.status,
      "PASS",
      `${counter}: ${JSON.stringify(declared.checks)}`,
    );
    assert.equal(declared.verdict, "PASS");
  }
});
