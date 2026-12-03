// Spawns a node child and records what it sees: the freeze probe is armed by a
// one-shot token that it deletes, so the child must not see one.
import { execFile } from "node:child_process";
import fs from "node:fs";

export default function (pi) {
  pi.on("session_start", async () => {
    const out = process.env.PMB_TEST_CHILD_PROBE;
    if (!out) return;
    await new Promise((resolve) => {
      execFile(
        process.execPath,
        [
          "-e",
          "console.log(JSON.stringify({ token: !!process.env.PMB_FREEZE_TOKEN, out: !!process.env.PMB_FREEZE_OUT }))",
        ],
        (err, stdout) => {
          fs.writeFileSync(out, err ? String(err) : stdout);
          resolve(undefined);
        },
      );
    });
  });
}
