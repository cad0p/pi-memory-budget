// The freeze gate: config validation, evaluation, waivers and --record.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { UsageError } from "../src/args.mjs";
import { freezeDelta, summarizeFreeze } from "../src/freeze.mjs";
import {
  ANY_OWNER,
  evaluateFreeze,
  FREEZE_DEFAULT_LIMITS,
  FREEZE_DEFAULT_THRESHOLDS,
  FREEZE_GATE_COUNTERS,
  recordFreeze,
  resolveFreezeConfig,
} from "../src/freeze-budget.mjs";

/** @param {Partial<{ syncSpawn: number, asyncSpawn: number, bigSyncFs: number }>} c */
function candidateEvents(c) {
  /** @type {import("../src/freeze-runner.mjs").FreezeEvent[]} */
  const ev = [
    { t: 0, phase: "startup", kind: "ready", pid: 1 },
    { t: 1, phase: "startup", kind: "phase", to: "startup" },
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
    });
  ev.push({ t: 5, phase: "idle", kind: "phase", to: "idle", startupMs: 5 });
  return ev;
}

/**
 * A FreezeResult-shaped object: a candidate with the given startup counts, a
 * vanilla with none, and deltas computed the way the orchestrator does it.
 * @param {Partial<{ syncSpawn: number, asyncSpawn: number, bigSyncFs: number }>} c
 * @param {{ owners?: { id: string, root: string }[], unclosed?: boolean, blocks?: boolean, blockMs?: number }} [o]
 */
function resultOf(c, o = {}) {
  const candEvents = candidateEvents(c);
  const blockMs = o.blockMs ?? FREEZE_DEFAULT_THRESHOLDS.blockMs;
  if (o.blocks) {
    candEvents.splice(candEvents.length - 1, 0, {
      t: 4.5,
      phase: "startup",
      kind: "block",
      ms: 120,
      cpuMs: 118,
      qualified: true,
      owner: "any",
      ownerFrom: "none",
    });
  }
  /** @type {import("../src/freeze-runner.mjs").FreezeEvent[]} */
  const vanEvents = [
    { t: 0, phase: "startup", kind: "ready", pid: 2 },
    { t: 5, phase: "idle", kind: "phase", to: "idle", startupMs: 5 },
  ];
  const cand = summarizeFreeze(candEvents, { blockMs });
  const van = summarizeFreeze(vanEvents, { blockMs });
  if (o.unclosed) {
    // a probe that never saw the reply: everything stays in startup and the
    // report says so (phaseSource none), so nothing in that scenario gates
    cand.phaseSource = "none";
  }
  return {
    scenarios: {
      fresh: {
        candidate: cand,
        vanilla: van,
        runs: { candidate: [cand], vanilla: [van] },
      },
    },
    deltas: {
      fresh: {
        startup: freezeDelta(cand, van, "startup"),
        idle: freezeDelta(cand, van, "idle"),
      },
    },
    meta: { owners: o.owners ?? [{ id: "fx", root: "/ext" }] },
  };
}

const cfg = (/** @type {Record<string, unknown>} */ raw) =>
  resolveFreezeConfig(raw, { scenarios: ["fresh"] });

test("freeze config: defaults, thresholds and the sections it accepts", () => {
  const c = cfg({});
  assert.deepEqual(c.defaults, { ...FREEZE_DEFAULT_LIMITS });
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
  // The two never-acceptable classes are always rows, even at 0: a reviewer
  // must see that they were looked at. Nothing else appears.
  assert.deepEqual(
    clean.checks.map((c) => [c.id, c.measured, c.status]),
    [
      ["fx.fresh.syncSpawn", 0, "PASS"],
      ["any.fresh.qualifiedBlocks", 0, "ADVISORY"],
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
  const r = evaluateFreeze(resultOf({}, { blocks: true }), g);
  const row = r.checks.find(
    (c) => c.id === `${ANY_OWNER}.fresh.qualifiedBlocks`,
  );
  assert.ok(row, JSON.stringify(r.checks));
  assert.equal(row.measured, 1);
  assert.equal(row.expected, 0);
  assert.equal(row.limitSource, "default");
  // Measured and shown, but the build is not decided on one run: the count
  // moves with scheduler noise until confirm-by-repeat (step 3).
  assert.equal(row.status, "ADVISORY");
  assert.match(String(row.note), /advisory in this step/);
  assert.equal(r.verdict, "PASS", "an advisory counter cannot fail a build");

  // The same 120 ms block is not over a 200 ms gate, so it is advisory there.
  const loose = evaluateFreeze(
    resultOf({}, { blocks: true, blockMs: 200 }),
    cfg({ thresholds: { blockMs: 200 } }),
  );
  assert.equal(loose.verdict, "PASS");
  const looseRow = loose.checks.find((c) => c.counter === "qualifiedBlocks");
  assert.equal(
    looseRow?.measured,
    0,
    "a 120 ms block under a 200 ms gate is not counted",
  );
  assert.equal(looseRow?.status, "ADVISORY");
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
