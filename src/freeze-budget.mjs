// The freeze gate: budget.json's `freeze` section, evaluation, waivers and
// --record. Pure: it reads a measured result and a config, never a process.
//
// A freeze check is a maximum on a count of an event class in a scenario,
// candidate minus vanilla, attributed to an owner. Counts do not move with
// machine load, which is what makes them gate-able. See the approved plan
// open-source/github/pi-memory-budget/plans/2026-12-03-deterministic-freeze-checks.

import fs from "node:fs";
import { UsageError } from "./args.mjs";
import { NON_EXTENSION_OWNERS } from "./freeze.mjs";
import { FREEZE_SCENARIOS, isFreezeScenario } from "./freeze-scenarios.mjs";

/** Counters a freeze budget may name. */
export const FREEZE_GATE_COUNTERS = Object.freeze([
  "syncSpawn",
  "asyncSpawn",
  "bigSyncFs",
  "qualifiedBlocks",
]);

/**
 * Counters measured and printed but not gating yet. `qualifiedBlocks` is
 * near-deterministic only with the confirm-by-repeat rule (min of 2 runs, step
 * 3 of the approved plan): on a loaded box a clean extension's startup blocks
 * move between runs by more than the count does, so a gate on one run would
 * fail on scheduler noise. The threshold (75 ms) is already the owner-approved
 * one and is applied here; only "does it decide the build" waits.
 */
export const FREEZE_ADVISORY_COUNTERS = Object.freeze(["qualifiedBlocks"]);

/** The never-acceptable classes: 0 unless the extension declares otherwise. */
export const FREEZE_DEFAULT_LIMITS = Object.freeze({
  syncSpawn: 0,
  qualifiedBlocks: 0,
});

/** Thresholds the probe's recorded numbers are judged against. */
export const FREEZE_DEFAULT_THRESHOLDS = Object.freeze({
  blockMs: 75,
  bigSyncFsKb: 256,
});

/** Owner of a scenario-level counter (blocks have no reliable single owner). */
export const ANY_OWNER = "any";

const KNOWN_SECTIONS = new Set([
  "scenarios",
  "defaults",
  "expect",
  "thresholds",
  "waivers",
]);

/** @typedef {import("./freeze.mjs").Counts & { qualifiedBlocks: number }} GateCounts */
/**
 * @typedef {object} FreezeConfig
 * @property {string[]} scenarios
 * @property {Record<string, number>} defaults
 * @property {Record<string, Record<string, Record<string, number>>>} expect extension -> scenario -> counter -> maximum
 * @property {{ blockMs: number, bigSyncFsKb: number }} thresholds
 * @property {Record<string, string>} waivers "<ext>.<scenario>.<counter>" -> reason
 */
/**
 * @typedef {object} GateCheck
 * @property {string} id "<owner>.<scenario>.<counter>"
 * @property {string} owner
 * @property {string} scenario
 * @property {string} counter
 * @property {number} measured
 * @property {number | undefined} expected
 * @property {"default" | "expect" | "none"} limitSource
 * @property {"PASS" | "FAIL" | "WAIVED" | "INCONCLUSIVE" | "ADVISORY"} status
 * @property {string} [reason] waiver reason
 * @property {string} [note]
 * @property {boolean} [unusedWaiver]
 */

/**
 * A nested object key, created when it is missing: `recordFreeze` must not lose
 * keys it does not own, and must not crash on a config that has no section yet.
 * @param {Record<string, any>} obj
 * @param {string} key
 * @returns {Record<string, any>}
 */
function child(obj, key) {
  const v = obj[key];
  if (v && typeof v === "object" && !Array.isArray(v)) return v;
  const created = {};
  obj[key] = created;
  return created;
}

/** The extension roots a run attributed to, as { id, root } pairs.
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @returns {{ id: string, root: string }[]}
 */
