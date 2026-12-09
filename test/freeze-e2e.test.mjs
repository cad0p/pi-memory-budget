// End-to-end tests for `pi-memory-budget freeze` against a real pi. Skipped
// unless PMB_E2E=1 (CI sets it); they need @earendil-works/pi-coding-agent in
// node_modules (devDependency).
//
// Each fixture under test/fixtures/freeze violates exactly one counted class,
// so a count of 0 for a clean fixture and a count of 1 for the violating one
// prove the counter is not vacuous.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.join(root, "src", "cli.mjs");
const skip =
  process.env.PMB_E2E !== "1"
    ? "set PMB_E2E=1 to run (needs pi in node_modules)"
    : false;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-freeze-e2e-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
const fixtures = path.join(dir, "fixtures");
const fx = (/** @type {string} */ n) =>
  path.join(root, "test", "fixtures", "freeze", n);

/**
 * @param {string[]} args
 * @param {Record<string, string>} [env]
 * @returns {{ status: number | null, json: any, md: string, stdout: string, stderr: string }}
 */
function runFreeze(args, env = {}) {
  const json = path.join(dir, `r-${Math.random().toString(36).slice(2)}.json`);
  const report = json.replace(/\.json$/, ".md");
  const r = spawnSync(
    process.execPath,
    [
      cli,
      "freeze",
      "--cwd",
      root,
      "--fixtures-dir",
      fixtures,
      "--scenarios",
      "fresh",
      "--runs",
      "1",
      // A warm-up is one more pi process per run and this suite starts dozens:
      // the warm-up itself is proven by its own test below, at the CLI.
      "--warmup",
      "0",
      "--json",
      json,
      "--report",
      report,
      ...args,
    ],
    { encoding: "utf8", timeout: 600000, env: { ...process.env, ...env } },
  );
  const out = fs.existsSync(json)
    ? JSON.parse(fs.readFileSync(json, "utf8"))
    : null;
  return {
    status: r.status,
    json: out,
    md: fs.existsSync(report) ? fs.readFileSync(report, "utf8") : "",
    stdout: r.stdout,
    stderr: r.stderr,
  };
}

/**
 * Startup-phase counts of an owner: the phase a count gate reads (step 2). The
 * whole-run counts would also include idle work, which the gate never sees.
 * @param {any} json @param {string} owner
 */
function ownerCounts(json, owner) {
  const o = json.scenarios.fresh?.candidate?.ownersByPhase?.startup?.[owner];
  return o ?? { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 };
}

/**
 * The three step-1 counters of an owner: a deepEqual on the raw object would
 * turn every later counter (moduleEvals is reported but never gated) into a
 * test failure that has nothing to do with the class under test.
 * @param {any} o
 */
function baseCounts(o) {
  return {
    syncSpawn: o?.syncSpawn ?? 0,
    asyncSpawn: o?.asyncSpawn ?? 0,
    bigSyncFs: o?.bigSyncFs ?? 0,
  };
}

