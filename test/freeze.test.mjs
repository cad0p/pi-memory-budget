// Unit tests for the freeze probe and its aggregation. No pi is started here
// except through the fake pi of the runner test; the real-pi proof lives in
// freeze-e2e.test.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFreezeArgs, UsageError } from "../src/args.mjs";
import {
  aggregateRuns,
  BLOCK_GATE_MS,
  freezeDelta,
  summarizeFreeze,
} from "../src/freeze.mjs";
import {
  extensionRoot,
  extensionRoots,
  piRoots,
} from "../src/freeze-roots.mjs";
import { FREEZE_HARNESS, measureFreeze } from "../src/freeze-runner.mjs";
import {
  FREEZE_SCENARIOS,
  isFreezeScenario,
} from "../src/freeze-scenarios.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const probe = fileURLToPath(
  new URL("../src/freeze-probe.mjs", import.meta.url),
);
const fakePi = fileURLToPath(
  new URL("./fixtures/fake-pi.mjs", import.meta.url),
);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-freeze-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/** @param {string} name */
const tempDir = (name) => fs.mkdtempSync(path.join(dir, `${name}-`));

/**
 * Runs a script under the probe in a fresh package directory, so attribution
 * has a root to charge.
 * @param {string} body script source
 * @param {{ armed?: boolean, bigFsKb?: number, sampleMs?: number }} [o]
 * @returns {Promise<{ events: any[], stderr: string, outFile: string, pkg: string }>}
 */
