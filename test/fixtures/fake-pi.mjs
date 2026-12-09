// Stand-in for pi in unit tests: answers RPC get_state pings, holds
// FAKE_PI_MB megabytes, optionally spawns a child holding FAKE_PI_KID_MB, and
// records its argv and pid to FAKE_PI_LOG (JSON) when set.
//
// It also behaves like a pi CLI that parses its flags, because that is what a
// mistyped isolation flag costs in production (issue #34): FAKE_PI_HELP_FLAGS
// names the isolation flags it advertises in `--help` and accepts on the
// command line (space separated; default: all of them). A flag outside that
// set is an unknown option: pi prints it on stderr and exits 1, and so does
// this. Every `--help` invocation appends a line to FAKE_PI_HELP_LOG.
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

// The buffer comes first, before anything this stand-in does with its argv: the
// measured value is this process's RSS from the moment it is spawned, and a run
// that took longer to reach the allocation printed node's own ~50 MB and failed
// the caller's "steady > FAKE_PI_MB" assertion on a loaded CI runner.
const held = Buffer.alloc(Number(process.env.FAKE_PI_MB ?? 0) * 1024 * 1024, 1);
const argv = process.argv.slice(2);
// The flag list is loaded only where it is used (the help text and the strict
// parse): a measured run must keep the module graph it always had, so this
// stand-in's startup does not change the number it is used to test.
/** @returns {Promise<ReadonlyArray<{ flag: string, aliases: string[], what: string }>>} */
const isolationFlags = async () =>
  (await import(new URL("../../src/pi.mjs", import.meta.url).href))
    .ISOLATION_FLAGS;
/** @param {ReadonlyArray<{ flag: string, aliases: string[], what: string }>} flags */
const advertisedOf = (flags) =>
  flags.filter((f) =>
    process.env.FAKE_PI_HELP_FLAGS === undefined
      ? true
      : process.env.FAKE_PI_HELP_FLAGS.split(/[\s,]+/)
          .filter(Boolean)
          .includes(f.flag),
  );
if (argv.includes("--help") || argv.includes("-h")) {
  const advertised = advertisedOf(await isolationFlags());
  if (process.env.FAKE_PI_HELP_LOG)
    fs.appendFileSync(process.env.FAKE_PI_HELP_LOG, "help\n");
  process.stdout.write(
    [
      "pi - AI coding assistant with read, bash, edit, write tools",
      "",
      "Options:",
      ...advertised.flatMap((f) => [
        `  ${f.flag}                      Disable ${f.what}`,
        ...f.aliases.map((a) => `  ${a}`),
      ]),
      "  --help, -h                     Show this help",
      "",
    ].join("\n"),
  );
  process.exit(0);
}
if (process.env.FAKE_PI_HELP_FLAGS !== undefined) {
  const flags = await isolationFlags();
  const advertised = advertisedOf(flags);
  const ok = new Set([
    ...advertised.map((f) => f.flag),
    ...advertised.flatMap((f) => f.aliases),
  ]);
  const bad = flags.filter((f) => argv.includes(f.flag) && !ok.has(f.flag))[0];
  if (bad) {
    process.stderr.write(`Error: Unknown option: ${bad.flag}\n`);
    process.exit(1);
  }
}

let kid = null;
if (Number(process.env.FAKE_PI_KID_MB ?? 0) > 0) {
  kid = spawn(
    process.execPath,
    [
      "-e",
      `const b=Buffer.alloc(${Number(process.env.FAKE_PI_KID_MB)}*1024*1024,1);setInterval(()=>b[0]++,1000)`,
    ],
    { stdio: "ignore" },
  );
}
if (process.env.FAKE_PI_LOG) {
  fs.writeFileSync(
    process.env.FAKE_PI_LOG,
    JSON.stringify({
      argv: process.argv.slice(2),
      pid: process.pid,
      kid: kid?.pid ?? null,
      cwd: process.cwd(),
      env: process.env.FAKE_PI_ENV_PROBE ?? null,
      nodeOptions: process.env.NODE_OPTIONS ?? null,
      structural: process.env.FAKE_PI_STRUCTURAL ?? null,
      freezeToken: process.env.PMB_FREEZE_TOKEN,
      offline: process.env.PI_OFFLINE ?? null,
      gcExposed: typeof globalThis.gc === "function",
      held: held.length,
    }),
  );
}
if (process.env.FAKE_PI_EXIT_AFTER_MS)
  setTimeout(() => process.exit(3), Number(process.env.FAKE_PI_EXIT_AFTER_MS));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  try {
    const m = JSON.parse(line);
    process.stdout.write(
      `${JSON.stringify({ id: m.id, type: "response", command: m.type, success: true, data: {} })}\n`,
    );
  } catch {}
});
setInterval(() => {}, 1000);
