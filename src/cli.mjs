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
import { runFreeze } from "./freeze-orchestrate.mjs";
import { renderFreezeJson, renderFreezeMarkdown } from "./freeze-report.mjs";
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
        { runs: 1 },
      );
      fs.mkdirSync(o.fixturesDir, { recursive: true });
      const log = a.quiet
        ? () => {}
        : (/** @type {string} */ m) =>
            process.stderr.write(`[pi-memory-budget freeze] ${m}\n`);
      const result = await runFreeze(
        {
          extensions: o.extensions,
          cwd: o.cwd,
          env: o.env,
          // freezeSetup, never the memory run's setup: the same key would
          // otherwise drive both subcommands' "fresh"
          setup: o.freezeSetup,
          scenarios: a.scenarios,
          runs: o.runs,
          sessionMb: o.sessionMb,
          seed: o.seed,
          shape: o.shape,
          pi: o.pi,
          piArgs: o.piArgs,
          fixturesDir: o.fixturesDir,
          idleMs: a.idleMs,
          bigFsKb: a.bigFsKb,
          sampleMs: a.sampleMs,
        },
        { log },
      );
      const md = renderFreezeMarkdown({ result });
      if (a.report) {
        fs.mkdirSync(path.dirname(path.resolve(a.report)), { recursive: true });
        fs.writeFileSync(a.report, md);
      }
      if (a.json) {
        fs.mkdirSync(path.dirname(path.resolve(a.json)), { recursive: true });
        fs.writeFileSync(
          a.json,
          `${JSON.stringify(renderFreezeJson({ result }), null, 2)}\n`,
        );
      }
      process.stdout.write(md);
      // Report-only: counts decide nothing in this step, so a run that measured
      // everything exits 0 even with nonzero counts. A probe that did not load
      // throws above and exits 2.
      return 0;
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