async function runProbe(body, o = {}) {
  const pkg = tempDir("fx");
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "fx-probe", private: true }),
  );
  const script = path.join(pkg, "probe-case.mjs");
  fs.writeFileSync(script, body);
  const outFile = path.join(pkg, "events.jsonl");
  // The same root derivation production uses: on macOS the temp directory is a
  // symlink (/var -> /private/var) and stack frames carry the real path.
  const roots = extensionRoots([script]);
  /** @type {Record<string, string | undefined>} */
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import=${probe}`,
    PMB_FREEZE_OUT: outFile,
    PMB_FREEZE_ROOTS: JSON.stringify(roots),
    PMB_FREEZE_PI_ROOTS: "[]",
    PMB_FREEZE_BIG_FS_KB: String(o.bigFsKb ?? 256),
    PMB_FREEZE_SAMPLE_MS: String(o.sampleMs ?? 10),
    // C4 compares writes inside the fixture package only; the probe's own
    // events file is written with writeSync, which C4 does not wrap.
    // Both the temp path and its realpath: on macOS /var is a symlink to
    // /private/var and the file a script writes may carry either form.
    PMB_FREEZE_C4_ROOTS: JSON.stringify([pkg, fs.realpathSync(pkg)]),
  };
  if (o.armed !== false) env.PMB_FREEZE_TOKEN = "unit-test";
  await new Promise((resolve) => {
    const p = spawn(process.execPath, [script], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    p.stderr.on("data", () => {});
    p.on("exit", () => resolve(undefined));
  });
  const events = fs.existsSync(outFile)
    ? fs
        .readFileSync(outFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  return { events, stderr: "", outFile, pkg };
}

test("extensionRoot charges an event to the nearest package.json, node_modules included", () => {
  const pkg = tempDir("ext");
  fs.mkdirSync(path.join(pkg, "dist", "nested"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@me/fx-ext" }),
  );
  fs.writeFileSync(path.join(pkg, "dist", "nested", "index.ts"), "");
  const file = path.join(pkg, "dist", "nested", "index.ts");
  assert.deepEqual(extensionRoot(file), { id: "@me/fx-ext", root: pkg });
  // a dependency's cost belongs to its user: the root covers node_modules
  assert.equal(
    extensionRoot(path.join(pkg, "node_modules", "dep", "index.js")).root,
    pkg,
  );
  const roots = extensionRoots([file]);
  assert.ok(roots.some((r) => r.id === "@me/fx-ext" && r.root === pkg));
  // Through a symlinked path the stack carries the real one (macOS: /var is a
  // symlink to /private/var), so the root list must carry the realpath too.
  const link = path.join(dir, "link-to-ext");
  fs.symlinkSync(pkg, link, "dir");
  const linked = extensionRoots([path.join(link, "dist", "index.ts")]);
  assert.ok(
    linked.some(
      (r) => r.id === "@me/fx-ext" && r.root === fs.realpathSync(pkg),
    ),
    `symlinked root missing: ${JSON.stringify(linked)}`,
  );
  // no package.json anywhere: the file's own directory, named after it
  const bare = tempDir("bare");
  fs.writeFileSync(path.join(bare, "loose.js"), "");
  const loose = extensionRoot(path.join(bare, "loose.js"));
  assert.equal(loose.root, bare);
});

test("piRoots finds the installed pi package, by realpath too", () => {
  const found = piRoots(
    { command: path.join(root, "node_modules", ".bin", "pi"), args: [] },
    root,
  );
  assert.ok(found.length >= 1, `piRoots: ${JSON.stringify(found)}`);
  for (const d of found) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(d, "package.json"), "utf8"),
    );
    assert.equal(pkg.name, "@earendil-works/pi-coding-agent");
  }
});

test("summarizeFreeze counts per owner and phase, and bands the blocks", () => {
  const summary = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready", pid: 42 },
    {
      t: 1,
      phase: "startup",
      kind: "syncSpawn",
      owner: "fx",
      api: "execSync",
      callSite: "a:1:1",
      ms: 5,
    },
    {
      t: 2,
      phase: "startup",
      kind: "syncSpawn",
      owner: "fx",
      api: "execSync",
      callSite: "a:1:1",
      ms: 7,
    },
    {
      t: 3,
      phase: "startup",
      kind: "bigSyncFs",
      owner: "fx",
      api: "writeFileSync",
      callSite: "b:2:2",
      kb: 2048,
      ms: 3,
    },
    {
      t: 4,
      phase: "startup",
      kind: "bigSyncFs",
      owner: "pi-core",
      callSite: "c:3:3",
      kb: 749,
    },
    {
      t: 5,
      phase: "idle",
      kind: "asyncSpawn",
      owner: "fx",
      api: "spawn",
      command: "true",
      ms: 1,
    },
    {
      t: 6,
      phase: "startup",
      kind: "block",
      ms: 120,
      cpuMs: 110,
      owner: "fx",
      ownerFrom: "spanning-sync",
      callSite: "d:4:4",
      spanning: true,
      qualified: true,
    },
    {
      t: 7,
      phase: "startup",
      kind: "block",
      ms: 40,
      cpuMs: 2,
      owner: "any",
      ownerFrom: "none",
      callSite: null,
      spanning: false,
      qualified: false,
    },
    {
      t: 8,
      phase: "idle",
      kind: "phase",
      to: "idle",
      why: "first-rpc-response",
      startupMs: 8,
    },
    {
      t: 9,
      phase: "idle",
      kind: "summary",
      samples: 200,
      blocks: 2,
      blocksDropped: 0,
    },
  ]);
  assert.equal(summary.probeReady, true);
  assert.equal(summary.pid, 42);
  assert.equal(summary.startupMs, 8);
  assert.equal(summary.samples, 200);
  assert.deepEqual(summary.owners.fx, {
    syncSpawn: 2,
    asyncSpawn: 1,
    bigSyncFs: 1,
  });
  assert.deepEqual(summary.owners["pi-core"], {
    syncSpawn: 0,
    asyncSpawn: 0,
    bigSyncFs: 1,
  });
  assert.deepEqual(summary.startup, {
    syncSpawn: 2,
    asyncSpawn: 0,
    bigSyncFs: 2,
  });
  assert.deepEqual(summary.idle, { syncSpawn: 0, asyncSpawn: 1, bigSyncFs: 0 });
  assert.deepEqual(summary.ownersByPhase.startup.fx, {
    syncSpawn: 2,
    asyncSpawn: 0,
    bigSyncFs: 1,
  });
  assert.deepEqual(summary.ownersByPhase.idle.fx, {
    syncSpawn: 0,
    asyncSpawn: 1,
    bigSyncFs: 0,
  });
  assert.equal(
    summary.ownersByPhase.startup["pi-core"]?.bigSyncFs,
    1,
    "the startup phase keeps its own pi-core row",
  );
  assert.deepEqual(summary.total, {
    syncSpawn: 2,
    asyncSpawn: 1,
    bigSyncFs: 2,
  });
  assert.equal(summary.callSites[0].count, 2);
  assert.equal(summary.callSites[0].maxMs, 7);
  assert.equal(summary.callSites[0].totalMs, 12);
  assert.equal(summary.blocks.over20, 2);
  assert.equal(summary.blocks.over75, 1);
  assert.equal(summary.blocks.qualifiedOver75, 1);
  assert.equal(summary.blocks.maxMs, 120);
  // the idle asyncSpawn keeps its phase in the call-site table
  assert.ok(
    summary.callSites.some(
      (s) => s.kind === "asyncSpawn" && s.phase === "idle",
    ),
  );
});

test("there is no runner-side phase cut: without the probe's own boundary every event stays in startup", () => {
  /** @type {import("../src/freeze-runner.mjs").FreezeEvent[]} */
  const events = [
    { t: 0, phase: "startup", kind: "ready" },
    // no phase event: think a pi build that writes RPC to fd 1, not stdout.
    // The runner's clock would cut at 500 ms here, but spawn and process start
    // are different clocks: the cut would charge idle work to startup, or the
    // reverse, with nothing in the report saying so.
    { t: 100, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 1 },
    { t: 900, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 1 },
    {
      t: 950,
      phase: "startup",
      kind: "block",
      ms: 120,
      cpuMs: 110,
      qualified: true,
      owner: "fx",
    },
  ];
  // no runner clock reading is accepted at all: the option is gone, so a
  // fallback cut cannot be reintroduced by passing one
  const s = summarizeFreeze(events, { run: null });
  assert.equal(s.phaseSource, "none");
  assert.equal(s.startupMs, null);
  assert.deepEqual(s.startup, { syncSpawn: 2, asyncSpawn: 0, bigSyncFs: 0 });
  assert.deepEqual(s.idle, { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 });
  assert.equal(s.blocks.items[0].phase, "startup");
  assert.deepEqual(s.ownersByPhase.idle, {});
  // the probe's own boundary is the only one that exists
  const withProbe = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 100, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 1 },
    { t: 200, phase: "idle", kind: "phase", to: "idle", startupMs: 200 },
    { t: 200, phase: "idle", kind: "syncSpawn", owner: "fx", ms: 1 },
  ]);
  assert.equal(withProbe.phaseSource, "probe");
  assert.deepEqual(withProbe.startup, {
    syncSpawn: 1,
    asyncSpawn: 0,
    bigSyncFs: 0,
  });
  assert.deepEqual(withProbe.idle, {
    syncSpawn: 1,
    asyncSpawn: 0,
    bigSyncFs: 0,
  });
});

test("blocks are banded at the 75 ms gate and a 20-75 ms gap is only advisory", () => {
  const s = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 900, phase: "idle", kind: "phase", to: "idle", startupMs: 900 },
    // 30 ms of real CPU: qualified by the CPU rule, but under the gate, so it
    // is advisory only and must not appear in any gate-facing count.
    {
      t: 10,
      phase: "startup",
      kind: "block",
      ms: 30,
      cpuMs: 29,
      qualified: true,
      owner: "any",
      ownerFrom: "none",
    },
    // 150 ms of CPU: over the gate and qualified.
    {
      t: 20,
      phase: "startup",
      kind: "block",
      ms: 150,
      cpuMs: 148,
      qualified: true,
      owner: "pi-core",
      ownerFrom: "none",
    },
    // 90 ms with almost no CPU and no spanning call: over the gate but NOT
    // qualified — a descheduled process, so it must not count either.
    {
      t: 30,
      phase: "startup",
      kind: "block",
      ms: 90,
      cpuMs: 4,
      qualified: false,
      owner: "any",
      ownerFrom: "none",
    },
  ]);
  assert.equal(s.blocks.over20, 3);
  assert.equal(s.blocks.over75, 2, "30 ms is under the gate");
  assert.equal(s.blocks.qualifiedOver75, 1, "only the 150 ms CPU block gates");
  const advisory = s.blocks.items.filter((b) => b.ms < BLOCK_GATE_MS);
  assert.deepEqual(
    advisory.map((b) => [b.ms, b.qualified]),
    [[30, true]],
    "a 30 ms CPU gap is recorded as qualified and still stays advisory",
  );
  assert.equal(
    s.blocks.items.some((b) => b.ms === 90 && b.qualified),
    false,
    "an unqualified 90 ms gap is not a gate candidate",
  );
});

test("a sync call over the gate is a block only when it is the extension's own", () => {
  /** @param {string} owner @param {number} ms @param {"syncSpawn" | "bigSyncFs"} kind */
  const call = (owner, ms, kind) => ({
    t: 2,
    phase: /** @type {"startup"} */ ("startup"),
    kind,
    owner,
    ms,
    kb: kind === "bigSyncFs" ? 2048 : undefined,
    callSite: `${owner}.js:1:1`,
  });
  const s = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    // both sync classes block the main thread for their whole duration
    call("fx", 130, "syncSpawn"),
    call("fx", 90, "bigSyncFs"),
    // under the gate: a call, not a block
    call("fx", 40, "syncSpawn"),
    // pi's own and node's work is never charged to an extension, and a call
    // hoisted out of the extension root is not evidence about the extension
    call("pi-core", 300, "syncSpawn"),
    call("node", 300, "bigSyncFs"),
    call("unknown", 300, "syncSpawn"),
    { t: 900, phase: "idle", kind: "phase", to: "idle", startupMs: 900 },
  ]);
  assert.equal(
    s.blocks.byPhase.startup.qualifiedSpanning,
    2,
    `the extension's own 130 ms spawn and 90 ms fs call: ${JSON.stringify(s.blocks.byPhase.startup)}`,
  );
  assert.equal(
    s.blocks.byPhase.startup.qualifiedUnspanned,
    0,
    "no sampled gap was recorded, so nothing is counted twice",
  );
  // The counts those calls carry are unaffected: they gate through their own
  // counter, at their own threshold.
  assert.equal(
    s.owners.fx.syncSpawn,
    2,
    "the 40 ms call still counts as a call",
  );
  assert.equal(
    s.owners["pi-core"].syncSpawn,
    1,
    "pi's own call is still reported",
  );
});

