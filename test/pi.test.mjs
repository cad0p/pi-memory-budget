// Unit tests for pi.mjs: the command line, and the isolation flags a pi CLI
// actually advertises (issue #34). No real pi runs here: the stand-in in
// test/fixtures/fake-pi.mjs advertises a configurable set and rejects what it
// does not advertise, exactly like the CLI does.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ALL_ISOLATION_FLAGS,
  buildPiArgs,
  clearPiHelpCache,
  ISOLATION_FLAGS,
  parseAdvertisedIsolationFlags,
  piHelp,
  resolveIsolation,
  selectIsolation,
} from "../src/pi.mjs";

const fakePiSource = fileURLToPath(
  new URL("./fixtures/fake-pi.mjs", import.meta.url),
);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmb-pi-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/**
 * A pi stand-in under its own name, advertising `advertised` (all of them when
 * omitted) and rejecting the rest. Each test gets its own script, because the
 * help cache is keyed by command + args, as it is in production.
 * @param {string} name
 * @param {string[]} [advertised] the isolation flags it advertises and accepts
 * @returns {{ command: string, args: string[], helpLog: string }}
 */
function fakePi(name, advertised) {
  const script = path.join(dir, `${name}.mjs`);
  const helpLog = path.join(dir, `${name}.help.log`);
  fs.writeFileSync(
    script,
    [
      `process.env.FAKE_PI_HELP_LOG = ${JSON.stringify(helpLog)};`,
      advertised
        ? `process.env.FAKE_PI_HELP_FLAGS = ${JSON.stringify(advertised.join(" "))};`
        : "",
      `await import(${JSON.stringify(pathToFileURL(fakePiSource).href)});`,
      "",
    ].join("\n"),
  );
  return { command: process.execPath, args: [script], helpLog };
}

test("parseAdvertisedIsolationFlags: exact tokens, so prose is not support", () => {
  const help = [
    "Options:",
    "  --no-extensions, -ne           Disable extension discovery",
    "  --no-skills, -ns               Disable skills discovery and loading",
    "  --no-prompt-templates, -np     Disable prompt template discovery",
    "  --theme <path>                 Load a theme file (MCP tools stay on)",
    "  --no-themes                    Disable theme discovery",
    "  --no-mcp                       Disable built-in MCP support",
    "  --no-context-files, -nc        Disable AGENTS.md discovery",
  ].join("\n");
  assert.deepEqual(parseAdvertisedIsolationFlags(help), ALL_ISOLATION_FLAGS);
  // pi 0.84.1: no --no-mcp. Everything else stays, and the reference to "MCP"
  // in another option's description is not mistaken for it.
  const old = help
    .split("\n")
    .filter((l) => !l.includes("--no-mcp"))
    .join("\n");
  assert.deepEqual(parseAdvertisedIsolationFlags(old), [
    "-ne",
    "-ns",
    "-np",
    "--no-themes",
    "-nc",
  ]);
  // A long-only spelling still grants the switch.
  assert.deepEqual(
    parseAdvertisedIsolationFlags("  --no-skills   Disable skills\n"),
    ["-ns"],
  );
  assert.deepEqual(parseAdvertisedIsolationFlags(""), []);
});

test("buildPiArgs: the selected isolation flags, in canonical order, never more", () => {
  const base = { extensions: ["/a.ts"], sessionFile: null };
  assert.deepEqual(buildPiArgs(base).slice(3, 9), ALL_ISOLATION_FLAGS);
  assert.deepEqual(
    buildPiArgs({ ...base, isolationFlags: ["-nc", "-ne"] }).slice(3, 5),
    ["-ne", "-nc"],
  );
  assert.deepEqual(buildPiArgs({ ...base, isolationFlags: [] }), [
    "--mode",
    "rpc",
    "--no-session",
    "-e",
    "/a.ts",
  ]);
});

