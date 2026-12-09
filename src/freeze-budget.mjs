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
import {
  FREEZE_SCENARIOS,
  freezeGatePhase,
  isFreezeScenario,
} from "./freeze-scenarios.mjs";
import { FREEZE_VALIDITY_DEFAULTS } from "./freeze-validity.mjs";

/** Counters a freeze budget may name. */
export const FREEZE_GATE_COUNTERS = Object.freeze([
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

/** The per-owner counters (everything but the scenario-level block row). */
export const FREEZE_OWNER_COUNTERS = Object.freeze(
  FREEZE_GATE_COUNTERS.filter((c) => c !== "qualifiedBlocks"),
);

/**
 * The never-acceptable classes: 0 unless the extension declares otherwise.
 *
 * `syncNonRegularRead` is here because a synchronous read of a character
 * device, a FIFO or a socket is a call that can block the main thread forever:
 * reading `/dev/stdin` inside pi reads pi's own terminal (or its RPC pipe in
 * RPC mode) to EOF, and a FIFO with no writer blocks inside open(). On
 * 2026-12-09 that froze a session twice. There is no size to budget and no gap
 * to sample — the call need not return — so the only sound maximum is 0.
 *
 * `qualifiedBlocks` is in here because a main-thread block is never acceptable,
 * but with one difference the measurement forced: on ubuntu-latest pi's own
 * startup blocks past the gate in every run (measured: 158-175 ms, unattributed,
 * no sync call behind it), so loading even a clean extension shifts the
 * candidate-minus-vanilla count by one. The default stays 0 — a run that adds a
 * block is red — and `--record` may declare the measured count, which turns the
 * row into a ratchet: a regression adds a whole block on top and fails.
 */
export const FREEZE_DEFAULT_LIMITS = Object.freeze({
  syncSpawn: 0,
  syncNonRegularRead: 0,
  qualifiedBlocks: 0,
});

/** Thresholds the probe's recorded numbers are judged against. */
export const FREEZE_DEFAULT_THRESHOLDS = Object.freeze({
  blockMs: 75,
  bigSyncFsKb: 256,
});

/**
 * How many valid runs must confirm an unspanned block before it can fail a
 * build. A block a counted sync call spans needs no confirmation: the call is
 * deterministic evidence. A block with only cpu time behind it can be a
 * one-off hiccup on an otherwise quiet host, which is exactly what this rule
 * exists to absorb.
 */
export const FREEZE_DEFAULT_REPEAT = 2;

/** Owner of a scenario-level counter (blocks have no reliable single owner). */
export const ANY_OWNER = "any";

const KNOWN_SECTIONS = new Set([
  "scenarios",
  "defaults",
  "expect",
  "thresholds",
  "waivers",
  "repeat",
  "validity",
]);

/** @typedef {import("./freeze.mjs").Counts & { qualifiedBlocks: number }} GateCounts */
/**
 * @typedef {object} FreezeConfig
 * @property {string[]} scenarios
 * @property {Record<string, number>} defaults
 * @property {Record<string, Record<string, Record<string, number>>>} expect extension -> scenario -> counter -> maximum
 * @property {{ blockMs: number, bigSyncFsKb: number }} thresholds
 * @property {number} repeat how many valid runs must confirm an unspanned block
 * @property {import("./freeze-validity.mjs").ValidityThresholds} validity the
 *   thresholds the run's own validity signals are judged against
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
 * @property {"PASS" | "FAIL" | "WAIVED" | "INCONCLUSIVE"} status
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
  // Confirm-by-repeat: a whole number of runs, at least 1 (1 = no confirmation,
  // which the report then says out loud).
  let repeat = FREEZE_DEFAULT_REPEAT;
  if (cfg.repeat !== undefined) {
    if (
      typeof cfg.repeat !== "number" ||
      !Number.isInteger(cfg.repeat) ||
      cfg.repeat < 1
    )
      throw new UsageError("freeze.repeat must be an integer >= 1");
    repeat = cfg.repeat;
  }
  // Validity thresholds: numbers, overridable where a host is known to be
  // noisier or quieter than the defaults were derived on. A missing seam stays
  // unavailable, never quiet, whatever the number.
  /** @type {import("./freeze-validity.mjs").ValidityThresholds} */
  const validity = { ...FREEZE_VALIDITY_DEFAULTS };
  if (cfg.validity !== undefined) {
    if (!isObject(cfg.validity))
      throw new UsageError("freeze.validity must be an object");
    for (const [k, v] of Object.entries(cfg.validity)) {
      if (!Object.hasOwn(FREEZE_VALIDITY_DEFAULTS, k))
        throw new UsageError(
          `freeze.validity: unknown key "${k}" (known: ${Object.keys(FREEZE_VALIDITY_DEFAULTS).join(", ")})`,
        );
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
        throw new UsageError(
          `freeze.validity.${k} must be a non-negative number`,
        );
      /** @type {Record<string, number>} */ (validity)[k] = v;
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
      // Same rule as freeze.expect, or a waiver of the block row would be
      // accepted under the extension's id and then never match a check.
      if (counter === "qualifiedBlocks" && ext !== ANY_OWNER)
        throw new UsageError(
          `freeze.waivers: "${key}": blocks are a scenario-level counter, key it as ${ANY_OWNER}.${scenario}.qualifiedBlocks`,
        );
      if (counter !== "qualifiedBlocks" && ext === ANY_OWNER)
        throw new UsageError(
          `freeze.waivers: "${key}": per-owner counters cannot be keyed under "${ANY_OWNER}"; name the extension id`,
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
  return { scenarios, defaults, expect, thresholds, repeat, validity, waivers };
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
 * @param {number} [repeat] how many valid runs confirm an unspanned block
 * @returns {{ byOwner: Record<string, GateCounts>, any: GateCounts, blocks: ReturnType<typeof confirmedBlocks> | null, phase: string }}
 */
export function measureStartup(result, scenario, thresholds, repeat = 2) {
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
  const phase = freezeGatePhase(scenario);
  /** @type {Record<string, GateCounts>} */
  const byOwner = {};
  for (const row of result.deltas[scenario]?.[phase] ?? []) {
    const counts = /** @type {GateCounts} */ ({
      ...row.delta,
      syncSpawn: row.delta.syncSpawn ?? 0,
      asyncSpawn: row.delta.asyncSpawn ?? 0,
      bigSyncFs: row.delta.bigSyncFs ?? 0,
      qualifiedBlocks: 0,
    });
    byOwner[row.owner] = counts;
  }
  const blocks = s ? confirmedBlocks(result, scenario, repeat) : null;
  return {
    byOwner,
    any: {
      syncSpawn: 0,
      asyncSpawn: 0,
      bigSyncFs: 0,
      qualifiedBlocks: blocks ? blocks.confirmed : 0,
    },
    blocks,
    phase,
  };
}

/**
 * The block count a build may be failed on.
 *
 * Two classes, two rules:
 * - a block a counted sync call spans (an extension's own sync subprocess or
 *   large sync fs call over the gate) is deterministic evidence — its duration
 *   is the gap, measured directly — so the worst run decides it, on any host;
 * - a block with only cpu time behind it is confirmed only when at least
 *   `repeat` valid runs each saw that many: a descheduled process makes gaps no
 *   extension caused, and a single scheduler hiccup on a quiet host must not
 *   fail anyone.
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @param {string} scenario
 * @param {number} repeat
 * @returns {{ spanning: number, unspanned: number, confirmed: number, unconfirmed: number, candidateUnspanned: number, vanillaUnspanned: number, validRuns: number, runs: number, decides: boolean, reason: string, unavailable: string[] }}
 */
export function confirmedBlocks(result, scenario, repeat) {
  const s = result.scenarios[scenario];
  const candRuns = s?.runs?.candidate ?? [];
  const vanRuns = s?.runs?.vanilla ?? [];
  const phase = freezeGatePhase(scenario);
  const n = Math.min(candRuns.length, vanRuns.length);
  const validity = result.validity?.[scenario];
  if (!n || !validity) {
    return {
      spanning: 0,
      unspanned: 0,
      confirmed: 0,
      unconfirmed: 0,
      candidateUnspanned: 0,
      vanillaUnspanned: 0,
      validRuns: 0,
      runs: n,
      decides: false,
      reason:
        "the run recorded no validity signals, so no block count can be confirmed",
      unavailable: [],
    };
  }
  // A block a counted sync call spans is deterministic evidence: the call's
  // own duration is the gap, on any host. It is read from every run.
  let spanning = 0;
  /** @type {number[]} */
  const unspan = [];
  let seenUnspanned = 0;
  let candidateUnspanned = 0;
  let vanillaUnspanned = 0;
  for (const rv of validity.runs) {
    const i = rv.run - 1;
    const c = candRuns[i]?.blocks?.byPhase?.[phase];
    const v = vanRuns[i]?.blocks?.byPhase?.[phase];
    spanning = Math.max(
      spanning,
      Math.max(0, (c?.qualifiedSpanning ?? 0) - (v?.qualifiedSpanning ?? 0)),
    );
    // What each side saw, before the subtraction: with candidate 1 and vanilla
    // 1 the delta is 0 and the row would otherwise show a bare 0 as if nothing
    // had blocked anywhere.
    candidateUnspanned = Math.max(
      candidateUnspanned,
      c?.qualifiedUnspanned ?? 0,
    );
    vanillaUnspanned = Math.max(vanillaUnspanned, v?.qualifiedUnspanned ?? 0);
    const unspanned = Math.max(
      0,
      (c?.qualifiedUnspanned ?? 0) - (v?.qualifiedUnspanned ?? 0),
    );
    seenUnspanned = Math.max(seenUnspanned, unspanned);
    if (rv.valid) unspan.push(unspanned);
  }
  const need = Math.max(1, repeat);
  // The need-th largest delta: a count must be seen in `need` valid runs.
  const sorted = [...unspan].sort((a, b) => b - a);
  // Fewer valid runs than the rule needs confirms nothing, however loud the
  // one run was: that is the hiccup this rule exists to absorb.
  const unspanned = sorted.length >= need ? sorted[need - 1] : 0;
  return {
    spanning,
    unspanned,
    confirmed: spanning + unspanned,
    unconfirmed: seenUnspanned,
    candidateUnspanned,
    vanillaUnspanned,
    validRuns: validity.validRuns,
    runs: n,
    decides: validity.decides,
    reason: validity.reason,
    unavailable: validity.unavailable,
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
 * Why a block count could not decide, in the words a reviewer needs: which
 * signal invalidated the run, how many runs were valid, and what was seen.
 * @param {NonNullable<ReturnType<typeof confirmedBlocks>>} b
 * @param {number} repeat
 * @returns {string}
 */
function blockNote(b, repeat) {
  const seen =
    b.unconfirmed > 0
      ? `; the worst valid run saw ${b.unconfirmed} unspanned block(s)`
      : "";
  const need =
    b.validRuns < Math.max(1, repeat)
      ? ` (need ${Math.max(1, repeat)} valid runs to confirm a block no sync call spans)`
      : "";
  // The count is the worst run, valid or not: saying "the worst valid run"
  // claimed a measurement that may not exist.
  const cancelled =
    b.candidateUnspanned > 0 && b.vanillaUnspanned > 0
      ? `; the candidate itself counted ${b.candidateUnspanned} and vanilla ${b.vanillaUnspanned}, so the delta is ${b.unconfirmed}`
      : "";
  const unavailable = b.unavailable.length
    ? ` (unavailable signals: ${b.unavailable.join(", ")})`
    : "";
  return `${b.reason}${need}: the host was not quiet enough for a block count to decide this build${seen}${cancelled}${unavailable}`;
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
        // would otherwise be charged with (or credited for) pi's own work;
        // freeze-roots refuses to start such a run, and this is the second line
        .filter((id) => !NON_EXTENSION_OWNERS.includes(id) && id !== ANY_OWNER),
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
    const measured = measureStartup(
      result,
      scenario,
      config.thresholds,
      config.repeat,
    );
    // A pi-internal counter read through a seam that is not there is not a 0:
    // the harness says which seam failed and the run cannot decide, exactly
    // like an unclosed phase.
    const seams = result.scenarios[scenario].candidate.seams ?? [];
    if (seams.includes("modelRuntime")) {
      anyInconclusive = true;
      checks.push({
        id: `${ANY_OWNER}.${scenario}.@seam`,
        owner: ANY_OWNER,
        scenario,
        counter: "@seam",
        measured: 0,
        expected: undefined,
        limitSource: "none",
        status: "INCONCLUSIVE",
        note: "the harness could not reach ctx.modelRegistry.runtime (or a method the counters wrap): provider registrations and snapshot rebuilds are not measurable on this pi, so no count is reported",
      });
    }
    const closed =
      result.scenarios[scenario].candidate.phaseSource === "probe" &&
      result.scenarios[scenario].vanilla.phaseSource === "probe";
    // A set: an extension whose id is "any" would otherwise take over the
    // scenario-level block row, and its own counters would never be checked.
    const owners = [...new Set([...extensionOwners, ANY_OWNER])];
    for (const owner of owners) {
      const counters =
        owner === ANY_OWNER ? ["qualifiedBlocks"] : FREEZE_OWNER_COUNTERS;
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
        // A block count is the one gate that depends on the host: it decides
        // only on a run whose own signals say the host was quiet, and it needs
        // `repeat` valid runs to confirm a block no sync call spans. When it
        // cannot decide, the answer is INCONCLUSIVE (exit 3) with the signal
        // that stood in the way — never a PASS from noise and never a FAIL
        // invented from a loaded machine.
        const blockRow = counter === "qualifiedBlocks" ? measured.blocks : null;
        // Nothing seen is nothing to confirm: a clean run passes whether or
        // not the host was quiet enough to have decided the other way.
        // A block a counted sync call spans needs no quiet host: the call's own
        // duration is the gap. Only an unspanned (cpu-only) block waits for
        // `repeat` valid runs.
        const undecidable =
          blockRow !== null &&
          !blockRow.decides &&
          blockRow.spanning === 0 &&
          blockRow.unconfirmed > 0;
        const judged = undecidable
          ? {
              status: /** @type {"INCONCLUSIVE"} */ ("INCONCLUSIVE"),
              note: blockNote(
                /** @type {NonNullable<typeof blockRow>} */ (blockRow),
                config.repeat,
              ),
            }
          : judge(value, expected, source);
        // A zero delta on a host that could not decide is not evidence of
        // nothing: both sides counted blocks and the subtraction cancelled.
        // Saying so is the difference between "we decided it is clean" and
        // "this run had nothing to subtract".
        if (
          blockRow &&
          judged.status === "PASS" &&
          value === 0 &&
          blockRow.candidateUnspanned > 0
        ) {
          const cancelledNote = `nothing confirmed (the candidate counted ${blockRow.candidateUnspanned} unspanned block(s) and vanilla ${blockRow.vanillaUnspanned}, so the delta is 0; ${blockRow.decides ? "the host was quiet enough to decide" : blockRow.reason})`;
          judged.note = judged.note
            ? `${judged.note}; ${cancelledNote}`
            : cancelledNote;
        }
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
  // A row that could not decide (an unclosed phase, a host too loaded for the
  // block count) makes the whole run INCONCLUSIVE: exit 3, never 0.
  if (checks.some((c) => c.status === "INCONCLUSIVE")) anyInconclusive = true;
  const verdict = failed ? "FAIL" : anyInconclusive ? "INCONCLUSIVE" : "PASS";
  return { checks, verdict, ok: !failed && !anyInconclusive, unusedWaivers };
}

/**
 * Writes the measured counts of the selected scenarios into `freeze.expect`,
 * so onboarding an extension is one command and a reviewable diff. It records
 * what an extension actually does, never a never-acceptable class: recording
 * `syncSpawn: 1` would turn the hard-zero default off with no decision, so
 * those are reported and left to a human (declare or waive, deliberately).
 * A block count that the run could not confirm is reported as skipped with the
 * reason, never written: the run measured no maximum.
 * @param {string} file the config file that was read
 * @param {Record<string, unknown>} raw the parsed config, as read
 * @param {import("./freeze-orchestrate.mjs").FreezeResult} result
 * @param {FreezeConfig} config
 * @returns {{ file: string, recorded: string[], skipped: { id: string, measured: number, why: string, fatal: boolean }[] }}
 */
export function recordFreeze(file, raw, result, config) {
  /** @type {string[]} */
  const recorded = [];
  /**
   * A skip is either something a human must act on (*fatal*: a measured
   * never-acceptable count, or a block the extension's own sync call spans) or
   * something the host could not measure (not fatal: an unconfirmable block, to
   * rerun on a quiet machine). The two need different exit codes.
   * @type {{ id: string, measured: number, why: string, fatal: boolean }[]}
   */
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
    const measured = measureStartup(
      result,
      scenario,
      config.thresholds,
      config.repeat,
    );
    /** @param {string} owner @param {string} counter @param {number} value */
    const want = (owner, counter, value) => {
      // 0 is recorded too: a stale maximum that nobody lowers is a gate that
      // silently keeps allowing the old count after the fix landed.
      const id = `${owner}.${scenario}.${counter}`;
      // A budget is a count of events, and a fractional count is not one a run
      // can measure: writing one produces a config this tool then refuses to
      // load, which is the worst possible onboarding experience.
      if (!Number.isInteger(value))
        throw new UsageError(
          `--record refused: ${id} measured ${value}, which is not an integer; a count is a whole number of events`,
        );
      // A block count of 0 needs no line: 0 is already the default, and the
      // interesting declaration is the non-zero one a measured run produced.
      if (counter === "qualifiedBlocks" && value === 0) return;
      if (
        Object.hasOwn(FREEZE_DEFAULT_LIMITS, counter) &&
        counter !== "qualifiedBlocks"
      ) {
        if (value === 0) return;
        skipped.push({
          id,
          measured: value,
          fatal: true,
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
      for (const counter of FREEZE_OWNER_COUNTERS) {
        const value = counts[counter] ?? 0;
        // The three base counters keep recording their 0 (a stale maximum
        // left behind would keep the gate allowing a count the extension no
        // longer has). A step-3/4 counter is recorded only when the run counted
        // one, or when it was already declared and can be tightened: writing 0
        // for every counter the run never measured would bury the diff that
        // --record exists to make reviewable.
        const base =
          counter === "syncSpawn" ||
          counter === "asyncSpawn" ||
          counter === "bigSyncFs";
        if (
          value !== 0 ||
          base ||
          config.expect[owner]?.[scenario]?.[counter] !== undefined
        )
          want(owner, counter, value);
      }
    }
    // A block count is the one number whose meaning depends on the host. A run
    // that saw a block but could not confirm it measured no maximum, so there is
    // nothing to record: writing the 0 it could confirm would declare a
    // decision nobody made, and the next quiet run would be judged against it.
    const blocks = measured.blocks;
    if (blocks && blocks.spanning > 0) {
      // A sync call of the extension's own at or over the gate is not a number
      // to ratchet: it is deterministic evidence that the main thread was
      // blocked, and syncSpawn's hard zero already fails it. Recording it would
      // turn "you froze the TUI" into a budget line.
      skipped.push({
        id: `${ANY_OWNER}.${scenario}.qualifiedBlocks`,
        measured: blocks.confirmed,
        fatal: true,
        why: "a sync call of the extension at or over the gate spans a block: that is deterministic evidence, not a count to ratchet; fix it or waive it by hand",
      });
    } else if (blocks && !blocks.decides && blocks.unconfirmed > 0) {
      skipped.push({
        id: `${ANY_OWNER}.${scenario}.qualifiedBlocks`,
        measured: blocks.confirmed,
        fatal: false,
        why: `the host could not confirm a block count (${blocks.reason}); re-run on a quiet host, then record or declare it by hand`,
      });
    } else {
      want(ANY_OWNER, "qualifiedBlocks", measured.any.qualifiedBlocks);
    }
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
