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
    // The safe pattern pi-steering core ships (readRegularFile): a non-blocking
    // open of a writer-less FIFO returns at once, fstat says it is not a
    // regular file, and nothing is read. It must not count. The e2e test
    // creates the FIFO and passes its path: a fixture that spawned mkfifo
    // would add a subprocess count of its own.
    const fifo = process.env.PMB_E2E_CLEAN_FIFO;
    if (fifo) {
      const fd = fs.openSync(
        fifo,
        fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY,
      );
      const st = fs.fstatSync(fd);
      fs.closeSync(fd);
      if (st.isFile()) throw new Error("the FIFO was read as a regular file");
    }
    // The e2e suite asks for this proof: a count of 0 is a measurement only
    // when the reads actually ran, so a silently failing read must not pass.
    const marker = process.env.PMB_E2E_CLEAN_MARKER;
    if (marker) fs.writeFileSync(marker, `${regular.length}:${nul.length}`);
  });
}
