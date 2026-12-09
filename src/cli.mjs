#!/usr/bin/env node
// pi-memory-budget CLI entry point.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseFixtureArgs,
  parseFreezeArgs,
  parseRunArgs,
  USAGE,
  UsageError,
} from "./args.mjs";
import { resolveOptions } from "./config.mjs";
import { writeFixture } from "./fixture.mjs";
import {
  evaluateFreeze,
  FREEZE_DEFAULT_REPEAT,
  FREEZE_DEFAULT_THRESHOLDS,
  recordFreeze,
  resolveFreezeConfig,
} from "./freeze-budget.mjs";
import { runFreeze } from "./freeze-orchestrate.mjs";
import { renderFreezeJson, renderFreezeMarkdown } from "./freeze-report.mjs";
import { FREEZE_VALIDITY_DEFAULTS } from "./freeze-validity.mjs";
import { runBudget } from "./orchestrate.mjs";
import { renderJson, renderMarkdown } from "./report.mjs";
import { installCleanupHooks } from "./runner.mjs";

/**
 * @param {string[]} argv process arguments without node and script
 * @returns {Promise<number>} exit code
 */
export async function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
      process.stdout.write(USAGE);
      return cmd ? 0 : 2;
    }
    if (cmd === "--version" || cmd === "-v") {
      const pkg = JSON.parse(
        fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      );
      process.stdout.write(`${pkg.version}\n`);
      return 0;
    }
    if (cmd === "fixture") {
      const a = parseFixtureArgs(rest);
      if (a.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
      const st = writeFixture(a.out, {
        mb: a.mb,
        seed: a.seed,
        shape: a.shape,
        cwd: a.cwd,
      });
      process.stdout.write(
        `${a.out}: ${(st.bytes / 1048576).toFixed(1)} MiB, ${st.entries} entries, ${st.branches} branch points, shape ${st.shape}, active branch ${(st.activeBranchBytes / 1048576).toFixed(2)} MiB of ${(st.bytes / 1048576).toFixed(2)} MiB (${(st.activeBranchRatio * 100).toFixed(1)}%)\n`,
      );
      return 0;
    }
    if (cmd === "freeze") {
      const a = parseFreezeArgs(rest);
      if (a.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      installCleanupHooks();
      // The freeze run reads the same budget.json (extensions, cwd, env, setup,
      // pi, session size) but has its own run count: counts are deterministic.
      const o = resolveOptions(
        {
          extensions: a.extensions,
          baselineExtensions: [],
          config: a.config,
          cwd: a.cwd,
          env: a.env,
          runs: a.runs,
          warmup: a.warmup,
          window: undefined,
          steadySeconds: undefined,
          settleMax: undefined,
          settleMin: undefined,
          sessionMb: a.sessionMb,
          cases: undefined,
          seed: a.seed,
          shape: a.shape,
          pi: a.pi,
          baselinePi: undefined,
          candidatePi: undefined,
          piArgs: a.piArgs,
          report: a.report,
          json: a.json,
          fixturesDir: a.fixturesDir,
          noGc: true,
          quiet: a.quiet,
        },
        os.tmpdir(),
        // Two runs by default: a block no sync call spans is confirmed only
        // when it repeats (freeze.repeat, default 2), so one run could never
        // fail on one and would answer INCONCLUSIVE for any block at all.
        // One discarded candidate run per scenario before the measured ones: on a
        // fresh checkout the first load of the extension graph pays jiti's cold
        // transpile, which lands in the one signal the freeze run reads from
        // wall time (blocks and the probe's calibration), once per machine.
        { runs: 2, warmup: 1 },
      );
      fs.mkdirSync(o.fixturesDir, { recursive: true });
      const log = a.quiet
        ? () => {}
        : (/** @type {string} */ m) =>
            process.stderr.write(`[pi-memory-budget freeze] ${m}\n`);
      // The freeze section owns its thresholds (the block gate and the fs size).
      // Without a section the run stays report-only, exactly as in step 1.
      const gate = o.freeze
        ? resolveFreezeConfig(o.freeze, { scenarios: a.scenarios })
        : null;
      // An explicit --scenarios narrows what is RUN and therefore what is
      // judged: evaluating a scenario the command line excluded would emit an
      // INCONCLUSIVE row for it and exit 3, every time, for a config that
      // declares more than this job runs.
      if (gate && a.scenariosGiven) gate.scenarios = [...a.scenarios];
      const blockMs =
        gate?.thresholds.blockMs ?? FREEZE_DEFAULT_THRESHOLDS.blockMs;
      const repeat = gate?.repeat ?? FREEZE_DEFAULT_REPEAT;
      const validity = gate?.validity ?? FREEZE_VALIDITY_DEFAULTS;
      const bigFsKb =
        a.bigFsKb ??
        gate?.thresholds.bigSyncFsKb ??
        FREEZE_DEFAULT_THRESHOLDS.bigSyncFsKb;
      if (o.runs < repeat)
        log(
          `warning: ${o.runs} run(s) but freeze.repeat is ${repeat}: a block no sync call spans can never be confirmed and will answer INCONCLUSIVE (exit 3). Raise --runs to ${repeat}.`,
        );
      const result = await runFreeze(
        {
          extensions: o.extensions,
          cwd: o.cwd,
          env: o.env,
          // freezeSetup, never the memory run's setup: the same key would
          // otherwise drive both subcommands' "fresh"
          setup: o.freezeSetup,
          // An explicit --scenarios wins over freeze.scenarios: the person at
          // the terminal asked for those, and a gate that silently ran a
          // different set would make its exit code hard to trust.
          scenarios:
            /** @type {import("./freeze-scenarios.mjs").FreezeScenario[]} */ (
              a.scenariosGiven ? a.scenarios : (gate?.scenarios ?? a.scenarios)
            ),
          profile: a.profile,
          profileDir: a.profileDir,
          runs: o.runs,
          warmup: o.warmup,
          sessionMb: o.sessionMb,
          seed: o.seed,
          shape: o.shape,
          pi: o.pi,
          piArgs: o.piArgs,
          fixturesDir: o.fixturesDir,
          idleMs: a.idleMs,
          bigFsKb,
          sampleMs: a.sampleMs,
          blockMs,
          repeat,
          validity,
        },
        { log },
      );
      const evaluation = gate ? evaluateFreeze(result, gate) : null;
      if (gate) result.meta.thresholds = gate.thresholds;
      const md = renderFreezeMarkdown({ result, gate, evaluation });
      if (a.report) {
        fs.mkdirSync(path.dirname(path.resolve(a.report)), { recursive: true });
        fs.writeFileSync(a.report, md);
      }
      if (a.json) {
        fs.mkdirSync(path.dirname(path.resolve(a.json)), { recursive: true });
        fs.writeFileSync(
          a.json,
          `${JSON.stringify(renderFreezeJson({ result, gate, evaluation }), null, 2)}\n`,
        );
      }
      process.stdout.write(md);
      if (a.record) {
        if (!gate || !o.configPath)
          throw new UsageError(
            '--record needs a config file with a "freeze" section: pass --config <budget.json>',
          );
        const rec = recordFreeze(o.configPath, o.rawConfig, result, gate);
        process.stdout.write(
          `\nRecorded ${rec.recorded.length} expectation(s) in ${rec.file}${rec.recorded.length ? `:\n${rec.recorded.map((r) => `  ${r}`).join("\n")}` : ""}\n`,
        );
        for (const s of rec.skipped)
          process.stdout.write(
            `Not recorded: ${s.id} = ${s.measured} — ${s.why}\n`,
          );
        // The exit code is about the recording, not about the run's verdict:
        // the counters that are undeclared on a first run are exactly the ones
        // --record exists to write, so a PASS/FAIL verdict here would be
        // circular. 1 means a human must act (a never-acceptable count the run
        // measured, which --record refuses to declare), 3 means the host could
        // not measure something (a block to confirm on a quiet machine), 0 means
        // everything it tried to record it recorded.
        const fatal = rec.skipped.filter((s) => s.fatal).length;
        if (rec.skipped.length)
          process.stdout.write(
            `\n${rec.skipped.length} count(s) were not recorded${fatal ? `, ${fatal} of them never-acceptable and left for a human` : ""}.\n`,
          );
        if (fatal) return 1;
        return rec.skipped.length ? 3 : 0;
      }
      if (!evaluation) return 0; // report-only: no freeze section
      // 1 a counter FAILs its maximum; 3 no FAIL but a counter could not be
      // measured (an unclosed startup phase); 0 pass or waived. A probe that
      // did not load throws above and exits 2.
      if (evaluation.checks.some((c) => c.status === "FAIL")) return 1;
      return evaluation.verdict === "INCONCLUSIVE" ? 3 : 0;
    }
    if (cmd === "run") {
      const a = parseRunArgs(rest);
      if (a.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      installCleanupHooks();
      const o = resolveOptions(a, os.tmpdir());
      fs.mkdirSync(o.fixturesDir, { recursive: true });
      const log = a.quiet
        ? () => {}
        : (/** @type {string} */ m) =>
            process.stderr.write(`[pi-memory-budget] ${m}\n`);
      const { measurements, result, meta } = await runBudget(o, { log });
      const input = { result, budgets: o.budgets, waivers: o.waivers, meta };
      const md = renderMarkdown(input);
      if (a.report) {
        fs.mkdirSync(path.dirname(path.resolve(a.report)), { recursive: true });
        fs.writeFileSync(a.report, md);
      }
      if (a.json) {
        fs.mkdirSync(path.dirname(path.resolve(a.json)), { recursive: true });
        fs.writeFileSync(
          a.json,
          `${JSON.stringify(renderJson({ ...input, measurements }), null, 2)}\n`,
        );
      }
      process.stdout.write(md);
      // 1 a budget FAILs; 3 no FAIL but an INCONCLUSIVE check (noisy baseline,
      // unobserved release): a distinct non-zero so CI can tell them apart.
      // Where the platform cannot compute the deduplicated metric (no smaps on
      // macOS) no check decides anything: the report says REPORT-ONLY and the
      // exit code stays 0, INCONCLUSIVE included — there is no verdict to be
      // unsure about, and the gate is the Linux run. A run that could not be
      // measured at all throws above and still exits 2.
      if (result.checks.some((c) => c.status === "FAIL")) return 1;
      if (result.reportOnly) return 0;
      return result.ok ? 0 : 3;
    }
    throw new UsageError(`unknown command "${cmd}"\n\n${USAGE}`);
  } catch (e) {
    process.stderr.write(
      `pi-memory-budget: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return 2;
  }
}

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Run only when executed as a script (also through the node_modules/.bin symlink).
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