test("a gap a SUB-gate sync call covers stays in the host-dependent class", () => {
  // The probe marks a gap "spanning" when a recorded sync call covers at least
  // half of it, whatever the call's own duration. A 40 ms call covering an
  // 80 ms gap spans it without being a block itself: dropping the gap because
  // it looked spanned would let a real 80 ms freeze through as a PASS.
  const s = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 1, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 40 },
    {
      t: 2,
      phase: "startup",
      kind: "block",
      ms: 80,
      cpuMs: 38,
      qualified: true,
      spanning: true,
      spanMs: 40,
      owner: "fx",
      ownerFrom: "spanning-sync",
    },
    { t: 900, phase: "idle", kind: "phase", to: "idle", startupMs: 900 },
  ]);
  assert.equal(
    s.blocks.byPhase.startup.overGate,
    1,
    "the gap is over the gate",
  );
  assert.equal(
    s.blocks.byPhase.startup.qualifiedSpanning,
    0,
    "the call is under the gate: it cannot be charged as a block of its own",
  );
  assert.equal(
    s.blocks.byPhase.startup.qualifiedUnspanned,
    1,
    "and the gap it covered is counted, not dropped",
  );
  // A call at or over the gate explains its gap, so the gap is not counted twice.
  const over = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 1, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 400 },
    {
      t: 2,
      phase: "startup",
      kind: "block",
      ms: 410,
      cpuMs: 3,
      qualified: true,
      spanning: true,
      spanMs: 400,
      owner: "fx",
      ownerFrom: "spanning-sync",
    },
    { t: 900, phase: "idle", kind: "phase", to: "idle", startupMs: 900 },
  ]);
  assert.equal(over.blocks.byPhase.startup.qualifiedSpanning, 1);
  assert.equal(
    over.blocks.byPhase.startup.qualifiedUnspanned,
    0,
    "one block, counted once",
  );
});

