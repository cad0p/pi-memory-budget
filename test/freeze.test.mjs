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
 * @param {{ armed?: boolean, bigFsKb?: number, sampleMs?: number, stdin?: string }} [o]
 *   stdin: write this to the probe process's stdin, then close it. The default
 *   is /dev/null, which is what makes /dev/stdin exempt by device number.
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
      stdio: [o.stdin === undefined ? "ignore" : "pipe", "ignore", "pipe"],
    });
    p.stderr?.on("data", () => {});
    // A pipe-backed stdin is the incident's shape: /dev/stdin is a pipe, and a
    // read-to-EOF returns only because the parent closes its end.
    if (o.stdin !== undefined) p.stdin?.end(o.stdin);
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

test("a non-regular read is counted in its phase, owner and call site, and carried by the delta", () => {
  const s = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready", pid: 1 },
    {
      t: 1,
      phase: "startup",
      kind: "syncNonRegularRead",
      owner: "fx",
      api: "readFileSync",
      path: "/dev/stdin",
      target: "char-device",
      callSite: "/ext/index.js:3:1",
    },
    {
      t: 2,
      phase: "idle",
      kind: "syncNonRegularRead",
      owner: "fx",
      api: "readSync",
      path: "fd:0",
      target: "fifo",
      callSite: "/ext/index.js:9:1",
    },
    { t: 3, phase: "idle", kind: "phase", to: "idle", startupMs: 3 },
  ]);
  assert.equal(s.startup.syncNonRegularRead, 1);
  assert.equal(s.idle.syncNonRegularRead, 1);
  assert.equal(s.total.syncNonRegularRead, 2);
  assert.equal(s.owners.fx.syncNonRegularRead, 2);
  const sites = s.callSites.filter((x) => x.kind === "syncNonRegularRead");
  assert.equal(sites.length, 2);
  assert.ok(sites.every((x) => x.owner === "fx"));
  // the offending path and type survive the aggregation: the evidence table
  // must name what was read, not only where the call is
  const startupSite = sites.find((x) => x.phase === "startup");
  assert.equal(startupSite?.path, "/dev/stdin");
  assert.equal(startupSite?.target, "char-device");
  // the counter is not a block-spanning class: the never-acceptable count is
  // the evidence, and a gap it covers stays a block whose rule is unchanged
  assert.equal(s.blocks.byPhase.startup.qualifiedSpanning, 0);

  const vanilla = summarizeFreeze([
    { t: 0, phase: "startup", kind: "ready", pid: 2 },
    { t: 1, phase: "startup", kind: "phase", to: "idle", startupMs: 1 },
  ]);
  const row = freezeDelta(s, vanilla, "startup").find((r) => r.owner === "fx");
  assert.equal(row?.delta.syncNonRegularRead, 1);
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
      /--scenarios must be a comma-separated subset of fresh,resume,turn,child,reload,shutdown,timer/.test(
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
  assert.equal(isFreezeScenario("timer"), true);
  assert.equal(isFreezeScenario("reload"), true);
  assert.equal(isFreezeScenario("shutdown"), true);
  assert.equal(isFreezeScenario("turn"), true);
  assert.equal(isFreezeScenario("child"), true);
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

test("probe: a sync read of /dev/stdin counts when it is a pipe and is exempt when it is /dev/null", async () => {
  // The incident's shape: inside pi /dev/stdin is pi's own terminal (a char
  // device), and in RPC mode its RPC pipe. A pipe here proves the read is
  // classified before it, and counted; the parent closes its end so the read
  // returns, because the counter must not need the suite to hang.
  const piped = await runProbe(
    `
import fs from "node:fs";
const text = fs.readFileSync("/dev/stdin", "utf8");
if (text !== "from-pi") throw new Error("read " + JSON.stringify(text));
`,
    { stdin: "from-pi" },
  );
  const reads = piped.events.filter((e) => e.kind === "syncNonRegularRead");
  assert.equal(reads.length, 1, JSON.stringify(piped.events));
  assert.equal(reads[0].api, "readFileSync");
  assert.equal(reads[0].path, "/dev/stdin");
  // What fd 0 is depends on the parent: node wires stdio "pipe" through a
  // socketpair, a shell may hand over a FIFO, and pi's own terminal (the
  // incident) is a char device. All three are the class; none is a file.
  assert.ok(
    ["fifo", "socket", "char-device"].includes(reads[0].target),
    JSON.stringify(reads[0]),
  );
  assert.equal(reads[0].owner, "fx-probe");
  assert.match(String(reads[0].callSite), /probe-case\.mjs:3:/);

  // /dev/null is the one exemption, and stdin is /dev/null when it is ignored:
  // the same path, resolved through /proc/self/fd/0, must count nothing.
  const nul = await runProbe(`
import fs from "node:fs";
const text = fs.readFileSync("/dev/stdin", "utf8");
if (text !== "") throw new Error("read " + JSON.stringify(text));
`);
  assert.equal(
    nul.events.filter((e) => e.kind === "syncNonRegularRead").length,
    0,
    JSON.stringify(nul.events),
  );
});

test("probe: a FIFO read, its open and a readSync on its fd are counted", async () => {
  const { events } = await runProbe(`
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-probe-fifo-"));
const fifo = path.join(dir, "pipe");
const mk = spawn("mkfifo", [fifo]);
await new Promise((r) => mk.on("exit", r));
const write = (text) => {
  const w = spawn("sh", ["-c", "printf %s \\"$PMB_PROBE_TEXT\\" > \\"$PMB_PROBE_FIFO\\""], {
    stdio: "ignore",
    env: { ...process.env, PMB_PROBE_TEXT: text, PMB_PROBE_FIFO: fifo },
  });
  return new Promise((r) => w.on("close", r));
};
const first = write("hello");
const text = fs.readFileSync(fifo, "utf8");
if (text !== "hello") throw new Error("readFileSync " + JSON.stringify(text));
await first;
const second = write("world");
const fd = fs.openSync(fifo, "r");
const buf = Buffer.alloc(5);
const n = fs.readSync(fd, buf, 0, 5, null);
fs.closeSync(fd);
if (n !== 5 || buf.toString() !== "world") throw new Error("readSync " + n);
await second;
`);
  const reads = events.filter((e) => e.kind === "syncNonRegularRead");
  assert.deepEqual(
    reads.map((e) => e.api).sort(),
    ["openSync", "readFileSync", "readSync"],
    JSON.stringify(events),
  );
  for (const e of reads) {
    assert.equal(e.target, "fifo", JSON.stringify(e));
    assert.equal(e.owner, "fx-probe");
    // readSync carries an fd, not a path: the fd is what was classified
    assert.match(
      String(e.path),
      e.api === "readSync" ? /^fd:\d+$/ : /pipe$/,
      JSON.stringify(e),
    );
  }
});

test("probe: the safe non-blocking open of a writer-less FIFO is not counted", async () => {
  // pi-steering's readRegularFile: O_RDONLY|O_NONBLOCK|O_NOCTTY, fstat, close,
  // no read. On a FIFO with no writer a plain "r" open blocks forever; this one
  // returns at once and reads nothing, so it is the fix for the class and must
  // not be charged as an instance of it.
  const { events } = await runProbe(`
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-probe-safe-"));
const fifo = path.join(dir, "pipe");
const mk = spawn("mkfifo", [fifo]);
await new Promise((r) => mk.on("exit", r));
const fd = fs.openSync(
  fifo,
  fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY,
);
const st = fs.fstatSync(fd);
fs.closeSync(fd);
if (!st.isFIFO()) throw new Error("fstat " + JSON.stringify(st));
`);
  const reads = events.filter((e) => e.kind === "syncNonRegularRead");
  assert.equal(reads.length, 0, JSON.stringify(events));
  // A blocking read of a non-regular fd is still the class, even when the fd
  // was opened non-blocking: the counter records the call, not the kernel's
  // eventual answer. Proven by the FIFO read test above, which counts a
  // readSync on an fd opened with "r".
});

test("probe: a char device and a unix socket are counted, a regular file and /dev/null are not", async () => {
  const { events } = await runProbe(`
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
fs.readFileSync(import.meta.filename);
fs.readFileSync("/dev/null");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-probe-sock-"));
const sock = path.join(dir, "s");
const server = net.createServer();
await new Promise((r) => server.listen(sock, r));
try {
  fs.readFileSync(sock);
} catch {
  // open() on a socket file fails; the count is taken before it does
}
await new Promise((r) => server.close(r));
// /dev/zero is a char device: opening it is the read that never ends, since
// reading it never returns EOF. Only the open is done.
fs.closeSync(fs.openSync("/dev/zero", "r"));
`);
  const reads = events.filter((e) => e.kind === "syncNonRegularRead");
  assert.deepEqual(
    reads.map((e) => [e.api, e.target]).sort(),
    [
      ["openSync", "char-device"],
      ["readFileSync", "socket"],
    ],
    JSON.stringify(events),
  );
});

test("probe: openSync counts a read mode only", async () => {
  const { events } = await runProbe(`
import fs from "node:fs";
fs.closeSync(fs.openSync("/dev/zero", "w"));
fs.closeSync(fs.openSync("/dev/zero", fs.constants.O_WRONLY));
fs.closeSync(fs.openSync("/dev/zero", fs.constants.O_RDONLY));
`);
  const reads = events.filter((e) => e.kind === "syncNonRegularRead");
  assert.equal(reads.length, 1, JSON.stringify(events));
  assert.equal(reads[0].api, "openSync");
  assert.equal(reads[0].target, "char-device");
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

test("measureFreeze passes only the isolation flags its pi advertises (issue #34)", async () => {
  const outFile = path.join(dir, "iso-events.jsonl");
  const log = path.join(dir, "iso-log.json");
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
    // What resolveIsolation returns for a pi 0.84.1: no --no-mcp.
    isolationFlags: ["-ne", "-ns", "-np", "--no-themes", "-nc"],
  });
  const info = JSON.parse(fs.readFileSync(log, "utf8"));
  assert.deepEqual(info.argv.slice(0, 8), [
    "--mode",
    "rpc",
    "--no-session",
    "-ne",
    "-ns",
    "-np",
    "--no-themes",
    "-nc",
  ]);
  assert.equal(info.argv.includes("--no-mcp"), false);
  assert.ok(r.probed, JSON.stringify(r.events));
});

test("measureFreeze fails fast with pi's exit code and stderr when pi dies before the first reply", async () => {
  const t0 = Date.now();
  // The stand-in advertises five flags and rejects --no-mcp with pi's own
  // error, so this is the pi 0.84.1 shape: the process is gone before the
  // first RPC reply.
  await assert.rejects(
    measureFreeze({
      pi: { command: process.execPath, args: [fakePi] },
      extensions: [],
      sessionFile: null,
      cwd: root,
      env: {
        ...process.env,
        FAKE_PI_MB: "0",
        FAKE_PI_HELP_FLAGS: "-ne -ns -np --no-themes -nc",
      },
      outFile: path.join(dir, "dead-events.jsonl"),
      roots: [],
      piRoots: [],
      idleMs: 100,
      readyTimeoutMs: 90000,
      isolationFlags: ["-ne", "-ns", "-np", "--no-themes", "--no-mcp", "-nc"],
    }),
    (/** @type {Error} */ e) => {
      assert.match(e.message, /pi exited \(code 1\)/);
      assert.match(e.message, /without answering RPC get_state/);
      assert.match(e.message, /pi stderr:\nError: Unknown option: --no-mcp/);
      return true;
    },
  );
  assert.ok(
    Date.now() - t0 < 10000,
    `reported in ${Date.now() - t0} ms, not readyTimeoutMs (90000)`,
  );
});

test("the freeze command exits 2 at once, naming pi's exit code and stderr, when pi rejects a flag", () => {
  const deadPi = path.join(dir, "dead-pi.mjs");
  fs.writeFileSync(
    deadPi,
    [
      `import { ISOLATION_FLAGS } from ${JSON.stringify(new URL("../src/pi.mjs", import.meta.url).href)};`,
      "const argv = process.argv.slice(2);",
      "if (argv.includes('--help')) {",
      "  const lines = ISOLATION_FLAGS.map((f) => '  ' + f.flag + '   disabled');",
      "  process.stdout.write(lines.join('\\n') + '\\n');",
      "  process.exit(0);",
      "}",
      "process.stderr.write('Error: Unknown option: --no-mcp\\n');",
      "process.exit(1);",
      "",
    ].join("\n"),
  );
  const extension = path.join(dir, "ext.js");
  fs.writeFileSync(extension, "export default function () {}\n");
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [
      path.join(root, "src", "cli.mjs"),
      "freeze",
      "--pi",
      `${process.execPath} ${deadPi}`,
      "--extension",
      extension,
      "--cwd",
      dir,
      "--fixtures-dir",
      path.join(dir, "fixtures"),
      "--scenarios",
      "fresh",
      "--runs",
      "1",
      "--json",
      path.join(dir, "dead.json"),
    ],
    { encoding: "utf8", timeout: 120000 },
  );
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /pi exited \(code 1\)/);
  assert.match(r.stderr, /without answering RPC get_state/);
  assert.match(r.stderr, /Error: Unknown option: --no-mcp/);
  assert.ok(Date.now() - t0 < 30000, "no wait on readyTimeoutMs");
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

test("C7: one ESM file imported by seven importers is one evaluation and no re-evaluation", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    const dir = path.join(import.meta.dirname, "esm-dep");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    const dep = path.join(dir, "index.js");
    fs.writeFileSync(dep, "globalThis.__depEvals = (globalThis.__depEvals ?? 0) + 1; export const x = 1;");
    // Seven importing edges, each one its own dynamic import of the same URL:
    // the shape jiti gives a .js dependency in a "type": "module" package.
    for (let i = 0; i < 7; i++) {
      const file = path.join(import.meta.dirname, \`importer-\${i}.mjs\`);
      fs.writeFileSync(file, \`export const n = (await import(\${JSON.stringify(dep)})).x;\`);
      await import(file);
    }
    if (globalThis.__depEvals !== 1) throw new Error("the dep evaluated " + globalThis.__depEvals + " times");
  `);
  /** @param {any} e */
  const isDep = (e) => String(e.path).endsWith("esm-dep/index.js");
  const evals = events.filter((e) => e.kind === "moduleEvals" && isDep(e));
  const re = events.filter((e) => e.kind === "moduleReEvals" && isDep(e));
  // the module body ran once, so the request count must not leak into the count
  assert.equal(evals.length, 1, JSON.stringify(events.filter(isDep)));
  assert.equal(evals[0].api, "import");
  assert.equal(evals[0].owner, "fx-probe");
  assert.equal(re.length, 0, "an ESM URL never evaluates twice in one realm");
  // the probe is alive: each importing edge is one evaluation of its own file
  const importers = events.filter(
    (e) => e.kind === "moduleEvals" && /importer-\d\.mjs$/.test(String(e.path)),
  );
  assert.equal(importers.length, 7, JSON.stringify(importers));
});

test("C7: an ESM import of a CJS file counts that one load once", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    const file = path.join(import.meta.dirname, "imported.cjs");
    fs.writeFileSync(file, "globalThis.__cjsEvals = (globalThis.__cjsEvals ?? 0) + 1; module.exports = { n: globalThis.__cjsEvals };");
    await import(file);
    // node publishes this load on the import channel and again on the require
    // channel: one module body ran, so it must be one event
    if (globalThis.__cjsEvals !== 1) throw new Error("the module evaluated " + globalThis.__cjsEvals + " times");
  `);
  /** @param {any} e */
  const isFile = (e) => String(e.path).endsWith("imported.cjs");
  const evals = events.filter((e) => e.kind === "moduleEvals" && isFile(e));
  const re = events.filter((e) => e.kind === "moduleReEvals" && isFile(e));
  assert.equal(evals.length, 1, JSON.stringify(events.filter(isFile)));
  assert.equal(evals[0].api, "import");
  assert.equal(re.length, 0, "one load is not a re-evaluation");
});

test("C7: a CJS file required twice from cache is one moduleEvals and no moduleReEvals", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    const file = path.join(import.meta.dirname, "twice.cjs");
    fs.writeFileSync(file, "globalThis.__cjsEvals = (globalThis.__cjsEvals ?? 0) + 1; module.exports = { n: globalThis.__cjsEvals };");
    require(file);
    require(file);
    if (globalThis.__cjsEvals !== 1) throw new Error("the module evaluated " + globalThis.__cjsEvals + " times");
  `);
  /** @param {any} e */
  const isFile = (e) => String(e.path).endsWith("twice.cjs");
  const evals = events.filter((e) => e.kind === "moduleEvals" && isFile(e));
  const re = events.filter((e) => e.kind === "moduleReEvals" && isFile(e));
  // node publishes require:start for the cache hit too; the body did not run
  assert.equal(evals.length, 1, JSON.stringify(events.filter(isFile)));
  assert.equal(evals[0].api, "require");
  assert.equal(re.length, 0, "a require.cache hit is not an evaluation");
});

test("C7: a CJS file re-required after its cache entry is deleted is a re-evaluation", async () => {
  const { events } = await runProbe(`
    import fs from "node:fs";
    import path from "node:path";
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    const file = path.join(import.meta.dirname, "reload.cjs");
    fs.writeFileSync(file, "globalThis.__cjsEvals = (globalThis.__cjsEvals ?? 0) + 1; module.exports = { n: globalThis.__cjsEvals };");
    require(file);
    delete require.cache[require.resolve(file)];
    require(file);
    if (globalThis.__cjsEvals !== 2) throw new Error("the module evaluated " + globalThis.__cjsEvals + " times");
  `);
  /** @param {any} e */
  const isFile = (e) => String(e.path).endsWith("reload.cjs");
  const evals = events.filter((e) => e.kind === "moduleEvals" && isFile(e));
  const re = events.filter((e) => e.kind === "moduleReEvals" && isFile(e));
  // a real re-evaluation must stay counted: that is the never-acceptable class
  assert.equal(evals.length, 2, JSON.stringify(events.filter(isFile)));
  assert.equal(re.length, 1, JSON.stringify(re));
  assert.equal(re[0].api, "require");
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
