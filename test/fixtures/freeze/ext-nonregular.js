// A synchronous read of a FIFO that a helper writes to: the shape that froze a
// pi session twice on 2026-12-09, when steering code called readFileSync on the
// path a `gh --body-file /dev/stdin` command passes. Inside pi, /dev/stdin is
// pi's own terminal (or its RPC pipe), and a read-to-EOF never returns.
//
// The helper is what makes this read return, so the fixture proves the counter
// without hanging the suite. PMB_E2E_FIFO names a FIFO the test created; the
// writer opens it for writing, which is the only thing that unblocks open().
import { spawn } from "node:child_process";
import fs from "node:fs";

export default function (pi) {
  pi.on("session_start", async () => {
    const fifo = process.env.PMB_E2E_FIFO;
    if (!fifo) throw new Error("PMB_E2E_FIFO is not set");
    const writer = spawn("sh", ["-c", 'printf pmb > "$PMB_E2E_FIFO"'], {
      stdio: "ignore",
    });
    const text = fs.readFileSync(fifo, "utf8");
    if (text !== "pmb") throw new Error(`fifo read ${JSON.stringify(text)}`);
    await new Promise((resolve) => writer.on("close", resolve));
  });
}