test("freezeDelta subtracts vanilla and lists extension owners before pi-core", () => {
  const cand = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 1, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 1 },
    { t: 2, phase: "startup", kind: "bigSyncFs", owner: "pi-core", kb: 10 },
  ]);
  const van = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 1, phase: "startup", kind: "bigSyncFs", owner: "pi-core", kb: 10 },
  ]);
  const rows = freezeDelta(cand, van, "startup");
  assert.deepEqual(
    rows.map((r) => r.owner),
    ["fx", "pi-core"],
  );
  const fx = rows[0];
  assert.deepEqual(fx.candidate, { syncSpawn: 1, asyncSpawn: 0, bigSyncFs: 0 });
  assert.deepEqual(fx.delta, { syncSpawn: 1, asyncSpawn: 0, bigSyncFs: 0 });
  assert.deepEqual(rows[1].delta, {
    syncSpawn: 0,
    asyncSpawn: 0,
    bigSyncFs: 0,
  });
});

test("aggregateRuns: one run passes through, counts are the worst run, timings a median", () => {
  const a = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 1, phase: "startup", kind: "syncSpawn", owner: "fx", ms: 1 },
    {
      t: 2,
      phase: "startup",
      kind: "block",
      ms: 90,
      cpuMs: 80,
      qualified: true,
      owner: "fx",
    },
  ]);
  // The same extension, one run later, with no subprocess: a first-run cache
  // miss is the ordinary reason two runs disagree.
  const b = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    {
      t: 3,
      phase: "startup",
      kind: "block",
      ms: 90,
      cpuMs: 80,
      qualified: true,
      owner: "fx",
    },
  ]);
  assert.equal(aggregateRuns([a]), a);
  const m = aggregateRuns([a, b]);
  // A count is what a run measured, never a mean: 0 and 1 runs of a subprocess
  // mean the extension can start it, and "0.5" is not a count (it is not even a
  // legal budget value, so --record would write a config the tool refuses).
  assert.equal(m.owners.fx?.syncSpawn, 1);
  assert.equal(m.startup.syncSpawn, 1);
  assert.equal(m.total.syncSpawn, 1);
  assert.ok(Number.isInteger(m.owners.fx.syncSpawn));
  assert.equal(m.blocks.over75, 1);
});

