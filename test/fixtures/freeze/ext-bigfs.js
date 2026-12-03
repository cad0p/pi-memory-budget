// A 2 MiB synchronous write and its read back, above the 256 KiB threshold:
// counted as bigSyncFs (C3).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export default function (pi) {
  pi.on("session_start", async () => {
    const file = path.join(os.tmpdir(), `pmb-freeze-bigfs-${process.pid}.bin`);
    fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024, 1));
    fs.readFileSync(file);
    fs.rmSync(file, { force: true });
  });
}
