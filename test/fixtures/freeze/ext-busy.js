// A deliberate main-thread busy loop well over the 75 ms gate.
//
// It burns a fixed amount of *cpu*, not a fixed amount of wall time: a
// `while (Date.now() < end)` loop on a loaded runner burns whatever cpu the
// scheduler hands it in that wall window (measured here: 17-120 ms of cpu for a
// 400 ms wall loop at load 56), so the gap would not be cpu-qualified and the
// fixture would prove nothing. The cpu time is measured with
// process.threadCpuUsage and the loop is sized from it, so the block is the
// same on a quiet machine and on a busy one.
//
// What the e2e asserts is that cpu, measured directly, plus the qualification
// rule: qualified means the process's own cpu covered at least half the gap.
/** @param {number} n @returns {number} */
function spin(n) {
  let x = 1;
  for (let i = 0; i < n; i++) x = (x * 1103515245 + 12345) & 0x7fffffff;
  return x;
}

/** @returns {number | null} main-thread cpu in ms */
function cpuMs() {
  const u = process.threadCpuUsage;
  if (typeof u !== "function") return null;
  const v = u.call(process);
  return (v.user + v.system) / 1000;
}

export default function (pi) {
  pi.on("session_start", async () => {
    const target = 400;
    const c0 = cpuMs();
    if (c0 === null) {
      // no thread cpu clock: fall back to a wall-clock loop
      const end = Date.now() + target;
      while (Date.now() < end) {
        // deliberate
      }
      return;
    }
    // Size the loop from a short pass, then burn the target. The sizing pass is
    // cpu too, so the block ends up a little over the target, never under it.
    let iters = 1 << 14;
    let spent = 0;
    for (;;) {
      const a = /** @type {number} */ (cpuMs());
      spin(iters);
      spent = /** @type {number} */ (cpuMs()) - a;
      if (spent >= 25) break;
      iters *= 2;
    }
    spin(Math.max(1, Math.round((iters * target) / spent)));
  });
}