function ownersOf(result) {
  const meta = /** @type {{ owners?: { id: string, root: string }[] }} */ (
    /** @type {unknown} */ (result.meta)
  );
  return meta.owners ?? [];
}

/** @param {unknown} v @returns {boolean} */
function isObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** @param {unknown} v @param {string} what @returns {number} */
function count(v, what) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0)
    throw new UsageError(
      `${what} must be a non-negative integer, got ${JSON.stringify(v)}`,
    );
  return v;
}

/**
 * Validates the `freeze` section of a config file and fills the defaults.
 * Every key is checked, because a typo in a budget key is a gate that silently
 * does nothing — the one failure mode a budget must not have.
 * @param {unknown} raw
 * @param {{ scenarios: string[] }} opts
 * @returns {FreezeConfig}
 */
export function resolveFreezeConfig(raw, opts) {
  if (!isObject(raw))
    throw new UsageError('"freeze" must be an object (see the README)');
  const cfg = /** @type {Record<string, any>} */ (raw);
  for (const k of Object.keys(cfg)) {
    if (!KNOWN_SECTIONS.has(k))
      throw new UsageError(
        `freeze: unknown key "${k}" (known: ${[...KNOWN_SECTIONS].join(", ")})`,
      );
  }
  /** @type {string[]} */
  let scenarios = opts.scenarios;
  if (cfg.scenarios !== undefined) {
    if (!Array.isArray(cfg.scenarios) || cfg.scenarios.length === 0)
      throw new UsageError("freeze.scenarios must be a non-empty array");
    const bad = cfg.scenarios.filter((s) => !isFreezeScenario(s));
    if (bad.length)
      throw new UsageError(
        `freeze.scenarios: unknown scenario(s) ${bad.join(", ")} (known: ${FREEZE_SCENARIOS.join(", ")})`,
      );
    scenarios = /** @type {string[]} */ (cfg.scenarios);
  }
  /** @type {Record<string, number>} */
  const defaults = { ...FREEZE_DEFAULT_LIMITS };
  if (cfg.defaults !== undefined) {
    if (!isObject(cfg.defaults))
      throw new UsageError("freeze.defaults must be an object");
    for (const [k, v] of Object.entries(cfg.defaults)) {
      if (!FREEZE_GATE_COUNTERS.includes(k))
        throw new UsageError(
          `freeze.defaults: unknown counter "${k}" (known: ${FREEZE_GATE_COUNTERS.join(", ")})`,
        );
      const value = count(v, `freeze.defaults.${k}`);
      const fixed = /** @type {Record<string, number>} */ (
        FREEZE_DEFAULT_LIMITS
      )[k];
      if (fixed !== undefined && value !== 0)
        throw new UsageError(
          `freeze.defaults.${k}: this is a never-acceptable class and its default stays ${fixed}; declare a per-extension maximum in freeze.expect.<extension>.<scenario>.${k}, or waive a result, so the exception is visible where it applies`,
        );
      defaults[k] = value;
    }
  }
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const expect = {};
  if (cfg.expect !== undefined) {
    if (!isObject(cfg.expect))
      throw new UsageError("freeze.expect must be an object");
    for (const [ext, byScenario] of Object.entries(cfg.expect)) {
      if (!isObject(byScenario))
        throw new UsageError(`freeze.expect.${ext} must be an object`);
      /** @type {Record<string, Record<string, number>>} */
      const perScenario = {};
      for (const [scenario, byCounter] of Object.entries(byScenario)) {
        if (!isFreezeScenario(scenario))
          throw new UsageError(
            `freeze.expect.${ext}: unknown scenario "${scenario}" (known: ${FREEZE_SCENARIOS.join(", ")})`,
          );
        if (!isObject(byCounter))
          throw new UsageError(
            `freeze.expect.${ext}.${scenario} must be an object`,
          );
        /** @type {Record<string, number>} */
        const perCounter = {};
        for (const [counter, value] of Object.entries(byCounter)) {
          if (!FREEZE_GATE_COUNTERS.includes(counter))
            throw new UsageError(
              `freeze.expect.${ext}.${scenario}: unknown counter "${counter}" (known: ${FREEZE_GATE_COUNTERS.join(", ")})`,
            );
          const valid =
            counter === "qualifiedBlocks"
              ? ext === ANY_OWNER
              : ext !== ANY_OWNER;
          if (!valid)
            throw new UsageError(
              counter === "qualifiedBlocks"
                ? `freeze.expect.${ext}.${scenario}.qualifiedBlocks: blocks are a scenario-level counter, key it under "${ANY_OWNER}" (${ANY_OWNER}.${scenario}.qualifiedBlocks)`
                : `freeze.expect.${ext}.${scenario}.${counter}: per-owner counters cannot be keyed under "${ANY_OWNER}"; name the extension id`,
            );
          perCounter[counter] = count(
            value,
            `freeze.expect.${ext}.${scenario}.${counter}`,
          );
        }
        perScenario[scenario] = perCounter;
      }
      expect[ext] = perScenario;
    }
  }
  /** @type {{ blockMs: number, bigSyncFsKb: number }} */
  const thresholds = { ...FREEZE_DEFAULT_THRESHOLDS };
  if (cfg.thresholds !== undefined) {
    if (!isObject(cfg.thresholds))
      throw new UsageError("freeze.thresholds must be an object");
    for (const [k, v] of Object.entries(cfg.thresholds)) {
      if (k !== "blockMs" && k !== "bigSyncFsKb")
        throw new UsageError(
          `freeze.thresholds: unknown key "${k}" (known: blockMs, bigSyncFsKb)`,
        );
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0)
        throw new UsageError(
          `freeze.thresholds.${k} must be a positive number`,
        );
      thresholds[/** @type {"blockMs" | "bigSyncFsKb"} */ (k)] = v;
    }
  }
  /** @type {Record<string, string>} */
  const waivers = {};
  if (cfg.waivers !== undefined) {
    if (!isObject(cfg.waivers))
      throw new UsageError("freeze.waivers must be an object");
    for (const [key, value] of Object.entries(cfg.waivers)) {
      const parts = key.split(".");
      if (parts.length !== 3)
        throw new UsageError(
          `freeze.waivers: key "${key}" must be <extension>.<scenario>.<counter>`,
        );
      const [ext, scenario, counter] = parts;
      if (!ext)
        throw new UsageError(`freeze.waivers: "${key}" has no extension id`);
      if (!isFreezeScenario(scenario))
        throw new UsageError(
          `freeze.waivers: "${key}" names scenario "${scenario}" (known: ${FREEZE_SCENARIOS.join(", ")})`,
        );
      if (!FREEZE_GATE_COUNTERS.includes(counter))
        throw new UsageError(
          `freeze.waivers: "${key}" names counter "${counter}" (known: ${FREEZE_GATE_COUNTERS.join(", ")})`,
        );
      const reason =
        typeof value === "string"
          ? value
          : isObject(value)
            ? /** @type {{reason?: unknown}} */ (value).reason
            : undefined;
      if (typeof reason !== "string" || reason.trim() === "")
        throw new UsageError(
          `freeze.waivers: "${key}" needs a non-empty reason (there is no silent waiver)`,
        );
      waivers[key] = String(reason).trim();
    }
  }
  return { scenarios, defaults, expect, thresholds, waivers };
}

