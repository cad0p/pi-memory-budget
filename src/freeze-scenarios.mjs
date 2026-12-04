// The freeze scenarios and the phase each one gates.
//
// fresh/resume read the startup phase. The driver scenarios read the phase
// they drive: reload is the work `ctx.reload()` does, shutdown the
// session_shutdown handlers, timer what an armed long timer does when it fires.
// A count outside its own scenario's phase is reported and never gates, so a
// background tick cannot decide a startup build.

/** Scenarios a freeze run can execute. */
export const FREEZE_SCENARIOS = Object.freeze([
  "fresh",
  "resume",
  "turn",
  "child",
  "reload",
  "shutdown",
  "timer",
]);

/** @typedef {typeof FREEZE_SCENARIOS[number]} FreezeScenario */

/** The global phases an event can carry, in report order. */
/** @typedef {typeof FREEZE_PHASES[number]} FreezePhase */

export const FREEZE_PHASES = Object.freeze([
  "startup",
  "turn",
  "child",
  "reload",
  "shutdown",
  "timer",
  "idle",
]);

/**
 * The phase a scenario's counts are gated in.
 * @type {Record<string, string>}
 */
export const FREEZE_GATE_PHASE = Object.freeze({
  fresh: "startup",
  resume: "startup",
  turn: "turn",
  child: "child",
  reload: "reload",
  shutdown: "shutdown",
  timer: "timer",
});

/**
 * @param {unknown} scenario
 * @returns {string}
 */
export function freezeGatePhase(scenario) {
  return FREEZE_GATE_PHASE[String(scenario)] ?? "startup";
}

/**
 * @param {unknown} name
 * @returns {name is "fresh" | "resume" | "turn" | "child" | "reload" | "shutdown" | "timer"}
 */
export function isFreezeScenario(name) {
  return typeof name === "string" && FREEZE_SCENARIOS.includes(name);
}
