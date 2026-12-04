// A sync subprocess that blocks the main thread for 400 ms: the deterministic
// shape the block gate must fail on any host.
//
// A cpu-only block (ext-busy.js) needs a quiet host to be judged: on a loaded
// one the wall gap is mostly descheduling and the run is INCONCLUSIVE. A sync
// call spanning the gap is evidence the host cannot manufacture — the call's own
// duration is the gap — so the count decides everywhere.
import { execFileSync } from "node:child_process";

export default function (pi) {
  pi.on("session_start", () => {
    execFileSync("sleep", ["0.4"], { stdio: "ignore" });
  });
}