/**
 * The counts a scenario measured for an owner in the startup phase, and the
 * scenario-level block count. `qualifiedBlocks` belongs to no single owner:
 * the probe attributes a block to a spanning sync call when there is one, but
 * the gate is on the scenario's count.
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @param {string} scenario
 * @param {{ blockMs: number }} [thresholds] the gate the block counts must have
 *   been banded at; a mismatch is refused rather than silently judged at the
 *   probe's default
 * @returns {{ byOwner: Record<string, GateCounts>, any: GateCounts }}
 */
export function measureStartup(result, scenario, thresholds) {
  const s = result.scenarios[scenario];
  const summaryGate = s?.candidate.blocks?.gateMs;
  if (
    thresholds &&
    summaryGate !== undefined &&
    Math.abs(summaryGate - thresholds.blockMs) > 1e-9
  )
    throw new UsageError(
      `the ${scenario} run banded its blocks at ${summaryGate} ms but freeze.thresholds.blockMs is ${thresholds.blockMs}: the run must be banded at the gate it is judged by`,
    );
  /** @type {Record<string, GateCounts>} */
  const byOwner = {};
  for (const row of result.deltas[scenario]?.startup ?? []) {
    byOwner[row.owner] = {
      syncSpawn: row.delta.syncSpawn,
      asyncSpawn: row.delta.asyncSpawn,
      bigSyncFs: row.delta.bigSyncFs,
      qualifiedBlocks: 0,
    };
  }
  const blocks = s
    ? Math.max(
        0,
        (s.candidate.blocks.byPhase?.startup?.qualified ?? 0) -
          (s.vanilla.blocks.byPhase?.startup?.qualified ?? 0),
      )
    : 0;
  return {
    byOwner,
    any: { syncSpawn: 0, asyncSpawn: 0, bigSyncFs: 0, qualifiedBlocks: blocks },
  };
}