test("parseFreezeArgs: defaults, scenarios, and the validations that matter", () => {
  const a = parseFreezeArgs(["--extension", "./ext.ts"]);
  assert.deepEqual(a.extensions, ["./ext.ts"]);
  assert.deepEqual(a.scenarios, [...FREEZE_SCENARIOS]);
  assert.equal(
    a.runs,
    undefined,
    "no --runs means the subcommand default of 1",
  );
  assert.equal(a.idleMs, 2000);
  assert.equal(
    a.bigFsKb,
    undefined,
    "undefined, so freeze.thresholds.bigSyncFsKb is the next default",
  );
  assert.equal(a.sampleMs, 10);
  assert.equal(
    a.sessionMb,
    undefined,
    "the config file may set the session size",
  );
  assert.deepEqual(
    parseFreezeArgs([
      "--extension",
      "e",
      "--scenarios",
      "resume",
      "--runs",
      "2",
    ]),
    {
      ...a,
      extensions: ["e"],
      scenarios: ["resume"],
      runs: 2,
      scenariosGiven: true,
    },
  );
  assert.throws(
    () => parseFreezeArgs(["--scenarios", "long"]),
    (e) =>
      e instanceof UsageError &&
      /--scenarios must be a comma-separated subset of fresh,resume/.test(
        e.message,
      ),
  );
  assert.throws(
    () => parseFreezeArgs(["--runs", "0"]),
    /--runs must be an integer >= 1/,
  );
  assert.throws(
    () => parseFreezeArgs(["--shape", "nope"]),
    /--shape must be one of/,
  );
  assert.throws(() => parseFreezeArgs(["--env", "NOPE"]), /--env expects K=V/);
  assert.throws(() => parseFreezeArgs(["--idle-ms", "10"]), /--idle-ms/);
  assert.throws(
    () => parseFreezeArgs(["--cases", "fresh"]),
    /Unknown option|unknown/i,
  );
  assert.equal(isFreezeScenario("fresh"), true);
  assert.equal(isFreezeScenario("timer"), false);
});

