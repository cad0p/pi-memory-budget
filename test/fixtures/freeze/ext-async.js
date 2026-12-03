// One async subprocess at session_start: counted as asyncSpawn (C2).
import { execFile } from "node:child_process";

export default function (pi) {
  pi.on("session_start", async () => {
    await new Promise((resolve) => {
      execFile("true", [], () => resolve(undefined));
    });
  });
}