/**
 * One verdict. A declared maximum is a maximum: exceeding it FAILs, meeting it
 * PASSes, and beating it PASSes with the ratchet note. A counter with no
 * declared maximum and no default is a FAIL when it is non-zero, because a
 * count nobody declared is a count nobody has thought about.
 * @param {number} measured
 * @param {number | undefined} expected
 * @param {"default" | "expect" | "none"} source
 * @returns {{ status: "PASS" | "FAIL", note?: string }}
 */
function judge(measured, expected, source) {
  if (expected === undefined)
    return measured > 0
      ? {
          status: "FAIL",
          note: "declare the expected count in freeze.expect (or waive it)",
        }
      : { status: "PASS" };
  if (measured > expected)
    return {
      status: "FAIL",
      note:
        source === "default"
          ? `measured ${measured}, and this is a never-acceptable class (default ${expected}): move the work off the main thread, or declare an expectation / waiver with a reason`
          : `measured ${measured}, expected at most ${expected}`,
    };
  if (measured < expected)
    return { status: "PASS", note: `can be tightened to ${measured}` };
  return { status: "PASS" };
}

/**
 * The gate. Reads the startup phase only: background work that lands in idle
 * is not a freeze, so it is reported and never gates. `pi-core`, `node` and
 * `unknown` are never charged to an extension, so they produce no checks.
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @param {FreezeConfig} config
 * @returns {{ checks: GateCheck[], verdict: "PASS" | "FAIL" | "INCONCLUSIVE", ok: boolean, unusedWaivers: string[] }}
 */
