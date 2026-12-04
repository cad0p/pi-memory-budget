// Spawning lifecycle shared by the memory and freeze runs: one tracked set of
// pi processes, a process-group kill, and a bounded stop.

/** @type {Set<import("node:child_process").ChildProcess>} */
const live = new Set();
let hooksInstalled = false;

/** @param {number} ms */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Registers a spawned pi process so it can be killed on exit. @param {import("node:child_process").ChildProcess} child */
export function track(child) {
  live.add(child);
}

/** Forgets a stopped pi process. @param {import("node:child_process").ChildProcess} child */
export function untrack(child) {
  live.delete(child);
}

/** @param {import("node:child_process").ChildProcess} child @param {NodeJS.Signals} sig */
export function killGroup(child, sig) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig); // pi is spawned detached: its own process group
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  }
}

/** Kills every pi process still alive. Safe to call repeatedly. */
export function killAll() {
  for (const c of live) killGroup(c, "SIGKILL");
}

/** Installs exit and signal hooks once, so no pi process is orphaned. */
export function installCleanupHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on("exit", killAll);
  for (const sig of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"])) {
    process.on(sig, () => {
      killAll();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
}

/**
 * Stops one pi process: close stdin (a clean quit), then SIGTERM the group,
 * then SIGKILL, each with a deadline. The group kill also takes down any
 * extension child process still running.
 * @param {import("node:child_process").ChildProcess} child
 */
export async function stopChild(child) {
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  killGroup(child, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (
    child.exitCode === null &&
    child.signalCode === null &&
    Date.now() < deadline
  )
    await sleep(50);
  if (child.exitCode === null && child.signalCode === null) {
    killGroup(child, "SIGKILL");
    const d2 = Date.now() + 3000;
    while (
      child.exitCode === null &&
      child.signalCode === null &&
      Date.now() < d2
    )
      await sleep(50);
  }
  // also take down any straggler in the group (extension child processes)
  killGroup(child, "SIGKILL");
  untrack(child);
}
