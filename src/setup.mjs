// The per-case setup hook, shared by the memory and freeze runs.

import { spawn } from "node:child_process";

/**
 * Runs a setup command with sh -c in the working directory pi will use. The
 * command sees PMB_CASE, PMB_CONFIG, PMB_RUN and PMB_SESSION_FILE.
 * @param {string} command
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<void>}
 */
export function runSetup(command, cwd, env) {
  return new Promise((resolve, reject) => {
    const p = spawn("sh", ["-c", command], {
      cwd,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    p.on("error", reject);
    p.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`setup command failed (exit ${code}): ${command}`)),
    );
  });
}
