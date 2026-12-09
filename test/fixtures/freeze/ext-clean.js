// Nothing freeze-worthy: a session_start handler that touches no subprocess and
// no large file. Every counted class must be 0 for this fixture, including
// syncNonRegularRead: a regular file and /dev/null are exactly the reads that
// must NOT be counted (the class is a read of a terminal, FIFO or socket).
import fs from "node:fs";

export default function (pi) {
  pi.on("session_start", async () => {
    const started = Date.now();
    if (started < 0) throw new Error("unreachable");
    const regular = fs.readFileSync(new URL("./package.json", import.meta.url));
    const nul = fs.readFileSync("/dev/null");
    // The e2e suite asks for this proof: a count of 0 is a measurement only
    // when the reads actually ran, so a silently failing read must not pass.
    const marker = process.env.PMB_E2E_CLEAN_MARKER;
    if (marker) fs.writeFileSync(marker, `${regular.length}:${nul.length}`);
  });
}