test("probe: a sync subprocess and a main-thread block are counted, a 30 ms gap is only advisory", async () => {
  const { events } = await runProbe(`
import { execSync } from "node:child_process";
execSync("true", { stdio: "ignore" });
const a = Date.now();
while (Date.now() - a < 120) {}
await new Promise((r) => setTimeout(r, 60));
const b = Date.now();
while (Date.now() - b < 30) {}
await new Promise((r) => setTimeout(r, 80));
`);
  const sync = events.filter((e) => e.kind === "syncSpawn");
  assert.equal(sync.length, 1, JSON.stringify(events));
  assert.equal(sync[0].owner, "fx-probe");
  assert.equal(sync[0].api, "execSync");
  assert.match(String(sync[0].callSite), /probe-case\.mjs:3:/);
  const blocks = events.filter((e) => e.kind === "block");
  const over = blocks.filter((b) => b.ms >= BLOCK_GATE_MS);
  assert.ok(
    over.length >= 1,
    `no block over ${BLOCK_GATE_MS} ms: ${JSON.stringify(blocks)}`,
  );
  assert.ok(
    over.every((b) => b.overGate === true),
    "a gap over the gate is flagged as such",
  );
  // Qualification is a rule, asserted on every recorded gap: a gap counts when
  // a sync call spans it or the thread's own CPU covered at least half of it.
  // It is NOT asserted that the loop's gap is the qualified one here: on a
  // loaded box (this suite runs under load 20-70) startup can be descheduled
  // for hundreds of ms, and that gap is correctly unqualified. The CPU-bound
  // case is proved deterministically in the synthetic banding test, where no
  // scheduler can move the numbers.
  assert.ok(
    blocks.every(
      (b) =>
        b.qualified ===
        (b.spanning === true || (b.cpuMs !== null && b.cpuMs >= b.ms * 0.5)),
    ),
    `qualified must follow the CPU-or-spanning rule: ${JSON.stringify(blocks)}`,
  );
  // Banding is a property of each recorded gap, not a hope: a gap below the
  // gate is never flagged as over it. (Whether the 30 ms loop is observed as
  // its own 30 ms gap or merged into a neighbour depends on the sampler tick,
  // which is why the advisory band itself is asserted on synthetic events in
  // the aggregation tests, where nothing is timing-dependent.)
  assert.ok(
    blocks.every((b) => b.overGate === b.ms >= BLOCK_GATE_MS),
    `overGate must follow ms >= ${BLOCK_GATE_MS}: ${JSON.stringify(blocks)}`,
  );
  assert.ok(events.some((e) => e.kind === "summary"));
});

test("probe: a big sync write counts, one under the threshold does not", async () => {
  const { events } = await runProbe(`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-probe-fs-"));
fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 1));
fs.writeFileSync(path.join(dir, "small.bin"), Buffer.alloc(64 * 1024, 1));
fs.readFileSync(path.join(dir, "big.bin"));
fs.rmSync(dir, { recursive: true, force: true });
`);
  const fsEvents = events.filter((e) => e.kind === "bigSyncFs");
  assert.equal(fsEvents.length, 2, JSON.stringify(fsEvents));
  assert.deepEqual(fsEvents.map((e) => [e.api, e.kb]).sort(), [
    ["readFileSync", 2048],
    ["writeFileSync", 2048],
  ]);
  assert.ok(fsEvents.every((e) => e.owner === "fx-probe"));
});

test("probe: unarmed processes write nothing (the token is the one-shot arm)", async () => {
  const { events, outFile } = await runProbe('console.log("nothing to see");', {
    armed: false,
  });
  assert.deepEqual(events, []);
  assert.equal(fs.existsSync(outFile), false);
  // and an armed process deletes the token before user code runs
  const armed = await runProbe(
    "console.log(JSON.stringify({ token: !!process.env.PMB_FREEZE_TOKEN }));",
  );
  assert.ok(armed.events.some((e) => e.kind === "ready"));
});

test("measureFreeze runs pi with the probe, waits for the first reply, and stops it", async () => {
  const outFile = path.join(dir, "runner-events.jsonl");
  const log = path.join(dir, "runner-log.json");
  const r = await measureFreeze({
    pi: { command: process.execPath, args: [fakePi] },
    extensions: ["/ext/one.ts"],
    sessionFile: null,
    cwd: root,
    env: { ...process.env, FAKE_PI_LOG: log, FAKE_PI_MB: "0" },
    outFile,
    roots: [{ id: "fx", root: "/ext" }],
    piRoots: [],
    idleMs: 300,
  });
  const info = JSON.parse(fs.readFileSync(log, "utf8"));
  assert.deepEqual(info.argv, [
    "--mode",
    "rpc",
    "--no-session",
    "-ne",
    "-ns",
    "-np",
    "--no-themes",
    "--no-mcp",
    "-nc",
    "-e",
    FREEZE_HARNESS,
    "-e",
    "/ext/one.ts",
  ]);
  assert.match(info.nodeOptions ?? "", /--import=.*freeze-probe\.mjs/);
  // the probe deletes its token before pi's own code runs
  assert.equal(info.freezeToken, undefined);
  assert.equal(r.probed, true, JSON.stringify(r.events));
  assert.ok(r.readyMs !== null && r.readyMs < 5000, `ready ${r.readyMs}`);
  assert.ok(r.events.some((e) => e.kind === "phase" && e.to === "idle"));
  const alive = spawnSync("ps", ["-o", "args=", "-p", String(info.pid)], {
    encoding: "utf8",
  });
  assert.equal(alive.stdout.trim(), "", "the pi process is gone after the run");
});

