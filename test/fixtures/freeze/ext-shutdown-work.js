// Sync subprocess in a session_shutdown handler. The harness extension is
// loaded first, so its handler opens the shutdown phase before this one runs;
// a count in `shutdown` proves the scenario drives the phase it gates.
import { execSync } from "node:child_process";

export default function (pi) {
  pi.on("session_shutdown", async () => {
    execSync("true", { stdio: "ignore" });
  });
}
