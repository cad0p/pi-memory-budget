// Resolving the pi binary and building the pi command line.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Extension that forces major GCs inside every measured pi (issue #3). */
export const GC_HARNESS = fileURLToPath(
  new URL("./gc-harness.js", import.meta.url),
);

/**
 * Splits a --pi value such as "node /path/cli.js" into command and args.
 * @param {string} cmd
 * @returns {{ command: string, args: string[] }}
 */
export function splitCommand(cmd) {
  const parts = cmd.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) throw new Error("--pi is empty");
  return { command: parts[0], args: parts.slice(1) };
}

/**
 * @param {string} name
 * @param {string} [pathEnv]
 * @returns {string | null}
 */
function which(name, pathEnv = process.env.PATH ?? "") {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // not here
    }
  }
  return null;
}

/**
 * Resolution order: --pi, then node_modules/.bin/pi of the cwd, then PATH.
 * @param {{ pi?: string, cwd: string }} opts
 * @returns {{ command: string, args: string[], source: string }}
 */
export function resolvePi(opts) {
  if (opts.pi) return { ...splitCommand(opts.pi), source: "--pi" };
  const local = path.join(opts.cwd, "node_modules", ".bin", "pi");
  if (fs.existsSync(local))
    return { command: local, args: [], source: "node_modules/.bin" };
  const onPath = which("pi");
  if (onPath) return { command: onPath, args: [], source: "PATH" };
  throw new Error(
    "could not find pi: pass --pi <cmd>, or install @earendil-works/pi-coding-agent in the project (node_modules/.bin/pi), or put pi on PATH",
  );
}

/**
 * The isolation flags, in command-line order. Everything a pi process would
 * otherwise pick up from the machine — discovered extensions, skills, prompt
 * templates, themes, MCP servers, AGENTS.md/CLAUDE.md — has to be off, or the
 * "vanilla" side is not a baseline and the candidate-minus-vanilla delta is
 * partly the machine.
 *
 * `aliases` are the other spellings a pi CLI may advertise for the same
 * switch. The canonical `flag` is what is passed; the aliases only decide
 * whether it is passed at all.
 * @type {ReadonlyArray<{ flag: string, aliases: string[], what: string }>}
 */
export const ISOLATION_FLAGS = Object.freeze([
  {
    flag: "-ne",
    aliases: ["--no-extensions"],
    what: "extension discovery",
  },
  { flag: "-ns", aliases: ["--no-skills"], what: "skills" },
  {
    flag: "-np",
    aliases: ["--no-prompt-templates"],
    what: "prompt templates",
  },
  { flag: "--no-themes", aliases: [], what: "themes" },
  { flag: "--no-mcp", aliases: [], what: "MCP servers" },
  {
    flag: "-nc",
    aliases: ["--no-context-files"],
    what: "AGENTS.md/CLAUDE.md discovery",
  },
]);

/** Every isolation flag, in order: what a pi that advertises all of them gets. */
export const ALL_ISOLATION_FLAGS = Object.freeze(
  ISOLATION_FLAGS.map((f) => f.flag),
);

/**
 * @typedef {object} PiRunSpec
 * @property {string[]} extensions absolute extension paths (-e)
 * @property {string | null} sessionFile session file to open, null for --no-session
 * @property {string[]} [harnessExtensions] loaded in every configuration alike, before the measured ones
 * @property {string[]} [extraArgs]
 * @property {string[]} [isolationFlags] the isolation flags to pass, from
 *   `resolveIsolation` (default: all of them). A pi that does not advertise a
 *   flag would exit on it, so what reaches the command line is the subset its
 *   own `--help` names.
 */

/**
 * @param {PiRunSpec} spec
 * @returns {string[]}
 */
export function buildPiArgs(spec) {
  const args = ["--mode", "rpc"];
  if (spec.sessionFile) args.push("--session", spec.sessionFile);
  else args.push("--no-session");
  // Isolation, in the canonical order whatever order the caller listed them in:
  // -ne explicit-only extensions, -ns skills, -np prompt templates,
  // --no-themes, --no-mcp (MCP servers would also show up as child processes),
  // -nc AGENTS.md/CLAUDE.md discovery. A subset is still a measurement (the
  // report meta names what was dropped and why), an unsupported flag is a dead
  // pi process.
  const wanted = spec.isolationFlags ?? ALL_ISOLATION_FLAGS;
  args.push(...ALL_ISOLATION_FLAGS.filter((f) => wanted.includes(f)));
  for (const e of [...(spec.harnessExtensions ?? []), ...spec.extensions])
    args.push("-e", e);
  args.push(...(spec.extraArgs ?? []));
  return args;
}

/**
 * The isolation flags a `pi --help` text advertises: exact tokens, so a flag
 * mentioned in prose ("keeps MCP tools unless…") is not mistaken for support.
 * @param {string} helpText
 * @returns {string[]} the canonical flags it names, in order
 */
export function parseAdvertisedIsolationFlags(helpText) {
  const tokens = new Set(
    helpText
      .split(/[\s,|]+/)
      .map((t) => t.replace(/[.;:]+$/, ""))
      .filter(Boolean),
  );
  return ISOLATION_FLAGS.filter(
    (f) => tokens.has(f.flag) || f.aliases.some((a) => tokens.has(a)),
  ).map((f) => f.flag);
}

/** `pi --help` per command, read at most once per process (it takes seconds). */
/** @type {Map<string, { text: string | null, detail: string | null }>} */
const helpCache = new Map();

/** For tests and for a caller that wants a fresh read. */
export function clearPiHelpCache() {
  helpCache.clear();
}

/** @param {{ command: string, args: string[] }} pi @returns {string} */
export function piKey(pi) {
  return `${pi.command}\u0000${pi.args.join("\u0000")}`;
}

