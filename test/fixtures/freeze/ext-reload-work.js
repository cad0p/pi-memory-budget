// One main-thread subprocess every time the extension is loaded. The reload
// scenario re-evaluates this factory inside the reload phase, so the shipped
// syncSpawn lands there and not in startup; the first load's copy stays in
// startup and is never what the reload gate reads.
import { execSync } from "node:child_process";

export default function (pi) {
  execSync("true", { stdio: "ignore" });
  pi.on("session_start", async () => {});
}