test("resolveIsolation: the flags the pi advertises, probed once per command", async () => {
  const fx = fakePi("all");
  const one = await resolveIsolation([{ name: "pi", pi: fx }], dir);
  assert.equal(one.selection.source, "probe");
  assert.deepEqual(one.selection.flags, ALL_ISOLATION_FLAGS);
  assert.deepEqual(one.selection.skipped, []);
  assert.deepEqual(one.notes, []);
  // The pi pays for one --help, not one per scenario or per run.
  await resolveIsolation([{ name: "pi", pi: fx }], dir);
  const calls = fs.readFileSync(fx.helpLog, "utf8").trim().split("\n");
  assert.equal(calls.length, 1, "pi --help ran once for this command");
});

test("resolveIsolation: a flag the pi does not advertise is dropped, and said so", async () => {
  const fx = fakePi("no-mcp", ["-ne", "-ns", "-np", "--no-themes", "-nc"]);
  const { selection, notes } = await resolveIsolation(
    [{ name: "pi", pi: fx }],
    dir,
  );
  assert.equal(selection.source, "probe");
  assert.deepEqual(selection.flags, [
    "-ne",
    "-ns",
    "-np",
    "--no-themes",
    "-nc",
  ]);
  assert.deepEqual(selection.skipped, [
    { flag: "--no-mcp", what: "MCP servers", missingFrom: ["pi"] },
  ]);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /does not advertise --no-mcp \(MCP servers\)/);
  assert.match(notes[0], /MCP servers isolation is off/);
});

test("resolveIsolation: two pis get the intersection, so the comparison stays like-for-like", async () => {
  const reference = fakePi("ref");
  const candidate = fakePi("cand", ["-ne", "-ns", "-np", "--no-themes", "-nc"]);
  const { selection, notes } = await resolveIsolation(
    [
      { name: "vanilla/baseline pi", pi: reference },
      { name: "candidate pi", pi: candidate },
    ],
    dir,
  );
  assert.deepEqual(selection.flags, [
    "-ne",
    "-ns",
    "-np",
    "--no-themes",
    "-nc",
  ]);
  assert.deepEqual(selection.skipped, [
    { flag: "--no-mcp", what: "MCP servers", missingFrom: ["candidate pi"] },
  ]);
  assert.ok(
    notes.some((n) => /candidate pi does not advertise --no-mcp/.test(n)),
    notes.join("\n"),
  );
  assert.ok(
    notes.some((n) => /passed to neither side/.test(n)),
    notes.join("\n"),
  );
  // Each side is named in the probe record, so a reader sees which pi is which.
  assert.deepEqual(
    selection.pis.map((p) => [p.name, p.advertised.length]),
    [
      ["vanilla/baseline pi", 6],
      ["candidate pi", 5],
    ],
  );
});

test("resolveIsolation: an unreadable --help falls back to every flag, explicitly", async () => {
  const script = path.join(dir, "no-help.mjs");
  fs.writeFileSync(
    script,
    'process.stderr.write("Error: Unknown option: --help\\n");process.exit(1);\n',
  );
  const { selection, notes } = await resolveIsolation(
    [{ name: "pi", pi: { command: process.execPath, args: [script] } }],
    dir,
  );
  assert.equal(selection.source, "fallback");
  assert.deepEqual(selection.flags, ALL_ISOLATION_FLAGS);
  assert.equal(selection.pis[0].probed, false);
  assert.match(String(selection.pis[0].detail), /pi --help/);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /every isolation flag is passed/);
});

test("selectIsolation: advertising none of the flags is a loud warning, not a silent fallback", () => {
  const { selection, notes } = selectIsolation([
    {
      name: "pi",
      command: "pi",
      args: [],
      probed: true,
      advertised: [],
      detail: null,
    },
  ]);
  assert.deepEqual(selection.flags, []);
  assert.equal(selection.skipped.length, ISOLATION_FLAGS.length);
  assert.ok(
    notes.some((n) => /^warning: .*passes no isolation at all/.test(n)),
  );
});

test("piHelp: a help body is read once per command and reused", async () => {
  const fx = fakePi("cache");
  const first = await piHelp(fx, dir);
  assert.match(String(first.text), /--no-mcp/);
  const second = await piHelp(fx, dir);
  assert.equal(first, second, "the same cached read");
  clearPiHelpCache();
});
