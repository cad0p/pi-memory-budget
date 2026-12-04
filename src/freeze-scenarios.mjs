// The freeze scenarios of step 1. Scenarios that need a driver (turn, child,
// reload, shutdown, timer) arrive in later steps of the approved plan.

/** Scenarios a freeze run can execute today. */
export const FREEZE_SCENARIOS = Object.freeze(["fresh", "resume"]);

/**
 * @param {unknown} name
 * @returns {name is "fresh" | "resume"}
 */
export function isFreezeScenario(name) {
  return typeof name === "string" && FREEZE_SCENARIOS.includes(name);
}
