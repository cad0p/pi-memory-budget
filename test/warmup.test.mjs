// Unit tests for --warmup (issue #35): the discarded candidate runs that come
// before the measured ones. No pi is started here: the orchestrators take
// injectable measures, and the "pi" is a stub that answers --version and
// --help so the flag probe costs nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseFreezeArgs, parseRunArgs, UsageError } from "../src/args.mjs";
import { loadConfigFile, resolveOptions } from "../src/config.mjs";
import { runFreeze } from "../src/freeze-orchestrate.mjs";
import { runBudget } from "../src/orchestrate.mjs";
import { fakeRun } from "./helpers.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-warmup-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

// A pi stand-in for the probes: a version, a help text with every isolation
// flag, and nothing else (the runs themselves are injected).
const piStub = path.join(dir, "pi-stub.mjs");
fs.writeFileSync(
  piStub,
  [
    `import { ISOLATION_FLAGS } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../src/pi.mjs", import.meta.url))).href)};`,
    "const argv = process.argv.slice(2);",
    "if (argv.includes('--version')) { process.stdout.write('9.9.9\\n'); process.exit(0); }",
    "if (argv.includes('--help')) {",
    "  const lines = ISOLATION_FLAGS.map((f) => '  ' + f.flag + '   disable it');",
    "  process.stdout.write(lines.join('\\n') + '\\n');",
    "  process.exit(0);",
    "}",
    "process.exit(0);",
    "",
  ].join("\n"),
);
const pi = `${process.execPath} ${piStub}`;

/**
 * One freeze run's worth of probe events: a live pi that reached idle.
 * @param {Partial<import("../src/freeze-runner.mjs").FreezeRun>} [over]
 * @returns {import("../src/freeze-runner.mjs").FreezeRun}
 */
function freezeRun(over = {}) {
  return {
    events: [
      /** @type {import("../src/freeze-runner.mjs").FreezeEvent} */ ({
        kind: "ready",
        t: 0,
        phase: "startup",
        pid: 4242,
      }),
      /** @type {import("../src/freeze-runner.mjs").FreezeEvent} */ ({
        kind: "phase",
        t: 120,
        phase: "startup",
        to: "idle",
        startupMs: 120,
      }),
    ],
    stderrTail: "",
    readyMs: 120,
    exitT: null,
    exitCode: null,
    exitSignal: null,
    exitedDuringMeasurement: false,
    pid: 4242,
    probed: true,
    pressure: null,
    outFile: path.join(dir, "events.jsonl"),
    profileFile: null,
    ...over,
  };
}

/** @param {Partial<Parameters<typeof runFreeze>[0]>} [over] */
function freezeOptions(over = {}) {
  return {
    extensions: [path.join(dir, "ext.ts")],
    cwd: dir,
    env: {},
    setup: {},
    scenarios: /** @type {any} */ (["fresh"]),
    runs: 1,
    warmup: 0,
    sessionMb: 1,
    seed: 1,
    shape: /** @type {any} */ ("default"),
    pi,
    piArgs: [],
    fixturesDir: path.join(dir, "fixtures-freeze"),
    idleMs: 1,
    bigFsKb: 256,
    sampleMs: 10,
    ...over,
  };
}

test("--warmup parses for both subcommands and rejects a negative or fractional value", () => {
  assert.equal(parseFreezeArgs(["--warmup", "2"]).warmup, 2);
  assert.equal(parseFreezeArgs(["--warmup", "0"]).warmup, 0);
  assert.equal(
    parseFreezeArgs([]).warmup,
    undefined,
    "not set here: the CLI default is 1",
  );
  assert.equal(parseRunArgs(["--warmup", "3"]).warmup, 3);
  assert.equal(
    parseRunArgs([]).warmup,
    undefined,
    "not set here: the CLI default is 0",
  );
  for (const bad of ["-1", "1.5", "x"]) {
    assert.throws(
      () => parseFreezeArgs(["--warmup", bad]),
      (/** @type {Error} */ e) =>
        e instanceof UsageError && /--warmup/.test(e.message),
    );
  }
});

