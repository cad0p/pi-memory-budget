// A synchronous fs operation under the 256 KiB threshold: it must NOT be
// counted, or the threshold would be meaningless.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export default function (pi) {
  pi.on("session_start", async () => {
    const file = path.join(
      os.tmpdir(),
      `pmb-freeze-smallfs-${process.pid}.txt`,
    );
    fs.writeFileSync(file, "x".repeat(64 * 1024));
    fs.readFileSync(file);
    fs.rmSync(file, { force: true });
  });
}
