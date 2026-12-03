// A synchronous subprocess on the main thread during session_start, written as
// a TypeScript extension with an ESM named import: it must be counted as
// syncSpawn, which also proves the probe's syncBuiltinESMExports() reaches
// named imports evaluated by pi's TypeScript loader (jiti).
import { execSync } from "node:child_process";

export default function (pi: {
  on: (event: string, fn: () => Promise<void>) => void;
}) {
  pi.on("session_start", async () => {
    execSync("true", { stdio: "ignore" });
  });
}
