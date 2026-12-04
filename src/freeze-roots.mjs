// Owning extension roots and pi's own code, for stack attribution.

import fs from "node:fs";
import path from "node:path";
import { UsageError } from "./args.mjs";

/**
 * Owner ids the report reserves for itself. An extension whose package name is
 * one of these would otherwise be filtered out of the per-owner checks (and,
 * for `any`, take over the scenario-level block row), which is a silent PASS
 * for its own counts: refuse it instead of charging it to pi.
 */
export const RESERVED_OWNER_IDS = Object.freeze([
  "pi-core",
  "node",
  "unknown",
  "any",
]);

/**
 * The directory an event in a stack frame is charged to: the nearest
 * `package.json` directory at or above the extension file, its `node_modules`
 * included, so a dependency's cost is its user's. When there is no
 * `package.json` the extension file's own directory is the root.
 * @param {string} file absolute path of an extension passed to pi with -e
 * @returns {{ id: string, root: string }}
 */
export function extensionRoot(file) {
  const start = path.dirname(path.resolve(file));
  let dir = start;
  for (;;) {
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        const j = JSON.parse(fs.readFileSync(pkg, "utf8"));
        return {
          id: typeof j.name === "string" ? j.name : path.basename(dir),
          root: dir,
        };
      } catch {
        return { id: path.basename(dir), root: dir };
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return { id: path.basename(start), root: start };
    dir = up;
  }
}

/**
 * Roots for a set of `-e` paths, each also by realpath: pi may resolve a
 * symlinked extension path, and a stack frame always carries the real one.
 * @param {string[]} files
 * @returns {{ id: string, root: string }[]}
 */
export function extensionRoots(files) {
  /** @type {{ id: string, root: string }[]} */
  const out = [];
  for (const f of files) {
    const r = extensionRoot(f);
    if (RESERVED_OWNER_IDS.includes(r.id))
      throw new UsageError(
        `the extension at ${f} reports itself as "${r.id}", which this tool reserves for its own owners (${RESERVED_OWNER_IDS.join(", ")}): rename the package's "name" so its counts are attributable`,
      );
    out.push(r);
    try {
      const real = fs.realpathSync(r.root);
      if (real !== r.root) out.push({ id: r.id, root: real });
    } catch {
      // the extension is resolved by pi; a missing realpath is not fatal
    }
  }
  return out;
}

/**
 * Directories that are pi's own code: the package root of
 * @earendil-works/pi-coding-agent behind the resolved command, whether that is
 * a bin shim, a bundle path or a package directory. Empty when the command is
 * not a node package (the probe also matches pi frames by path shape).
 * @param {{ command: string, args: string[] }} pi
 * @param {string} cwd
 * @returns {string[]}
 */
export function piRoots(pi, cwd) {
  /** @type {string[]} */
  const candidates = [];
  /** @type {string[]} */
  const seeds = [pi.command, ...pi.args];
  for (const seed of seeds) {
    if (!seed || seed.startsWith("-")) continue;
    let p = path.resolve(seed);
    try {
      p = fs.realpathSync(p);
    } catch {
      continue;
    }
    candidates.push(p);
  }
  candidates.push(
    path.join(cwd, "node_modules", "@earendil-works", "pi-coding-agent"),
  );
  const found = new Set();
  for (const start of candidates) {
    let dir =
      fs.existsSync(start) && fs.statSync(start).isDirectory()
        ? start
        : path.dirname(start);
    for (;;) {
      const pkg = path.join(dir, "package.json");
      if (fs.existsSync(pkg)) {
        try {
          const j = JSON.parse(fs.readFileSync(pkg, "utf8"));
          if (j.name === "@earendil-works/pi-coding-agent") found.add(dir);
        } catch {
          // ignore a broken package.json
        }
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return [...found];
}