test("C4: an identical rewrite is counted once, a changed one is not", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    const file = path.join(import.meta.dirname, "cache.json");
    fs.writeFileSync(file, "same");
    fs.writeFileSync(file, "same");
    fs.writeFileSync(file, "different");
    fs.writeFileSync(file, "changed-again");
  `);
  const rewrites = events.filter((e) => e.kind === "identicalRewrites");
  assert.equal(rewrites.length, 1, JSON.stringify(rewrites));
  assert.equal(rewrites[0].owner, "fx-probe");
  assert.match(String(rewrites[0].callSite), /probe-case\.mjs:\d+:\d+$/);
  assert.match(String(rewrites[0].path), /cache\.json$/);
  assert.equal(rewrites[0].sizeBytes, 4);
});

test("C4: a write outside the configured roots is not compared", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    const file = path.join(import.meta.dirname, "..", "outside.json");
    fs.writeFileSync(file, "same");
    fs.writeFileSync(file, "same");
  `);
  assert.equal(events.filter((e) => e.kind === "identicalRewrites").length, 0);
});

test("C9: long timers still armed at the end of the phase are counted, cleared ones are not", async () => {
  const { events } = await runProbe(`
    // unref: the timer must stay armed for the count, without holding the
    // test process open for a minute (the probe must not change timer semantics)
    setInterval(() => {}, 60000).unref();
    const gone = setTimeout(() => {}, 60000);
    clearTimeout(gone);
    setTimeout(() => {}, 5);
  `);
  const timers = events.filter((e) => e.kind === "longLivedTimers");
  assert.equal(timers.length, 1, JSON.stringify(timers));
  assert.equal(timers[0].owner, "fx-probe");
  assert.equal(timers[0].api, "setInterval");
  assert.equal(timers[0].ms, 60000);
  assert.match(String(timers[0].callSite), /probe-case\.mjs:\d+:\d+$/);
});

test("C7: a .ts file evaluated twice through vm is one moduleEvals and one moduleReEvals", async () => {
  const { events } = await runProbe(`
    import vm from "node:vm";
    import path from "node:path";
    const file = path.join(import.meta.dirname, "mod.ts");
    vm.runInThisContext("1 + 1", { filename: file });
    vm.runInThisContext("1 + 1", { filename: file });
  `);
  // node publishes the entry module too; mod.ts is the file under test
  const evals = events.filter(
    (e) => e.kind === "moduleEvals" && String(e.path).endsWith("mod.ts"),
  );
  const re = events.filter(
    (e) => e.kind === "moduleReEvals" && String(e.path).endsWith("mod.ts"),
  );
  assert.equal(evals.length, 2, JSON.stringify(evals));
  assert.equal(re.length, 1, JSON.stringify(re));
  assert.equal(evals[0].owner, "fx-probe");
  assert.match(String(evals[0].callSite), /mod\.ts$/);
  assert.equal(evals[0].api, "vm");
});

test("C7: a plain .js import is counted through node's module channel", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    const file = path.join(import.meta.dirname, "side.js");
    fs.writeFileSync(file, "export const x = 1;");
    await import(file);
  `);
  // node publishes the entry module too; the file under test is side.js
  const evals = events.filter(
    (e) => e.kind === "moduleEvals" && String(e.path).endsWith("side.js"),
  );
  assert.equal(evals.length, 1, JSON.stringify(events));
  assert.equal(evals[0].owner, "fx-probe");
  assert.equal(evals[0].api, "import");
});

test("the probe's timer seam fires armed timers once inside a timer phase", async () => {
  const { events } = await runProbe(`
    const seam = globalThis[Symbol.for("pmb.freeze.probe")];
    let fired = 0;
    setInterval(() => { fired++; }, 60000).unref();
    await seam.fireTimers(20);
    if (fired !== 1) throw new Error("fired " + fired);
  `);
  const phases = events.filter((e) => e.kind === "phase").map((e) => e.to);
  assert.deepEqual(phases, ["timer", "idle"]);
});

test("summarize: a zero provider state is a measurement, not a dropped event", () => {
  const s = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready" },
    { t: 10, phase: "startup", kind: "providerState", owner: "any", count: 0 },
  ]);
  assert.equal(s.ownersByPhase.startup.any.providerState, 0);
  assert.deepEqual(s.seams, []);
});