test("warmup: CLI overrides the config, which overrides the subcommand's default", () => {
  const cfg = path.join(dir, "budget-warmup.json");
  fs.writeFileSync(cfg, JSON.stringify({ extensions: ["e.ts"], warmup: 2 }));
  const fromConfig = resolveOptions(
    parseRunArgs(["--extension", "e.ts", "--config", cfg]),
    dir,
  );
  assert.equal(fromConfig.warmup, 2);
  const fromCli = resolveOptions(
    parseRunArgs(["--extension", "e.ts", "--config", cfg, "--warmup", "0"]),
    dir,
  );
  assert.equal(fromCli.warmup, 0);
  // The freeze CLI's own default is 1, the memory run's is 0: the same key, a
  // per-subcommand default, exactly like runs.
  const noConfig = path.join(dir, "budget-empty.json");
  fs.writeFileSync(noConfig, JSON.stringify({ extensions: ["e.ts"] }));
  assert.equal(
    resolveOptions(
      parseRunArgs(["--extension", "e.ts", "--config", noConfig]),
      dir,
      { warmup: 1 },
    ).warmup,
    1,
  );
  assert.equal(
    resolveOptions(
      parseRunArgs(["--extension", "e.ts", "--config", noConfig]),
      dir,
    ).warmup,
    0,
  );
});

test("warmup in budget.json must be a non-negative integer", () => {
  for (const bad of [-1, 1.5, "2", null]) {
    const file = path.join(dir, `bad-warmup-${String(bad)}.json`);
    fs.writeFileSync(file, JSON.stringify({ warmup: bad }));
    assert.throws(
      () => loadConfigFile(file),
      (/** @type {Error} */ e) =>
        /"warmup" must be an integer >= 0/.test(e.message),
    );
  }
});

test("freeze: the warm-up runs first, per scenario, and never reaches the counts", async () => {
  /** @type {string[]} */
  const calls = [];
  const result = await runFreeze(freezeOptions({ warmup: 2 }), {
    measure: async (spec) => {
      calls.push(
        `${spec.scenario}:${spec.extensions.length ? "candidate" : "vanilla"}`,
      );
      return freezeRun();
    },
  });
  assert.deepEqual(calls, [
    "fresh:candidate",
    "fresh:candidate",
    "fresh:vanilla",
    "fresh:candidate",
  ]);
  // One measured run per configuration: the two discarded ones are not there.
  assert.equal(result.scenarios.fresh.runs.candidate.length, 1);
  assert.equal(result.scenarios.fresh.runs.vanilla.length, 1);
  const warmup = /** @type {any} */ (result.meta.warmup);
  assert.equal(warmup.count, 2);
  assert.deepEqual(warmup.configs, ["candidate"]);
  assert.equal(warmup.runs.length, 2);
  for (const w of warmup.runs) {
    assert.equal(w.scenario, "fresh");
    assert.equal(w.config, "candidate");
    assert.equal(w.exitCode, null);
    assert.ok(w.durationMs >= 0);
  }
  assert.equal(warmup.jitiFsCache, "false", "the runner's forced default");
  assert.equal(
    /** @type {any} */ (result.meta).runs,
    1,
    "runs still counts only the measured ones",
  );
});

test("freeze: --warmup 0 runs nothing extra, and the meta says so", async () => {
  /** @type {string[]} */
  const calls = [];
  const result = await runFreeze(freezeOptions({ warmup: 0 }), {
    measure: async (spec) => {
      calls.push(spec.extensions.length ? "candidate" : "vanilla");
      return freezeRun();
    },
  });
  assert.deepEqual(calls, ["vanilla", "candidate"]);
  assert.equal(/** @type {any} */ (result.meta.warmup).count, 0);
  assert.deepEqual(/** @type {any} */ (result.meta.warmup).runs, []);
});

test("freeze: the meta records jiti's cache state, because it decides what a warm-up can warm", async () => {
  const result = await runFreeze(
    freezeOptions({ warmup: 1, env: { JITI_FS_CACHE: "1" } }),
    { measure: async () => freezeRun() },
  );
  assert.equal(/** @type {any} */ (result.meta.warmup).jitiFsCache, "1");
});

