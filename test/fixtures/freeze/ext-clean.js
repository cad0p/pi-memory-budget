// Nothing freeze-worthy: a session_start handler that touches no subprocess and
// no large file. Every counted class must be 0 for this fixture, including
// syncNonRegularRead: a regular file and /dev/null are exactly the reads that
// must NOT be counted (the class is a read of a terminal, FIFO or socket).
import fs from "node:fs";

export default function (pi) {
  pi.on("session_start", async () => {
    const started = Date.now();
    if (started < 0) throw new Error("unreachable");
    fs.readFileSync(new URL("./package.json", import.meta.url));
    fs.readFileSync("/dev/null");
  });
}
