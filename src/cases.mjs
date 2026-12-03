// Case names and their fixture shape/size mapping. Kept separate so argument
// parsing, orchestration and budget evaluation cannot drift apart.

/** @typedef {import("./fixture.mjs").FixtureShape} FixtureShape */

export const CASES = Object.freeze([
  "fresh",
  "long",
  "long2x",
  "rewound",
  "rewound2x",
  "compacted",
]);

/** Default matrix: kept at the original three cases so an opt-in rewind-heavy
 * run does not silently add three minutes of wall time per consumer CI job. */
export const DEFAULT_CASES = Object.freeze(["fresh", "long", "long2x"]);

/** Report/evaluation order. */
export const CASE_ORDER = CASES;

/** Cases that use a generated session file. */
export const SESSION_CASES = Object.freeze([
  "long",
  "long2x",
  "rewound",
  "rewound2x",
  "compacted",
]);

/**
 * @param {string} c
 * @returns {c is (typeof CASES)[number]}
 */
export function isCase(c) {
  return CASES.includes(/** @type {(typeof CASES)[number]} */ (c));
}

/**
 * Fixture shape for a case; null for fresh.
 * @param {string} c
 * @returns {FixtureShape | null}
 */
export function caseShape(c) {
  if (c === "long" || c === "long2x") return "default";
  if (c === "rewound" || c === "rewound2x") return "rewound";
  if (c === "compacted") return "compacted";
  return null;
}

/**
 * Multiplier of --session-mb for a case.
 * @param {string} c
 * @returns {number}
 */
export function caseSizeMultiplier(c) {
  return c === "long2x" || c === "rewound2x" ? 2 : 1;
}
