// Host pressure: how busy the machine was while a freeze run measured it.
//
// A block count is a count of gaps, and a descheduled process produces gaps
// that no extension caused. These readings are the third validity signal (after
// the in-process calibration loop and vanilla's own qualified blocks): they are
// recorded as numbers, judged by thresholds derived from data, and a reading the
// platform does not offer is unavailable rather than zero.

import fs from "node:fs";
import os from "node:os";

/**
 * @typedef {object} HostSnapshot
 * @property {number | null} load1 1-minute load average, null when unreadable
 * @property {number} cpus logical cpu count
 * @property {number | null} loadPerCore load1 / cpus
 * @property {number | null} cpuSome10 /proc/pressure/cpu "some" avg10, percent
 * @property {number | null} cpuFull10 /proc/pressure/cpu "full" avg10, percent
 * @property {{ steal: number, total: number } | null} cpuJiffies cumulative
 *   steal and busy jiffies of every cpu, for a run delta
 */

/** @param {string} file @returns {string | null} */
function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Parses one /proc/pressure/cpu line ("some avg10=59.79 avg60=… total=…").
 * @param {string} line
 * @returns {number | null} the avg10 percentage
 */
export function parsePressureLine(line) {
  const m = /\bavg10=([0-9.]+)/.exec(line);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

/**
 * Parses /proc/stat's "cpu " aggregate line into cumulative steal and busy
 * jiffies. Busy is every column up to and including steal: a host that is not
 * stolen is busy with someone's work (ours or another tenant's), and the ratio
 * of the two over a run says whether the guest got its cpu.
 * @param {string} text contents of /proc/stat
 * @returns {{ steal: number, total: number } | null}
 */
export function parseSteal(text) {
  for (const line of text.split("\n")) {
    if (!line.startsWith("cpu ")) continue;
    const f = line.trim().split(/\s+/).slice(1).map(Number);
    if (f.length < 8 || f.some((x) => !Number.isFinite(x))) return null;
    // user nice system idle iowait irq softirq steal guest guest_nice
    const steal = f[7];
    const idle = f[3] + (f[4] ?? 0);
    const total = f.slice(0, 8).reduce((a, b) => a + b, 0);
    return { steal, total: total - idle };
  }
  return null;
}

/**
 * The host as it is right now. Every field is best effort: a platform without
 * /proc (macOS) answers nulls, which the validity rule treats as "signal
 * unavailable", never as "quiet".
 * @returns {HostSnapshot}
 */
export function hostSnapshot() {
  const cpus = os.cpus().length || 1;
  /** @type {number | null} */
  let load1 = null;
  const loadavg = read("/proc/loadavg");
  if (loadavg) {
    const v = Number(loadavg.trim().split(/\s+/)[0]);
    if (Number.isFinite(v)) load1 = v;
  } else {
    // no /proc: os.loadavg() is 0 on Windows and a real average elsewhere
    const v = os.loadavg()[0];
    if (Number.isFinite(v) && v > 0) load1 = v;
  }
  /** @type {number | null} */
  let cpuSome10 = null;
  /** @type {number | null} */
  let cpuFull10 = null;
  const psi = read("/proc/pressure/cpu");
  if (psi) {
    for (const line of psi.split("\n")) {
      const t = line.trim();
      if (t.startsWith("some")) cpuSome10 = parsePressureLine(t);
      else if (t.startsWith("full")) cpuFull10 = parsePressureLine(t);
    }
  }
  const stat = read("/proc/stat");
  return {
    load1,
    cpus,
    loadPerCore: load1 === null ? null : load1 / cpus,
    cpuSome10,
    cpuFull10,
    cpuJiffies: stat ? parseSteal(stat) : null,
  };
}

/**
 * @typedef {object} HostPressure
 * @property {number | null} loadPerCore worst load per core seen around the run
 * @property {number | null} cpuSome10 worst "some" cpu pressure, percent
 * @property {number | null} cpuFull10 worst "full" cpu pressure, percent
 * @property {number | null} stealShare share of busy cpu time the hypervisor
 *   took during the run, 0..1
 * @property {{ before: HostSnapshot | null, after: HostSnapshot | null }} samples
 *   the raw readings, for the record
 * @property {string} platform where the numbers came from
 */

/** @param {number | null} a @param {number | null} b @returns {number | null} */
function worst(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * The pressure of a run, from a snapshot taken before the spawn and one taken
 * after the process is gone. The worst of the two is what the rule reads: a
 * quiet moment after a loaded run does not make the run quiet.
 * @param {HostSnapshot} before
 * @param {HostSnapshot} after
 * @returns {HostPressure}
 */
export function pressureOf(before, after) {
  /** @type {number | null} */
  let stealShare = null;
  if (before.cpuJiffies && after.cpuJiffies) {
    const dt = after.cpuJiffies.total - before.cpuJiffies.total;
    const ds = after.cpuJiffies.steal - before.cpuJiffies.steal;
    if (dt > 0 && ds >= 0) stealShare = Math.min(1, ds / dt);
  }
  return {
    loadPerCore: worst(before.loadPerCore, after.loadPerCore),
    cpuSome10: worst(before.cpuSome10, after.cpuSome10),
    cpuFull10: worst(before.cpuFull10, after.cpuFull10),
    stealShare,
    samples: {
      before: before ?? null,
      after: after ?? null,
    },
    platform: fs.existsSync("/proc/pressure/cpu") ? "linux/proc" : "none",
  };
}
