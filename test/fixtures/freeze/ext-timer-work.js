// One long-lived timeout whose callback spawns synchronously. Armed during
// startup (so C9 reports one longLivedTimers there), fired by the harness
// inside the timer phase: only then is the syncSpawn counted, in `timer`.
import { execSync } from "node:child_process";

export default function (pi) {
  pi.on("session_start", async () => {
    setTimeout(() => {
      execSync("true", { stdio: "ignore" });
    }, 60_000);
  });
}
