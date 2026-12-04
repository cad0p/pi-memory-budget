// One identical rewrite and one long-lived interval at session_start:
// counted as identicalRewrites (C4) and longLivedTimers (C9). Both write
// nowhere near the repository: the e2e suite passes a scratch dir.
import fs from "node:fs";
import path from "node:path";

export default function (pi) {
  pi.on("session_start", async () => {
    const dir = process.env.PMB_E2E_C4_DIR;
    if (!dir) throw new Error("PMB_E2E_C4_DIR is not set");
    const file = path.join(dir, "alias-cache.json");
    const body = JSON.stringify({ aliases: { a: "one", b: "two" } });
    // The first write creates the file (not a rewrite); the second has
    // identical bytes and is the counted one.
    fs.writeFileSync(file, body);
    fs.writeFileSync(file, body);
    // 60 s: long-lived by the plan's 10 s threshold, and never fires in a run.
    setInterval(() => {}, 60_000);
  });
}