test("freeze: a warm-up that throws, dies or never loads the probe is a hard error", async () => {
  let n = 0;
  await assert.rejects(
    runFreeze(freezeOptions({ warmup: 1 }), {
      measure: async () => {
        n++;
        throw new Error("pi exited (code 1) 20 ms after spawn");
      },
    }),
    /the warm-up run 1\/1 of fresh failed: pi exited \(code 1\)/,
  );
  assert.equal(n, 1, "no measured run after a failed warm-up");

  await assert.rejects(
    runFreeze(freezeOptions({ warmup: 1 }), {
      measure: async () =>
        freezeRun({
          exitedDuringMeasurement: true,
          exitT: 0.2,
          exitCode: 7,
          stderrTail: "boom",
        }),
    }),
    /the warm-up run 1\/1 of fresh did not measure a live pi \(code 7, signal null\)[\s\S]*boom/,
  );

  await assert.rejects(
    runFreeze(freezeOptions({ warmup: 1 }), {
      measure: async () => freezeRun({ events: [], probed: false }),
    }),
    /the probe never loaded/,
  );
});

test("memory run: the warm-up is one discarded candidate run per case, default 0", async () => {
  /** @type {string[]} */
  const calls = [];
  const o = resolveOptions(
    parseRunArgs([
      "--extension",
      path.join(dir, "cand.ts"),
      "--runs",
      "1",
      "--cases",
      "fresh",
      "--warmup",
      "1",
      "--pi",
      pi,
      "--fixtures-dir",
      path.join(dir, "fixtures-run"),
      "--cwd",
      dir,
      "--window",
      "1",
    ]),
    dir,
  );
  const { measurements, meta } = await runBudget(o, {
    measure: async (spec) => {
      calls.push(spec.extensions.length ? "candidate" : "vanilla");
      return fakeRun(() => 150);
    },
  });
  assert.deepEqual(calls, ["candidate", "vanilla", "candidate"]);
  assert.equal(measurements.fresh.candidate.length, 1);
  const warmup = /** @type {any} */ (meta.warmup);
  assert.equal(warmup.count, 1);
  assert.equal(warmup.runs.length, 1);
  assert.equal(warmup.runs[0].case, "fresh");
  assert.equal(warmup.runs[0].config, "candidate");
  assert.ok(warmup.runs[0].durationMs >= 0);

  // Without the flag the memory run warms nothing up: a warm-up there costs a
  // whole window and steady RSS is measured after a forced-GC settle.
  /** @type {string[]} */
  const calm = [];
  const plain = resolveOptions(
    parseRunArgs([
      "--extension",
      path.join(dir, "cand.ts"),
      "--runs",
      "1",
      "--cases",
      "fresh",
      "--pi",
      pi,
      "--fixtures-dir",
      path.join(dir, "fixtures-run2"),
      "--cwd",
      dir,
      "--window",
      "1",
    ]),
    dir,
  );
  const out = await runBudget(plain, {
    measure: async (spec) => {
      calm.push(spec.extensions.length ? "candidate" : "vanilla");
      return fakeRun(() => 150);
    },
  });
  assert.deepEqual(calm, ["vanilla", "candidate"]);
  assert.equal(/** @type {any} */ (out.meta.warmup).count, 0);
});

test("memory run: a warm-up that fails or exits early aborts the run", async () => {
  const o = resolveOptions(
    parseRunArgs([
      "--extension",
      path.join(dir, "cand.ts"),
      "--runs",
      "1",
      "--cases",
      "fresh",
      "--warmup",
      "1",
      "--pi",
      pi,
      "--fixtures-dir",
      path.join(dir, "fixtures-run3"),
      "--cwd",
      dir,
      "--window",
      "1",
    ]),
    dir,
  );
  await assert.rejects(
    runBudget(o, {
      measure: async () => {
        throw new Error("pi produced no RSS samples: boom");
      },
    }),
    /the warm-up run 1\/1 of fresh failed: pi produced no RSS samples/,
  );
  await assert.rejects(
    runBudget(o, {
      measure: async () => fakeRun(() => 150, { exitT: 2 }),
    }),
    /the warm-up run 1\/1 of fresh ended before its window did/,
  );
});