export function evaluateFreeze(result, config) {
  const extensionOwners = [
    ...new Set(
      ownersOf(result)
        .map((o) => o.id)
        // an extension whose package.json name collides with a reserved owner id
        // would otherwise be charged with (or credited for) pi's own work
        .filter((id) => !NON_EXTENSION_OWNERS.includes(id)),
    ),
  ].sort();
  /** @type {GateCheck[]} */
  const checks = [];
  /** @type {Set<string>} */
  const usedWaivers = new Set();
  let anyInconclusive = false;
  for (const scenario of config.scenarios) {
    if (!result.scenarios[scenario]) {
      // A declared scenario that did not run is NOT a pass. Silently skipping
      // it produced 0 checks, verdict PASS and exit 0 while the scenario that
      // did run measured a violating counter.
      anyInconclusive = true;
      checks.push({
        id: `${ANY_OWNER}.${scenario}.@scenario`,
        owner: ANY_OWNER,
        scenario,
        counter: "@scenario",
        measured: 0,
        expected: undefined,
        limitSource: "none",
        status: "INCONCLUSIVE",
        note: "freeze.scenarios declares this scenario but the run did not execute it (--scenarios wins): nothing was gated here",
      });
      continue;
    }
    const measured = measureStartup(result, scenario, config.thresholds);
    const closed =
      result.scenarios[scenario].candidate.phaseSource === "probe" &&
      result.scenarios[scenario].vanilla.phaseSource === "probe";
    const owners = [...extensionOwners, ANY_OWNER];
    for (const owner of owners) {
      const counters =
        owner === ANY_OWNER
          ? ["qualifiedBlocks"]
          : ["syncSpawn", "asyncSpawn", "bigSyncFs"];
      const counts =
        owner === ANY_OWNER
          ? measured.any
          : (measured.byOwner[owner] ?? {
              syncSpawn: 0,
              asyncSpawn: 0,
              bigSyncFs: 0,
              qualifiedBlocks: 0,
            });
      for (const counter of counters) {
        const declared = config.expect[owner]?.[scenario]?.[counter];
        const expected = declared ?? config.defaults[counter];
        const source =
          declared !== undefined
            ? "expect"
            : expected !== undefined
              ? "default"
              : "none";
        // Candidate minus vanilla can be negative (pi's own count moved). A
        // negative delta is floored at 0 for the gate and says so, instead of
        // passing as "can be tightened to -3".
        const raw =
          /** @type {Record<string, number>} */ (counts)[counter] ?? 0;
        const value = Math.max(0, raw);
        const negative =
          raw < 0 ? ` (candidate measured ${raw} against vanilla)` : "";
        // A pair with nothing declared and nothing measured is not a check:
        // printing one row per extension per counter per scenario would bury
        // the rows that decide.
        if (expected === undefined && value === 0) continue;
        const id = `${owner}.${scenario}.${counter}`;
        if (!closed) {
          anyInconclusive = true;
          checks.push({
            id,
            owner,
            scenario,
            counter,
            measured: value,
            expected,
            limitSource: source,
            status: "INCONCLUSIVE",
            note: "the run's startup phase was never closed by the probe, so the count is an upper bound, not a measurement",
          });
          continue;
        }
        const advisory = FREEZE_ADVISORY_COUNTERS.includes(counter);
        const judged = advisory
          ? {
              status: /** @type {"ADVISORY"} */ ("ADVISORY"),
              note:
                "advisory in this step: measured " +
                value +
                ", declared at most " +
                String(expected ?? 0) +
                "; the gate lands with the confirm-by-repeat rule, because one run's qualified count moves with scheduler noise",
            }
          : judge(value, expected, source);
        const check = /** @type {GateCheck} */ ({
          id,
          owner,
          scenario,
          counter,
          measured: value,
          expected,
          limitSource: source,
          status: judged.status,
          note: `${judged.note ?? ""}${negative}`.trim() || undefined,
        });
        const reason = config.waivers[id];
        if (reason && judged.status === "FAIL") {
          usedWaivers.add(id);
          check.status = "WAIVED";
          check.reason = reason;
          check.note = `would FAIL: ${judged.note ?? `measured ${value}, expected at most ${String(expected)}`}`;
        }
        checks.push(check);
      }
    }
  }
  const unusedWaivers = Object.keys(config.waivers).filter(
    (k) => !usedWaivers.has(k),
  );
  for (const key of unusedWaivers) {
    const existing = checks.find((c) => c.id === key);
    if (existing) {
      // Annotate the row instead of adding a second one: two rows with the same
      // id would make the report (and any consumer of the JSON) ambiguous.
      existing.unusedWaiver = true;
      existing.note = `waiver is unused (the counter does not fail), remove it${existing.note ? `; ${existing.note}` : ""}`;
    }
    // No synthetic row: printing "measured 0" for a counter that was never
    // measured would be a number the run does not have. The unused list is
    // reported on its own line instead.
  }
  const failed = checks.some((c) => c.status === "FAIL");
  const verdict = failed ? "FAIL" : anyInconclusive ? "INCONCLUSIVE" : "PASS";
  return { checks, verdict, ok: !failed && !anyInconclusive, unusedWaivers };
}