/**
 * @param {{ command: string, args: string[] }} pi
 * @param {string} cwd
 * @returns {Promise<{ text: string | null, detail: string | null }>} the help
 *   text, or why it could not be read
 */
export function piHelp(pi, cwd) {
  const key = piKey(pi);
  const hit = helpCache.get(key);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    execFile(
      pi.command,
      [...pi.args, "--help"],
      { cwd, encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const text = `${stdout ?? ""}${stderr ?? ""}`;
        const out = err
          ? {
              text: null,
              detail: `\`pi --help\` failed (${err instanceof Error ? err.message : String(err)})`,
            }
          : text.trim()
            ? { text, detail: null }
            : { text: null, detail: "`pi --help` printed nothing" };
        helpCache.set(key, out);
        resolve(out);
      },
    );
  });
}

/**
 * @typedef {object} IsolationProbe
 * @property {string} name which side ("pi", "vanilla/baseline pi", "candidate pi")
 * @property {string} command
 * @property {string[]} args
 * @property {boolean} probed whether its `--help` was read
 * @property {string[]} advertised the canonical isolation flags it names
 * @property {string | null} detail why it was not probed
 */

/**
 * @typedef {object} IsolationSelection
 * @property {"probe" | "fallback"} source probe: the flags are what the pis
 *   advertise; fallback: `--help` could not be read, so every isolation flag
 *   is passed (isolation is what makes the subtraction mean something) and a
 *   pi that rejects one fails with its own exit code
 * @property {string[]} flags what to pass, in canonical order
 * @property {{ flag: string, what: string, missingFrom: string[] }[]} skipped
 * @property {IsolationProbe[]} pis
 */

/**
 * @param {{ name: string, pi: { command: string, args: string[] } }[]} sides
 * @param {string} cwd
 * @returns {Promise<IsolationProbe[]>}
 */
export async function probeIsolation(sides, cwd) {
  /** @type {IsolationProbe[]} */
  const out = [];
  for (const side of sides) {
    const help = await piHelp(side.pi, cwd);
    out.push({
      name: side.name,
      command: side.pi.command,
      args: side.pi.args,
      probed: help.text !== null,
      advertised:
        help.text === null
          ? [...ALL_ISOLATION_FLAGS]
          : parseAdvertisedIsolationFlags(help.text),
      detail: help.detail,
    });
  }
  return out;
}

/**
 * The flags to pass to every configuration of one run.
 *
 * With one pi that is what it advertises. With two (`--baseline-pi` and
 * `--candidate-pi` naming different builds) it is the intersection: the two
 * sides of a comparison must run with the same isolation, or the delta carries
 * a difference the run introduced. Nothing is dropped silently — each dropped
 * flag is reported with what it costs and which pi does not have it.
 * @param {IsolationProbe[]} probes
 * @returns {{ selection: IsolationSelection, notes: string[] }}
 */
export function selectIsolation(probes) {
  /** @type {string[]} */
  const notes = [];
  const names = probes.map((p) => p.name).join(" and ");
  const unprobed = probes.filter((p) => !p.probed);
  /** @type {IsolationSelection} */
  const selection = {
    source: unprobed.length ? "fallback" : "probe",
    flags: [],
    skipped: [],
    pis: probes,
  };
  if (unprobed.length) {
    selection.flags = [...ALL_ISOLATION_FLAGS];
    for (const p of unprobed)
      notes.push(
        `note: could not read the options of ${p.name} (${p.detail ?? "no detail"}): every isolation flag is passed, because a measurement without isolation is not a comparison. A pi that rejects one exits with the error above instead of hanging.`,
      );
    return { selection, notes };
  }
  for (const f of ISOLATION_FLAGS) {
    const missing = probes.filter((p) => !p.advertised.includes(f.flag));
    if (!missing.length) {
      selection.flags.push(f.flag);
      continue;
    }
    selection.skipped.push({
      flag: f.flag,
      what: f.what,
      missingFrom: missing.map((p) => p.name),
    });
    notes.push(
      `note: ${missing.map((p) => p.name).join(" and ")} does not advertise ${f.flag} (${f.what}): it is not passed, so ${f.what} isolation is off for every configuration and the JSON meta records it`,
    );
    if (probes.length > 1)
      notes.push(
        `note: ${f.flag} is passed to neither side — the intersection keeps ${names} on the same flag set, so a comparison cannot differ in what it isolates`,
      );
  }
  if (selection.flags.length === 0)
    notes.push(
      `warning: ${names} advertises none of the isolation flags: the run passes no isolation at all, so a candidate-minus-vanilla delta includes whatever the machine's extensions, skills, themes, MCP servers and context files cost`,
    );
  return { selection, notes };
}

/**
 * Probe and select in one step: what both orchestrators call before a run.
 * @param {{ name: string, pi: { command: string, args: string[] } }[]} sides
 * @param {string} cwd
 * @returns {Promise<{ selection: IsolationSelection, notes: string[] }>}
 */
export async function resolveIsolation(sides, cwd) {
  return selectIsolation(await probeIsolation(sides, cwd));
}

/**
 * @param {{ command: string, args: string[] }} pi
 * @param {string} cwd
 * @returns {Promise<string>} output of `pi --version` (or "unknown")
 */
export function piVersion(pi, cwd) {
  return new Promise((resolve) => {
    execFile(
      pi.command,
      [...pi.args, "--version"],
      { cwd, encoding: "utf8", timeout: 30000 },
      (err, stdout, stderr) => {
        resolve(
          err
            ? "unknown"
            : (stdout || stderr).trim().split("\n").pop() || "unknown",
        );
      },
    );
  });
}
