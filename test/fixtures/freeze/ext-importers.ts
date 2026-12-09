// Seven importing edges, each one a native import of the same ESM file: the
// probe counted one module evaluation per import request before #32 part 2.
// moduleEvals must be 1 for esm-dep/index.js whichever JITI_FS_CACHE state the
// run uses, and moduleReEvals must be 0.
import { value as e0 } from "./edge-0";
import { value as e1 } from "./edge-1";
import { value as e2 } from "./edge-2";
import { value as e3 } from "./edge-3";
import { value as e4 } from "./edge-4";
import { value as e5 } from "./edge-5";
import { value as e6 } from "./edge-6";

export default function (pi) {
  const all = [e0, e1, e2, e3, e4, e5, e6];
  if (all.some((v) => typeof v !== "string"))
    throw new Error("an importing edge did not evaluate");
  // The dependency counts its own evaluations: seven import requests, one body.
  // A second evaluation is a real re-evaluation and fails the run instead of
  // only moving a counter.
  if (globalThis.__fxEsmDepEvals !== 1)
    throw new Error(`esm-dep evaluated ${globalThis.__fxEsmDepEvals} times`);
  pi.on("session_start", async () => {});
}