/**
 * Writes the measured counts of the selected scenarios into `freeze.expect`,
 * so onboarding an extension is one command and a reviewable diff. It records
 * what an extension actually does, never a never-acceptable class: recording
 * `syncSpawn: 1` would turn the hard-zero default off with no decision, so
 * those are reported and left to a human (declare or waive, deliberately).
 * @param {string} file the config file that was read
 * @param {Record<string, unknown>} raw the parsed config, as read
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @param {FreezeConfig} config
 * @returns {{ file: string, recorded: string[], skipped: { id: string, measured: number, why: string }[] }}
 */
export function recordFreeze(file, raw, result, config) {
  /** @type {string[]} */
  const recorded = [];
  /** @type {{ id: string, measured: number, why: string }[]} */
  const skipped = [];
  for (const scenario of config.scenarios) {
    if (!result.scenarios[scenario]) continue;
    // Both sides matter: the delta is candidate minus vanilla, so recording
    // against an unclosed vanilla bakes in an upper bound the next closed run
    // can FAIL.
    for (const side of /** @type {const} */ (["candidate", "vanilla"]))
      if (result.scenarios[scenario][side].phaseSource !== "probe")
        throw new UsageError(
          `--record refused: the probe never closed the ${side} startup phase of ${scenario}, so the counts are an upper bound; recording them would bake in a seam failure`,
        );
    const measured = measureStartup(result, scenario, config.thresholds);
    /** @param {string} owner @param {string} counter @param {number} value */
    const want = (owner, counter, value) => {
      // An advisory counter decides nothing, so recording it would write a
      // promise the gate does not keep either way: leave it out silently
      // rather than refuse the run over a number that cannot fail it.
      if (FREEZE_ADVISORY_COUNTERS.includes(counter)) return;
      // 0 is recorded too: a stale maximum that nobody lowers is a gate that
      // silently keeps allowing the old count after the fix landed.
      const id = `${owner}.${scenario}.${counter}`;
      if (Object.hasOwn(FREEZE_DEFAULT_LIMITS, counter)) {
        if (value === 0) return;
        skipped.push({
          id,
          measured: value,
          why:
            counter +
            " is a never-acceptable class (default 0): declaring it would switch the hard-zero class off; declare it by hand or waive it",
        });
        return;
      }
      recorded.push(`${owner}.${scenario}.${counter}=${value}`);
      // freeze.expect.<owner>.<scenario>.<counter>, created as needed: a plain
      // read-modify-write of the file the user gave us, with every other key
      // left exactly where it was.
      const perCounter = child(child(child(raw, "freeze"), "expect"), owner);
      child(perCounter, scenario);
      /** @type {Record<string, number>} */ (
        /** @type {Record<string, any>} */ (perCounter[scenario])
      )[counter] = value;
    };
    for (const [owner, counts] of Object.entries(measured.byOwner)) {
      if (
        config.expect[owner] === undefined &&
        !ownersOf(result).some((o) => o.id === owner)
      )
        continue;
      want(owner, "syncSpawn", counts.syncSpawn);
      want(owner, "asyncSpawn", counts.asyncSpawn);
      want(owner, "bigSyncFs", counts.bigSyncFs);
    }
    want(ANY_OWNER, "qualifiedBlocks", measured.any.qualifiedBlocks);
  }
  if (recorded.length) {
    // Atomic replace: a crash while writing a repo-owned config must not leave
    // a truncated budget.json behind.
    const tmp = `${file}.pmb-record.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`);
    fs.renameSync(tmp, file);
  }
  return { file, recorded, skipped };
}