test(
  "the warm-up runs one discarded candidate process and is reported, not counted",
  { skip, timeout: 600000 },
  () => {
    const started = Date.now();
    const r = runFreeze(["--extension", fx("ext-sync.ts"), "--warmup", "1"]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    const warmup = r.json.meta.warmup;
    assert.equal(warmup.count, 1);
    assert.deepEqual(warmup.configs, ["candidate"]);
    assert.equal(warmup.runs.length, 1);
    assert.equal(warmup.runs[0].scenario, "fresh");
    assert.equal(warmup.runs[0].config, "candidate");
    assert.ok(warmup.runs[0].durationMs > 0, "it took real time");
    assert.ok(
      warmup.runs[0].readyMs !== null,
      "the discarded run reached the same first reply a measured run has to",
    );
    assert.equal(warmup.jitiFsCache, "false", "the runner's default");
    // The warm-up is a process this repo started: it must not appear in the
    // counts. One execSync in session_start is still exactly one.
    assert.equal(ownerCounts(r.json, "fx-freeze").syncSpawn, 1);
    assert.match(r.md, /Warm-up: 1 discarded candidate run\(s\) per scenario/);
    assert.match(r.md, /jiti's file cache is OFF in this run/);
    assert.ok(
      Date.now() - started > 0,
      "a real warm-up costs a real process (the assertion is the meta above)",
    );
  },
);

test(
  "a TypeScript extension calling execSync in session_start is counted as syncSpawn",
  { skip, timeout: 600000 },
  () => {
    const r = runFreeze(["--extension", fx("ext-sync.ts")]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.match(r.md, /^## Freeze check: REPORT-ONLY/);
    assert.equal(r.json.schema, "pi-memory-budget/freeze/3");
    assert.equal(r.json.reportOnly, true);
    const counts = ownerCounts(r.json, "fx-freeze");
    assert.equal(
      counts.syncSpawn,
      1,
      `one execSync in session_start must count exactly once: ${JSON.stringify(r.json.scenarios.fresh.candidate.owners)}\n${r.md}`,
    );
    assert.equal(counts.asyncSpawn, 0);
    assert.equal(counts.bigSyncFs, 0);
    // a .ts extension is evaluated through jiti's vm path: C7 must see it
    assert.ok(
      counts.moduleEvals >= 1,
      `the TypeScript module was evaluated: ${JSON.stringify(counts)}`,
    );
    // vanilla loads no extension, so it can never show the fixture's event
    assert.equal(
      "fx-freeze" in r.json.scenarios.fresh.vanilla.ownersByPhase.startup,
      false,
      "vanilla must not own the fixture's event",
    );
    assert.deepEqual(
      r.json.scenarios.fresh.candidate.ownersByPhase.idle["fx-freeze"] ?? {
        syncSpawn: 0,
        asyncSpawn: 0,
        bigSyncFs: 0,
      },
      { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 },
      "the count is in startup, not copied into idle",
    );
    assert.equal(
      r.json.scenarios.fresh.candidate.phaseSource,
      "probe",
      "the probe closed the startup phase itself",
    );
    const site = r.json.scenarios.fresh.candidate.callSites.find(
      (/** @type {any} */ s) => s.kind === "syncSpawn",
    );
    assert.match(String(site.callSite), /ext-sync\.ts:\d+:\d+$/);
    assert.equal(site.phase, "startup", "the count is in the startup phase");
    assert.match(r.md, /\| fx-freeze \| 1 \(\+1\) \/ 0 \|/);
  },
);

test(
  "one ESM dependency imported from seven edges is one evaluation, whatever JITI_FS_CACHE says",
  { skip, timeout: 900000 },
  () => {
    // jiti delegates a .js file in a "type": "module" package to a native
    // import() once per importing edge, so the extension asks for the same
    // module seven times and node evaluates it once. The old timing-window
    // dedupe made the count depend on how fast the graph loaded, which is what
    // made JITI_FS_CACHE look like it moved moduleEvals (issue #32 part 2).
    const depSite = (/** @type {any} */ json) => {
      const sites = json.scenarios.fresh.candidate.callSites;
      return {
        evals: sites.filter(
          (/** @type {any} */ s) =>
            s.kind === "moduleEvals" &&
            String(s.path).endsWith("esm-dep/index.js"),
        ),
        reEvals: sites.filter(
          (/** @type {any} */ s) =>
            s.kind === "moduleReEvals" &&
            String(s.path).endsWith("esm-dep/index.js"),
        ),
      };
    };
    for (const cache of [null, "1"]) {
      const args = ["--extension", fx("ext-importers.ts")];
      if (cache !== null) args.push("--env", `JITI_FS_CACHE=${cache}`);
      const r = runFreeze(args);
      assert.equal(r.status, 0, `JITI_FS_CACHE=${cache}: ${r.stderr}\n${r.md}`);
      const counts = ownerCounts(r.json, "fx-freeze");
      // the seven edges are a real evaluation each, so a probe that lost its
      // seam could not reach this number
      assert.ok(
        counts.moduleEvals >= 8,
        `JITI_FS_CACHE=${cache}: the edges and the dependency evaluated: ${JSON.stringify(counts)}`,
      );
      const { evals, reEvals } = depSite(r.json);
      assert.equal(
        evals.length,
        1,
        `JITI_FS_CACHE=${cache}: one file, one row: ${JSON.stringify(evals)}`,
      );
      assert.equal(evals[0].count, 1, JSON.stringify(evals[0]));
      assert.equal(evals[0].owner, "fx-freeze");
      assert.equal(evals[0].phase, "startup");
      assert.equal(
        reEvals.length,
        0,
        `JITI_FS_CACHE=${cache}: an ESM URL never evaluates twice: ${JSON.stringify(reEvals)}`,
      );
      assert.equal(
        counts.moduleReEvals ?? 0,
        0,
        `JITI_FS_CACHE=${cache}: no re-evaluation at all: ${JSON.stringify(counts)}`,
      );
    }
  },
);

test(
  "an identical rewrite and a long-lived interval are counted",
  { skip, timeout: 600000 },
  () => {
    const c4dir = fs.mkdtempSync(path.join(dir, "c4-"));
    try {
      const r = runFreeze(
        [
          "--extension",
          fx("ext-rewrite-timer.js"),
          "--env",
          `PMB_E2E_C4_DIR=${c4dir}`,
        ],
        { PMB_FREEZE_C4_EXTRA: c4dir },
      );
      assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
      const counts = ownerCounts(r.json, "fx-freeze");
      assert.equal(
        counts.identicalRewrites,
        1,
        `the second write has identical bytes: ${JSON.stringify(counts)}\n${r.md}`,
      );
      assert.equal(
        counts.longLivedTimers,
        1,
        `the 60 s interval is still armed when startup closes: ${JSON.stringify(counts)}\n${r.md}`,
      );
      assert.equal(counts.syncSpawn, 0);
      assert.equal(counts.asyncSpawn, 0);
      assert.equal(counts.bigSyncFs, 0);
      const site = r.json.scenarios.fresh.candidate.callSites.find(
        (/** @type {any} */ s) => s.kind === "identicalRewrites",
      );
      assert.match(String(site.callSite), /ext-rewrite-timer\.js:\d+:\d+$/);
      assert.equal(site.phase, "startup");
    } finally {
      fs.rmSync(c4dir, { recursive: true, force: true });
    }
  },
);

test(
  "a provider registered at session_start is counted, with its snapshot rebuilds",
  { skip, timeout: 600000 },
  () => {
    const r = runFreeze(["--extension", fx("ext-provider.js")]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    const counts = ownerCounts(r.json, "fx-freeze");
    assert.equal(
      counts.providerRegistrations,
      1,
      `one registration must count once: ${JSON.stringify(counts)}\n${r.md}`,
    );
    assert.ok(
      counts.snapshotRebuilds >= 1,
      `a registration rebuilds the snapshot: ${JSON.stringify(counts)}`,
    );
    assert.equal(counts.syncSpawn, 0);
    assert.equal(counts.asyncSpawn, 0);
    const site = r.json.scenarios.fresh.candidate.callSites.find(
      (/** @type {any} */ s) => s.kind === "providerRegistrations",
    );
    assert.match(String(site.callSite), /ext-provider\.js:\d+:\d+$/);
    // the harness reports the factory-time state, not a per-owner count
    assert.equal(
      typeof r.json.scenarios.fresh.candidate.ownersByPhase.startup.any
        ?.providerState,
      "number",
    );
    assert.deepEqual(r.json.scenarios.fresh.candidate.seams, []);
  },
);

test(
  "an async subprocess in session_start is counted as asyncSpawn",
  { skip, timeout: 600000 },
  () => {
    const r = runFreeze(["--extension", fx("ext-async.js")]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    const counts = ownerCounts(r.json, "fx-freeze");
    assert.equal(counts.asyncSpawn, 1, JSON.stringify(counts));
    assert.equal(counts.syncSpawn, 0);
    // async spawns publish nothing in the sync family and vice versa
    assert.equal(counts.bigSyncFs, 0);
  },
);

test(
  "a 2 MiB writeFileSync and its read back are counted, a 64 KiB one is not",
  { skip, timeout: 600000 },
  () => {
    const big = runFreeze(["--extension", fx("ext-bigfs.js")]);
    assert.equal(big.status, 0, `${big.stderr}\n${big.md}`);
    const counts = ownerCounts(big.json, "fx-freeze");
    assert.equal(
      counts.bigSyncFs,
      2,
      `write + read above the threshold: ${JSON.stringify(counts)}`,
    );
    const kb = big.json.scenarios.fresh.candidate.callSites
      .filter(
        (/** @type {any} */ s) =>
          s.owner === "fx-freeze" && s.kind === "bigSyncFs",
      )
      .map((/** @type {any} */ s) => s.maxKb);
    assert.ok(
      kb.every((/** @type {number} */ k) => k >= 2048 && k < 2100),
      `each event carries its own size: ${JSON.stringify(kb)}`,
    );
    const small = runFreeze(["--extension", fx("ext-smallfs.js")]);
    assert.equal(small.status, 0, `${small.stderr}\n${small.md}`);
    assert.deepEqual(
      baseCounts(ownerCounts(small.json, "fx-freeze")),
      { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 },
      "under the threshold nothing is counted",
    );
  },
);

test(
  "a sync read of a FIFO that a helper writes to is counted as syncNonRegularRead",
  { skip, timeout: 600000 },
  () => {
    const scratch = fs.mkdtempSync(path.join(dir, "fifo-"));
    const fifo = path.join(scratch, "pipe");
    const mk = spawnSync("mkfifo", [fifo]);
    assert.equal(mk.status, 0, String(mk.stderr));
    const r = runFreeze([
      "--extension",
      fx("ext-nonregular.js"),
      "--env",
      `PMB_E2E_FIFO=${fifo}`,
    ]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    const counts = ownerCounts(r.json, "fx-freeze");
    assert.equal(
      counts.syncNonRegularRead,
      1,
      `one readFileSync of a FIFO must count once: ${JSON.stringify(counts)}\n${r.md}`,
    );
    assert.equal(
      counts.bigSyncFs,
      0,
      "the FIFO read is not a size-based event",
    );
    assert.equal(counts.syncSpawn, 0);
    // the helper writer is an async subprocess; the read is the extension's
    assert.equal(counts.asyncSpawn, 1);
    const site = r.json.scenarios.fresh.candidate.callSites.find(
      (/** @type {any} */ s) => s.kind === "syncNonRegularRead",
    );
    assert.match(String(site.path), /pipe$/);
    assert.equal(site.target, "fifo");
    assert.match(String(site.callSite), /ext-nonregular\.js:\d+:\d+$/);
    // vanilla loads no extension, so the read cannot exist there
    assert.equal(
      "fx-freeze" in r.json.scenarios.fresh.vanilla.ownersByPhase.startup,
      false,
      "vanilla must not own the fixture's read",
    );
  },
);

test(
  "the FIFO read fails the gate at the hard-zero default, and --record refuses it",
  { skip, timeout: 600000 },
  () => {
    const scratch = fs.mkdtempSync(path.join(dir, "fifo-gate-"));
    const fifo = path.join(scratch, "pipe");
    const mk = spawnSync("mkfifo", [fifo]);
    assert.equal(mk.status, 0, String(mk.stderr));
    const cfg = freezeConfig("gate-nonregular.json", { scenarios: ["fresh"] });
    const r = runFreeze([
      "--extension",
      fx("ext-nonregular.js"),
      "--env",
      `PMB_E2E_FIFO=${fifo}`,
      "--config",
      cfg,
      "--record",
    ]);
    // 1 is the recording verdict: it refused a never-acceptable count and left
    // it for a human.
    assert.equal(r.status, 1, `${r.stderr}\n${r.md}`);
    assert.match(
      r.stdout,
      /Not recorded: fx-freeze\.fresh\.syncNonRegularRead = 1 — .*never-acceptable class/,
    );
    const written = JSON.parse(fs.readFileSync(cfg, "utf8"));
    assert.equal(
      written.freeze.expect?.["fx-freeze"]?.fresh?.syncNonRegularRead,
      undefined,
      "a never-acceptable count is never written",
    );
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.id === "fx-freeze.fresh.syncNonRegularRead",
    );
    assert.ok(row, JSON.stringify(r.json.gate.checks));
    assert.equal(row.measured, 1);
    assert.equal(row.expected, 0);
    assert.equal(row.status, "FAIL");
    assert.match(String(row.note), /never-acceptable class/);
    assert.match(r.md, /^## Freeze check: FAIL/);
  },
);

test(
  "a 400 ms main-thread busy loop shows up as a qualified block over the gate",
  { skip, timeout: 600000 },
  () => {
    const r = runFreeze(["--extension", fx("ext-busy.js")]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    const blocks = r.json.scenarios.fresh.candidate.blocks;
    const hit = blocks.items.find((/** @type {any} */ b) => b.ms >= 300);
    assert.ok(
      hit,
      `the fixture's 400 ms block was not recorded: ${JSON.stringify(blocks)}`,
    );
    assert.ok(
      blocks.over75 >= 1,
      `it is banded over the 75 ms gate: ${JSON.stringify(blocks)}`,
    );
    // The block is real CPU, not a descheduled process: the loop burns 400 ms
    // of the process's own CPU, which is measured directly and cannot be
    // starved away.
    assert.ok(
      hit.cpuMs !== null && hit.cpuMs >= 300,
      `the 400 ms loop's own CPU must be measured: ${JSON.stringify(hit)}`,
    );
    // Qualification is a rule, not a hope: cpu >= half the gap when no sync
    // call spans it. On a starved runner the same 400 ms of CPU can sit inside
    // a longer wall gap, and then the gap is correctly NOT qualified (that is
    // the noise filter working); assert the rule, not the runner's luck.
    assert.equal(
      hit.qualified,
      hit.cpuMs >= hit.ms * 0.5,
      `qualified must follow the CPU rule: ${JSON.stringify(hit)}`,
    );
    assert.equal(
      blocks.qualifiedOver75,
      blocks.items.filter(
        (/** @type {any} */ b) => b.ms >= 75 && b.qualified === true,
      ).length,
      "qualifiedOver75 counts exactly the qualified over-gate gaps",
    );
    // and it never counts as a subprocess or fs event
    assert.deepEqual(baseCounts(ownerCounts(r.json, "fx-freeze")), {
      syncSpawn: 0,
      asyncSpawn: 0,
      bigSyncFs: 0,
    });
  },
);

test(
  "a fixture with no offending work counts nothing",
  { skip, timeout: 600000 },
  () => {
    // The fixture writes what it read: a count of 0 is a measurement only if
    // both reads ran, and a silently failing read must not look like a clean one.
    const marker = path.join(dir, "clean-read.txt");
    // A FIFO with no writer: the plain-read fixture would hang on it, but the
    // safe pattern (`O_RDONLY|O_NONBLOCK|O_NOCTTY`, fstat, close, no read)
    // returns at once and must stay at 0.
    const fifo = path.join(dir, "clean.pipe");
    const mk = spawnSync("mkfifo", [fifo]);
    assert.equal(mk.status, 0, String(mk.stderr));
    const r = runFreeze(["--extension", fx("ext-clean.js")], {
      PMB_E2E_CLEAN_MARKER: marker,
      PMB_E2E_CLEAN_FIFO: fifo,
    });
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.ok(fs.existsSync(marker), `the clean fixture never read${r.md}`);
    const [regularBytes, nulBytes] = fs
      .readFileSync(marker, "utf8")
      .split(":")
      .map(Number);
    assert.ok(regularBytes > 0, "the regular file was read");
    assert.equal(nulBytes, 0, "/dev/null was read");
    // The fixture reads a regular file and /dev/null: exactly the reads that
    // must not count, so "0" here is a measurement, not an absence of reads.
    const counts = ownerCounts(r.json, "fx-freeze");
    assert.deepEqual(baseCounts(counts), {
      syncSpawn: 0,
      asyncSpawn: 0,
      bigSyncFs: 0,
    });
    assert.equal(counts.syncNonRegularRead ?? 0, 0, JSON.stringify(counts));
    assert.match(
      r.md,
      /No sync subprocess, synchronous non-regular fs read, async subprocess, large sync fs operation, identical rewrite, long-lived timer or pi-internal event was counted/,
    );
  },
);

test(
  "a node child of the measured pi is not probed",
  { skip, timeout: 600000 },
  () => {
    const childProbe = path.join(dir, "child-probe.json");
    const r = runFreeze(["--extension", fx("ext-child-env.js")], {
      PMB_TEST_CHILD_PROBE: childProbe,
    });
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.ok(
      fs.existsSync(childProbe),
      `the fixture never wrote its child's view: ${r.stderr}`,
    );
    const seen = JSON.parse(fs.readFileSync(childProbe, "utf8"));
    assert.deepEqual(
      seen,
      { token: false, out: false },
      "the one-shot token is gone before the child starts, so it cannot arm the probe",
    );
    // the child's spawn is still counted in the parent
    assert.equal(ownerCounts(r.json, "fx-freeze").asyncSpawn, 1);
  },
);

test(
  "the resume scenario loads a generated session and counts nothing by itself",
  { skip, timeout: 900000 },
  () => {
    const r = runFreeze([
      "--extension",
      fx("ext-clean.js"),
      "--scenarios",
      "resume",
      "--session-mb",
      "20",
    ]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.deepEqual(r.json.meta.scenarios, ["resume"]);
    const s = r.json.scenarios.resume;
    assert.ok(s, "the resume scenario ran");
    assert.ok(
      s.candidate.startupMs !== null && s.candidate.startupMs > 0,
      "pi answered get_state on a resumed session",
    );
    assert.deepEqual(
      baseCounts(s.candidate.ownersByPhase.startup["fx-freeze"]),
      { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0 },
      "a clean extension adds no sync subprocess on a 20 MB session",
    );
  },
);

test(
  "the reload scenario re-evaluates the extension inside the reload phase",
  { skip, timeout: 900000 },
  () => {
    const r = runFreeze([
      "--extension",
      fx("ext-reload-work.js"),
      "--scenarios",
      "reload",
    ]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.deepEqual(r.json.meta.scenarios, ["reload"]);
    const s = r.json.scenarios.reload;
    assert.ok(s, "the reload scenario ran");
    assert.ok(
      s.candidate.factories >= 2,
      `ctx.reload() re-ran the extension factories: ${JSON.stringify(s.candidate.factories)}`,
    );
    assert.equal(
      s.candidate.ownersByPhase.reload?.["fx-freeze"]?.moduleReEvals,
      1,
      `the factory was re-evaluated once in the reload phase: ${JSON.stringify(s.candidate.ownersByPhase)}`,
    );
    assert.equal(
      s.candidate.ownersByPhase.reload?.["fx-freeze"]?.syncSpawn,
      1,
      `the reload factory's sync spawn is charged to reload, not shutdown: ${JSON.stringify(s.candidate.ownersByPhase)}`,
    );
    assert.equal(
      s.candidate.ownersByPhase.shutdown?.["fx-freeze"]?.syncSpawn ?? 0,
      0,
      "a reload's internal session_shutdown is reload work, not shutdown work",
    );
    // the first load's spawn stayed in startup: the phases are not merged
    assert.equal(s.candidate.ownersByPhase.startup["fx-freeze"].syncSpawn, 1);
    // vanilla loads no extension, so it can never own the fixture's reload work
    // (and its reload phase need not exist at all)
    assert.equal(s.vanilla.ownersByPhase.reload?.["fx-freeze"], undefined);
  },
);

test(
  "the timer scenario fires an armed long timer and charges its work to timer",
  { skip, timeout: 900000 },
  () => {
    const r = runFreeze([
      "--extension",
      fx("ext-timer-work.js"),
      "--scenarios",
      "timer",
    ]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.deepEqual(r.json.meta.scenarios, ["timer"]);
    const s = r.json.scenarios.timer;
    assert.ok(s, "the timer scenario ran");
    const startup = s.candidate.ownersByPhase.startup["fx-freeze"];
    assert.equal(
      startup.longLivedTimers,
      1,
      `the 60 s timeout was reported armed at the startup close: ${JSON.stringify(startup)}`,
    );
    assert.equal(
      s.candidate.ownersByPhase.timer?.["fx-freeze"]?.syncSpawn,
      1,
      `the fired timer's sync spawn is charged to timer: ${JSON.stringify(s.candidate.ownersByPhase)}`,
    );
    assert.equal(
      s.candidate.ownersByPhase.startup["fx-freeze"].syncSpawn,
      0,
      "arming a timer does no sync spawn; only firing it does",
    );
  },
);

test(
  "the shutdown scenario runs session_shutdown handlers in the shutdown phase and lets pi exit",
  { skip, timeout: 900000 },
  () => {
    const r = runFreeze([
      "--extension",
      fx("ext-shutdown-work.js"),
      "--scenarios",
      "shutdown",
    ]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.deepEqual(r.json.meta.scenarios, ["shutdown"]);
    const s = r.json.scenarios.shutdown;
    assert.ok(s, "the shutdown scenario ran");
    // new_session emits one session_shutdown (reason new) and disposing pi on
    // closed stdin a second (reason quit): both are shutdown work, so two is
    // the honest count, and at least one proves the phase was open.
    assert.ok(
      (s.candidate.ownersByPhase.shutdown?.["fx-freeze"]?.syncSpawn ?? 0) >= 1,
      `the session_shutdown handler's sync spawn is charged to shutdown: ${JSON.stringify(s.candidate.ownersByPhase)}`,
    );
    assert.equal(
      s.candidate.run?.exitedDuringMeasurement,
      false,
      "the shutdown scenario ends its own process; that is not a truncated idle tail",
    );
    assert.equal(
      s.candidate.run?.code,
      0,
      "pi exits cleanly after stdin closes",
    );
    assert.ok(
      s.candidate.startupMs !== null && s.candidate.startupMs > 0,
      "pi answered get_state before the shutdown it drove",
    );
  },
);

test(
  "the turn scenario answers a prompt with the scripted provider and gates only the turn phase",
  { skip, timeout: 900000 },
  () => {
    const r = runFreeze([
      "--extension",
      fx("ext-clean.js"),
      "--scenarios",
      "turn",
    ]);
    assert.equal(r.status, 0, `${r.stderr}\n${r.md}`);
    assert.deepEqual(r.json.meta.scenarios, ["turn"]);
    const s = r.json.scenarios.turn;
    assert.ok(s, "the turn scenario ran");
    // The scripted provider's one sync spawn proves the turn phase was open
    // for the whole model request; it is the harness's work, so it attributes
    // outside the measured extension and cancels against vanilla.
    assert.ok(
      (s.candidate.ownersByPhase.turn?.node?.syncSpawn ?? 0) >= 1,
      `the turn phase counted the scripted answer: ${JSON.stringify(s.candidate.ownersByPhase)}`,
    );
    assert.equal(
      s.vanilla.ownersByPhase.turn?.node?.syncSpawn,
      s.candidate.ownersByPhase.turn?.node?.syncSpawn,
      "vanilla runs the same scripted provider",
    );
    // The extension's startup phase is untouched by the turn.
    assert.equal(s.candidate.ownersByPhase.startup["fx-freeze"].syncSpawn, 0);
    assert.match(r.md, /Phase turn, candidate \/ vanilla/);
  },
);

/** @param {string} name @param {Record<string, unknown>} freeze */
function freezeConfig(name, freeze) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify({ freeze }, null, 2)}\n`);
  return file;
}

/**
 * A run that should not fail: no FAIL row, and a verdict of PASS on a host the
 * run could judge, INCONCLUSIVE (exit 3) when it could not. A loaded box must
 * never turn a clean extension into a red build, and must never print PASS for
 * a block it could not confirm either: the two are different answers.
 * @param {any} r
 */
function expectCleanGate(r) {
  assert.equal(
    r.json.gate.checks.some((/** @type {any} */ c) => c.status === "FAIL"),
    false,
    `${r.stderr}\n${r.md}`,
  );
  assert.ok(["PASS", "INCONCLUSIVE"].includes(r.json.verdict), r.md);
  // The verdict is the run's, the row is one scenario's: a run can be
  // INCONCLUSIVE because one scenario's host could not decide while another
  // scenario's block row is a clean PASS (nothing seen out there is nothing to
  // confirm). Assert the row's own contract, never an ordering between them.
  const blocks = r.json.gate.checks.filter(
    (/** @type {any} */ c) => c.counter === "qualifiedBlocks",
  );
  assert.ok(blocks.length >= 1, r.md);
  for (const b of blocks) {
    assert.ok(["PASS", "INCONCLUSIVE"].includes(b.status), r.md);
    if (b.status === "PASS")
      assert.equal(
        b.measured,
        0,
        `a PASS row confirms nothing: ${JSON.stringify(b)}\n${r.md}`,
      );
    else assert.match(String(b.note), /quiet enough/, r.md);
  }
  assert.equal(r.status, r.json.verdict === "PASS" ? 0 : 3, r.md);
  return blocks;
}

test(
  "an undeclared syncSpawn fails the gate with exit 1",
  { skip, timeout: 600000 },
  () => {
    const cfg = freezeConfig("gate-undeclared.json", { scenarios: ["fresh"] });
    const r = runFreeze(["--extension", fx("ext-sync.ts"), "--config", cfg]);
    assert.equal(r.status, 1, `${r.stderr}\n${r.md}`);
    assert.match(r.md, /^## Freeze check: FAIL/);
    assert.equal(r.json.verdict, "FAIL");
    assert.equal(r.json.reportOnly, false);
    assert.equal(r.json.schema, "pi-memory-budget/freeze/3");
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.id === "fx-freeze.fresh.syncSpawn",
    );
    assert.ok(row, JSON.stringify(r.json.gate.checks));
    assert.equal(row.status, "FAIL");
    assert.equal(row.measured, 1);
    assert.equal(row.expected, 0);
    assert.match(String(row.note), /never-acceptable class/);
  },
);

test(
  "the same run passes once the expectation is declared",
  { skip, timeout: 600000 },
  () => {
    const cfg = freezeConfig("gate-declared.json", {
      scenarios: ["fresh"],
      expect: { "fx-freeze": { fresh: { syncSpawn: 1 } } },
    });
    const r = runFreeze(["--extension", fx("ext-sync.ts"), "--config", cfg]);
    expectCleanGate(r);
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.id === "fx-freeze.fresh.syncSpawn",
    );
    assert.equal(row.status, "PASS");
    assert.equal(row.limitSource, "expect");
  },
);

test(
  "a waiver with a reason turns that failure into WAIVED and exit 0",
  { skip, timeout: 600000 },
  () => {
    const cfg = freezeConfig("gate-waived.json", {
      scenarios: ["fresh"],
      waivers: {
        "fx-freeze.fresh.syncSpawn":
          "test: the fixture exists to violate this counter",
      },
    });
    const r = runFreeze(["--extension", fx("ext-sync.ts"), "--config", cfg]);
    assert.match(
      r.md,
      /WAIVED \(would FAIL\): test: the fixture exists to violate this counter/,
    );
    expectCleanGate(r);
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.id === "fx-freeze.fresh.syncSpawn",
    );
    assert.equal(row.status, "WAIVED");
    assert.deepEqual(r.json.gate.unusedWaivers, []);
  },
);

test(
  "--record writes the expectation that the next run passes with",
  { skip, timeout: 600000 },
  () => {
    const cfg = freezeConfig("gate-record.json", { scenarios: ["fresh"] });
    // Two runs, the CLI default: a block no sync call spans is confirmed only
    // when it repeats, and a single run cannot measure the spread of vanilla's
    // own blocks that the validity rule reads. With one run the block count is
    // legitimately unconfirmable, and `--record` says so instead of writing a
    // number it did not measure.
    const first = runFreeze([
      "--extension",
      fx("ext-async.js"),
      "--config",
      cfg,
      "--runs",
      "2",
      "--record",
    ]);
    // 0 when the host let the run judge its block count, 3 when it did not:
    // the exit code is the verdict, not the number of skipped counts. Never 1 —
    // this fixture has no never-acceptable count.
    assert.ok(
      [0, 3].includes(first.status ?? -1),
      `exit ${first.status}\n${first.stderr}\n${first.md}`,
    );
    const written = JSON.parse(fs.readFileSync(cfg, "utf8"));
    // 0 is recorded as well, so a stale maximum cannot keep the gate open. The
    // load-independent counts are always recordable; the block count is a
    // separate, scenario-level key that only a decided run writes.
    assert.deepEqual(written.freeze.expect["fx-freeze"], {
      fresh: { asyncSpawn: 1, bigSyncFs: 0 },
    });
    // The block count is scenario-level: when the run confirmed one it is the
    // only other key, and it is never written under an extension's id.
    for (const owner of Object.keys(written.freeze.expect)) {
      if (owner === "fx-freeze") continue;
      assert.equal(owner, "any", JSON.stringify(written.freeze.expect));
      assert.deepEqual(Object.keys(written.freeze.expect.any.fresh), [
        "qualifiedBlocks",
      ]);
    }
    const second = runFreeze([
      "--extension",
      fx("ext-async.js"),
      "--config",
      cfg,
    ]);
    expectCleanGate(second);
    assert.equal(
      second.json.gate.checks.find(
        (/** @type {any} */ c) => c.counter === "asyncSpawn",
      ).status,
      "PASS",
    );
  },
);

test(
  "a clean extension passes the gate on fresh and resume",
  { skip, timeout: 900000 },
  () => {
    const cfg = freezeConfig("gate-clean.json", {
      scenarios: ["fresh", "resume"],
    });
    const r = runFreeze([
      "--extension",
      fx("ext-clean.js"),
      "--config",
      cfg,
      "--scenarios",
      "fresh,resume",
      "--session-mb",
      "20",
    ]);
    expectCleanGate(r);
    assert.equal(
      r.json.gate.checks.some(
        (/** @type {any} */ c) =>
          c.owner === "pi-core" || c.owner === "unknown" || c.owner === "node",
      ),
      false,
      "pi's own counters are never charged to the extension",
    );
  },
);

test(
  "a main-thread block over the gate decides the build when the host let it, and is INCONCLUSIVE when it did not",
  { skip, timeout: 900000 },
  () => {
    // Two runs: a block no sync call spans must be seen in both before it can
    // fail a build (freeze.repeat, default 2). Outcomes, all correct:
    // - quiet host, both runs valid, block confirmed: FAIL, exit 1;
    // - loaded host (this box): no valid run or one sighting -> INCONCLUSIVE,
    //   exit 3, naming the signal;
    // - so loaded that the loop's cpu is under half its wall gap: the gap is
    //   not qualified, nothing was seen, PASS. Never a FAIL on that.
    const cfg = freezeConfig("gate-block.json", { scenarios: ["fresh"] });
    const r = runFreeze([
      "--extension",
      fx("ext-busy.js"),
      "--config",
      cfg,
      "--runs",
      "2",
    ]);
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.counter === "qualifiedBlocks",
    );
    assert.ok(row, JSON.stringify(r.json.gate.checks));
    // The validity section is in the report and the signals in the JSON: a
    // reader can check "we did not decide" instead of trusting a number.
    assert.match(r.md, /### Validity/);
    const v = r.json.validity.fresh;
    assert.ok(v, "the run records its validity signals");
    assert.equal(v.repeat, 2);
    assert.equal(v.runs.length, 2);
    for (const run of v.runs) {
      assert.deepEqual(
        run.signals.map((/** @type {any} */ s) => s.id),
        ["calibration", "vanillaBlocks", "cpuPressure", "load", "steal"],
        JSON.stringify(run),
      );
      const cal = run.signals.find(
        (/** @type {any} */ s) => s.id === "calibration",
      );
      assert.ok(
        typeof cal.value === "number",
        `the probe timed its own cpu loop: ${JSON.stringify(cal)}`,
      );
    }
    if (row.status === "FAIL") {
      assert.equal(r.status, 1, r.md);
      assert.ok(row.measured >= 1, `measured ${row.measured}\n${r.md}`);
      assert.equal(v.decides, true, "a FAIL needs valid runs behind it");
    } else if (row.status === "INCONCLUSIVE") {
      assert.equal(r.status, 3, r.md);
      assert.match(String(row.note), /quiet enough/);
    } else {
      // PASS means nothing was confirmed, in either direction: a single
      // sighting in a quiet run is exactly the hiccup freeze.repeat absorbs,
      // so asserting "no run was valid" here would contradict the repeat rule.
      assert.equal(row.status, "PASS", r.md);
      assert.equal(row.measured, 0, r.md);
      assert.equal(r.status, 0, r.md);
      assert.match(
        r.md,
        /The block row is PASS \(nothing to confirm\)/,
        `the report must say which row it is reporting, not a second opinion:\n${r.md}`,
      );
    }
  },
);

test(
  "a sync call spanning the gap fails the block gate on any host",
  { skip, timeout: 900000 },
  () => {
    // Deterministic shape: execFileSync("sleep", ["0.4"]) blocks the main
    // thread for 400 ms, and the probe records the gap as spanned by that call.
    // A spanned block needs no quiet host and no repeat, so this FAILs even on
    // this loaded box (where the busy-loop fixture can only be INCONCLUSIVE).
    const cfg = freezeConfig("gate-sync-block.json", {
      scenarios: ["fresh"],
      expect: { "fx-freeze": { fresh: { syncSpawn: 1 } } },
    });
    const r = runFreeze([
      "--extension",
      fx("ext-sync-block.js"),
      "--config",
      cfg,
    ]);
    assert.equal(r.status, 1, `${r.stderr}\n${r.md}`);
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.counter === "qualifiedBlocks",
    );
    assert.equal(row?.measured, 1, r.md);
    assert.equal(row?.status, "FAIL", r.md);
    // The evidence is the call, not the sampled gap: on a descheduled host the
    // gap a tick happens to catch can be a different, longer one.
    const sync = r.json.scenarios.fresh.candidate.callSites.find(
      (/** @type {any} */ s) => s.kind === "syncSpawn" && s.maxMs >= 300,
    );
    assert.ok(
      sync,
      `the 400 ms sync call was not recorded: ${JSON.stringify(r.json.scenarios.fresh.candidate.callSites)}`,
    );
    assert.ok(
      r.json.scenarios.fresh.candidate.blocks.byPhase.startup
        .qualifiedSpanning >= 1,
      JSON.stringify(r.json.scenarios.fresh.candidate.blocks),
    );
  },
);

test(
  "a clean extension is never failed by a loaded host's own blocks",
  { skip, timeout: 900000 },
  () => {
    // On a loaded box pi's own startup blocks, so the candidate-minus-vanilla
    // delta can be non-zero with nothing in the extension. The rule: nothing
    // confirmed means nothing to fail; the verdict is PASS or INCONCLUSIVE
    // (the host could not decide), never FAIL and never exit 1.
    const cfg = freezeConfig("gate-clean.json", { scenarios: ["fresh"] });
    const r = runFreeze(["--extension", fx("ext-clean.js"), "--config", cfg]);
    const row = r.json.gate.checks.find(
      (/** @type {any} */ c) => c.counter === "qualifiedBlocks",
    );
    assert.equal(row?.measured, 0, `nothing is confirmed\n${r.md}`);
    assert.notEqual(row?.status, "FAIL", r.md);
    assert.notEqual(r.status, 1, r.md);
    assert.ok([0, 3].includes(r.status ?? -1), `exit ${r.status}\n${r.md}`);
    assert.equal(
      r.json.gate.checks.some((/** @type {any} */ c) => c.status === "FAIL"),
      false,
      r.md,
    );
  },
);

test("no pi process is left behind by a freeze run", { skip }, () => {
  const ps = spawnSync("ps", ["-A", "-o", "args="], {
    encoding: "utf8",
  }).stdout;
  assert.equal(
    ps.split("\n").some((l) => l.includes(root) && l.includes("--mode rpc")),
    false,
    "orphan pi process",
  );
});
