# pi-memory-budget

Memory budgets for [pi](https://github.com/earendil-works/pi) extensions: how much RSS an extension adds on top of vanilla pi on a fresh session and on long sessions, as a CI gate.

Extensions are loaded in-process, so whatever an extension allocates is added to every pi process. An audit on 2026-11-19 found napkin-context at +810 MB before fixes, pi-devin at about +275 MB on a 420 MB session and pi-steering at about +100 MB. Nothing in review caught it. This package measures it and fails the build.

## How it measures

For every case it starts `pi --mode rpc -ne -ns -np --no-themes --no-mcp -nc -e <extension>…` (the candidate) and the same command without `-e` (vanilla, same pi by default, same cwd, same env), one process at a time, and samples RSS every 200 ms for at least a minimum window (default 30 s). The isolation flags make the only difference between the two the extension under test: no skills, prompt templates, themes, MCP servers or context files. Which of them a run passes is what **that pi advertises in `pi --help`**, read once per pi command: pi 0.84.1 has no `--no-mcp` and exits on it, so a hardcoded list made the run impossible on the pi a consumer's lockfile pins. Each flag the pi does not advertise is printed once with what the isolation loses (skills, themes, MCP servers, …) and recorded under `meta.isolation` in the JSON, so a reader can see the isolation was partial. When `--baseline-pi` and `--candidate-pi` name different builds, both are probed and the flags passed to both are the **intersection**, with a note naming the flag one side does not have: a comparison must not isolate more on one side than on the other. An unreadable `--help` falls back to every flag and says so — isolation is what makes the subtraction mean something — and the run then fails fast with the pi's own error rather than a timeout. `--baseline-pi` and `--candidate-pi` can instead make the vanilla and candidate configurations two different pi builds; with no `--extension` at all this is a pi-versus-pi comparison for core changes.

A run first **waits for quiescence**, but never before `--settle-min` (default 30 s) has passed — pi does small amounts of work in its first half minute, and the GC harness has forced full GCs by then, identically in every configuration. Quiescence means the first point at which the trailing 10 s of total RSS has a range under 5 MB, capped by `--settle-max` (default 120 s). If the process never settles, steady is reported as *not settled* and the steady check fails with that reason. The run keeps sampling until the release after the peak is observable (peak + `spikeReleaseSeconds`, bounded), so a release is never failed just because the window ended:

- **Offline**: every pi run gets `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0` — pi's startup network work (model catalog refresh, version check, telemetry) allocates tens of MB at an unpredictable time and made the vanilla level bimodal (120–178 MB on a quiet box). With it off, vanilla settles within a few MB. `--env` overrides these if a different value is genuinely needed. Limitation: an extension whose startup itself needs the network is measured without that traffic — if its cost matters, measure it on a longer window and read the transient spike, not steady.
- **GC-normalized**: an idle pi allocates almost nothing, so left to itself V8 never runs a major GC and the settled level is whatever garbage was uncollected when allocation stopped — run-to-run noise of tens of MB. Every pi run (vanilla and candidate alike, so it cancels out) is therefore started with `--expose-gc` — passed through `NODE_OPTIONS`, which reaches node whether pi is a global launcher, a `node_modules/.bin` shim or a plain `node cli.js` — plus a tiny harness extension (`src/gc-harness.js`) that forces major GCs at start, whenever the heap has grown by ~4 MB, and periodically. *steady* measures retained memory, not GC timing. `--no-gc` disables it. Garbage only collects in the pi process itself; children are measured exactly as before. On glibc, freed V8 pages and large buffers go back to the OS promptly, so the post-GC level is observable directly; anything malloc keeps is stable across runs and simply part of the measured level.

- **the measured tree** = the pi pid plus every descendant process (recursive) — an extension cannot hide memory in a spawned helper; **main** and **children** are still reported separately for diagnosis. Two totals are read from it on every sample:
  - **deduplicated RSS (the budget metric on Linux)** — the anonymous RSS of every process in the tree plus, for each file mapping (device, inode and file offset, from `/proc/<pid>/smaps`), the largest Rss any one process in the tree has for it. A file region mapped by two processes — the node binary and the shared libraries of a forked node child, a `memfd`, a `/dev/shm` object — exists once in RAM, so it is charged once. Without this, an extension that forks node was penalised about 45–50 MB for pages it does not add while one doing the same work in-process was not (issue #10). Applied identically to vanilla, candidate and baseline, so it cancels out of every delta. Approximation: one entry per mapping start, not a per-page union, so two *overlapping but differently aligned* mappings of the same file count twice; that is at most a few MB and never happens for a node child.
  - **summed RSS** — every process's `VmRSS` added up, shared file pages counted once per process. It stays a reported column (*steady summed*, *spike summed*, and `summedSteadyMb`/`summedSpikeMb` in JSON), never a budget. On a tree that forks node it reads 30–50 MB higher.
  Every sample also carries the kernel's breakdown of the summed total from `/proc/<pid>/status`, summed over the same tree: **RssAnon** (heap, stacks, malloc arenas), **RssFile** (page-cache-backed: the session file, shared libraries) and **RssShmem**. They are diagnostic — they are what tells a real regression from a noisy machine. An unreadable `smaps` (permissions) is a hard error, never a silent fallback to summed RSS.
- **steady** = median of the settled 10 s window, **spike** = max, **released** = last sample, all in the metric the checks use; the settle search and the release observation follow the same metric. When the run-to-run steady spread exceeds a budget the report says whether the residual is RssAnon or file-backed pages, so a verdict can still be read (see *Reading the report*).
- Linux reads `/proc/<pid>/status` (`VmRSS`, plus `RssAnon`/`RssFile`/`RssShmem` for the breakdown) and `/proc/<pid>/smaps` (per-mapping Rss, for the deduplicated total). macOS uses `ps`: summed RSS only, no breakdown, and no way to see which pages processes share — see *macOS is report-only* below. Descendant processes of pi are reported separately as *children*.
- It sends RPC `get_state` every 100 ms and reports the largest response gap, as a check on event-loop blocking (reported, not budgeted).
- **allocator behaviour pinned**: every pi run gets `MALLOC_MMAP_THRESHOLD_=65536` (a glibc `mallopt` tunable; ignored on macOS). glibc's default mmap threshold is dynamic and climbs toward 32 MB, so the many large transient buffers of a 100–200 MB session load are served from malloc arenas and stay resident after `free()`. Before this, vanilla's own long-session steady RSS varied by 5–52 MB between runs with an identical post-GC heap (issue #7); with a pinned 64 KiB threshold those buffers `mmap`/`munmap` per call and the kernel takes them back promptly (vanilla long/long2x spread 1–3 MB). This does change glibc's allocation behaviour compared to a plain `pi` launch, which is acceptable because it is applied identically to vanilla, candidate and baseline — it cancels out of every delta, and what it removes is allocator retention noise, not extension cost. `--env MALLOC_MMAP_THRESHOLD_=<n>` overrides it for a run that must reproduce a user's stock environment. The **spike** check is deliberately left on raw total RSS: it is what a user actually feels, allocator retention included.
- Each configuration runs N times (default 3) and the **median** is used. RSS is noisy by a few MB, so the vanilla baseline always runs in the same job, interleaved with the candidate. The report also shows the run-to-run **steady spread** (max−min) per configuration: when the spread of the reference configuration alone exceeds a check's budget, that check is **INCONCLUSIVE** — a distinct non-zero verdict (exit code 3 when nothing else failed) — because no delta can be trusted against a baseline noisier than the budget. Rerun on a quieter machine or with more `--runs`.

Cases:

| Case | Session | In the default set? |
|---|---|---|
| `fresh` | `--no-session` | yes |
| `long` | synthetic `default`-shape session of `--session-mb` MiB (default 200) | yes |
| `long2x` | the same shape at twice that size | yes |
| `rewound` | navigate_tree-shaped session of `--session-mb` MiB | opt-in |
| `rewound2x` | rewound shape at twice that size | opt-in |
| `compacted` | compaction-heavy session of `--session-mb` MiB | opt-in |

The default set stays `fresh,long,long2x`: each additional session case costs `runs x configurations x window` wall time (3 x 2 x 30 s = 3 minutes with the defaults), so the rewind/compaction shapes are explicit opt-ins rather than a silent 100% CI-time increase for consumers that do not walk session trees.

The sessions are generated, never copied from real sessions: deterministic for a seed, size and shape, in pi's session format v3 (user and assistant messages with thinking blocks, tool calls and tool results from a few bytes to about 50 KB, branches, custom entries, labels). They are cached under `--fixtures-dir` (default `<tmpdir>/pi-memory-budget`) with the shape in the cache key, and copied for every run, because pi may write to them. `pi-memory-budget fixture --mb 200 --out f.jsonl --seed 1 --shape rewound` writes one by hand and reports total bytes versus final-active-branch bytes.

Shapes:

- `default`: the original mostly linear conversation, with rare plain branches and rare compactions. It is a control, not a model of a rewind-heavy pi session.
- `rewound`: navigate_tree-style `anchor:<name>` labels, work segments around 0.75-1 MiB, then a `branch_summary` parented on the anchor whose `fromId` is the abandoned leaf. Almost every work segment is off the final leaf-to-root branch; the active branch is the small anchor/summary chain plus a small final tail, about 1-2% of file bytes at realistic sizes.
- `compacted`: a linear session with many `compaction` entries on the active path. The final compaction is near the end and its `firstKeptEntryId` is near the tip, so most file bytes are before the compaction-aware context.

`--shape <default|rewound|compacted>` reshapes the generic `long`/`long2x` fixtures for experiments. The shape-specific `rewound`, `rewound2x` and `compacted` cases always use their own shape, so several shapes can be measured side by side in one `--cases` list.

## Budgets

Approved defaults; all in MB except the release time. Every value is "candidate minus vanilla" (medians).

| Budget | Default | Check |
|---|---:|---|
| `steadyFresh` | 20 | steady, fresh |
| `steadyLong` | 20 | steady, long (and steady rewound/compacted when those 1x cases are selected) |
| `growth2x` | 5 | delta(long2x) - delta(long), and delta(rewound2x) - delta(rewound) when selected: growth proportional to the session size |
| `spike` | 100 | max RSS of the candidate minus vanilla steady, every case |
| `spikeReleaseSeconds` | 30 | seconds from the peak until the delta is back under the steady budget for 3 consecutive samples; the run extends past the window to observe it. If it still cannot be observed (process died, caps), the check is INCONCLUSIVE — a distinct non-zero verdict, never a plain FAIL |
| `regression` | 5 | candidate minus a baseline build (`--baseline-extension`), every case, only when given |

If the candidate's own settled level is over the steady budget, the release check measures against that level (+5 MB noise) so one steady problem is not reported twice.

## Usage

```bash
pnpm add -D github:cad0p/pi-memory-budget#<sha> @earendil-works/pi-coding-agent   # before the first npm publish
pnpm add -D @cad0p/pi-memory-budget @earendil-works/pi-coding-agent               # after

pnpm exec pi-memory-budget run \
  --extension ./extensions/my-ext/index.ts \
  --baseline-extension ./main/extensions/my-ext/index.ts \
  --config budget.json --report memory-report.md --json memory-report.json
```

pi is resolved from `--pi <cmd>`, then `node_modules/.bin/pi` of `--cwd`, then `PATH`. Exit code: 0 everything passes or is waived, 1 a budget FAILs, 2 usage or runtime error, 3 no FAIL but at least one check is INCONCLUSIVE. On a platform without `/proc/<pid>/smaps` (macOS) the checks are report-only and the exit code is 0 unless the run itself failed — see *macOS is report-only*.

| Option | Meaning |
|---|---|
| `--extension <path>` | extension under test, repeatable (several are measured together) |
| `--baseline-extension <path>` | baseline build, e.g. checked out from `main`, repeatable |
| `--config <budget.json>` | budgets, waivers, env, setup hooks |
| `--cwd <dir>` | working directory of pi (a workspace or vault the extension needs) |
| `--env K=V` | environment variable for every pi process, repeatable (overrides the offline/GC/allocator defaults, e.g. `--env MALLOC_MMAP_THRESHOLD_=131072`) |
| `--runs <n>` | runs per configuration and case (default 3) |
| `--settle-min <s>` | no settle before this time; the GC harness has collected by then (default 30) |
| `--window <s>` | minimum window per run (default 30), `--steady-seconds` (default 10), `--settle-max` (default 120) |
| `--session-mb <n>` | long session size in MiB (default 200) |
| `--cases <list>` | subset of `fresh,long,long2x,rewound,rewound2x,compacted` (default `fresh,long,long2x`) |
| `--seed <n>` | fixture seed (default 1) |
| `--shape <shape>` | `default`, `rewound` or `compacted` fixture shape for the generic `long`/`long2x` cases |
| `--pi <cmd>`, `--pi-arg <arg>` | pi command and extra arguments for every process |
| `--baseline-pi <cmd>` | pi command for the vanilla reference and baseline-extension configuration (default: `--pi` resolution) |
| `--candidate-pi <cmd>` | pi command for the candidate configuration (default: `--pi` resolution) |
| `--no-gc` | do not start pi with `--expose-gc` and the GC harness (comparison runs, non-node pi) |
| `--report <md>`, `--json <json>` | outputs |
| `--warmup <n>` | discarded candidate runs per case before the measured ones, same pi/args/env/cwd/setup/fixture, never counted (default 0: steady RSS is measured after a forced-GC settle, so a first load's work is not what it reports) |
| `--fixtures-dir <dir>` | fixture cache |

The isolation flags (`-ne -ns -np --no-themes --no-mcp -nc`) are the subset of those the pi CLI advertises in `pi --help`, probed once per pi command and the same for every configuration; see *How it measures* for the intersection rule when the two sides are different builds.

A single run needs about `runs x cases x configurations x window` seconds (defaults: 3 x 3 x 2 x 30 s = 9 min). Never more than one pi process runs at a time, and every pi process (and its children) is killed on exit, SIGINT and errors.

### pi-vs-pi

Pass `--baseline-pi` and/or `--candidate-pi` without `--extension` to compare two pi builds with no extension loaded, for example a stock build against a core patch:

```bash
pi-memory-budget run \
  --baseline-pi "node /builds/pi-stock/dist/bundle/cli.js" \
  --candidate-pi "node /builds/pi-lazy-session/dist/bundle/cli.js" \
  --cases rewound,rewound2x --session-mb 100 \
  --report pi-vs-pi.md --json pi-vs-pi.json
```

The omitted side falls back to the normal `--pi` resolution. *Vanilla* is the baseline/reference build and *Candidate* the build under test; the same steady, spike, release and growth checks apply, and the vanilla absolute numbers stay in the report. `meta.pi` in JSON names both commands and versions. If `--baseline-extension` is combined with different pi builds it runs on the reference pi, so that regression number intentionally includes any pi-build difference; for extension-only regression work keep one pi version, as before.

### budget.json

```json
{
  "extensions": ["extensions/napkin-context/index.ts"],
  "env": { "NAPKIN_VAULT": "fixtures/vault" },
  "setup": { "*": "scripts/prepare-workspace.sh" },
  "budgets": { "steadyLong": 30 },
  "waivers": { "growth2x": "the index is linear in the session by design, tracked in #42" }
}
```

- Relative paths resolve against the config file; CLI options override the file. Config keys also cover `shape`, `baselinePi` and `candidatePi` with the same meaning as the CLI options, plus `warmup` — the discarded candidate runs before the measured ones, which behaves like `runs`: one key for both subcommands, with a per-subcommand default (1 for `freeze`, 0 for the memory run).
- `setup` (a command, or case name or `*` mapped to a command) runs with `sh -c` in `--cwd` before every pi process, with `PMB_CASE`, `PMB_CONFIG` (vanilla, candidate, baseline), `PMB_RUN` and `PMB_SESSION_FILE` in its environment.
- A **waiver** marks a budget as justified. It needs a non-empty reason and is reported as `WAIVED (would FAIL): <reason>` with the measured value, never skipped silently. Raising a limit in `budgets` is the other option; a waiver keeps the original limit visible.

## Freeze checks

`pi-memory-budget freeze` counts the events that freeze the TUI, per extension and per phase, instead of timing them: a count does not move when the machine is loaded, a duration does. Every regression we found was a countable shape before it was a stable timing — a `spawnSync` on the main thread at distill spawn, ~30 forks per `session_start` in autopatch, a 892 KB sync read per session in pi-fallback-provider.

```bash
pnpm exec pi-memory-budget freeze \
  --extension ./extensions/my-ext/index.ts \
  --config budget.json --report freeze-report.md --json freeze-report.json
```

The probe is preloaded into pi with `NODE_OPTIONS=--import` before any extension module is evaluated, armed by a one-shot token that it deletes before pi's own code runs (so node processes pi spawns are never probed), and writes one JSON line per event as it happens. Counted in this step:

| Counter | What it counts |
|---|---|
| `syncSpawn` | `spawnSync`, `execSync`, `execFileSync` on the main thread (all three: node's exec family does not call the exported `spawnSync`) |
| `asyncSpawn` | async subprocesses started, from node's `tracing:child_process.spawn:start` channel |
| `bigSyncFs` | `readFileSync`/`writeFileSync`/`appendFileSync`/`copyFileSync`/`readSync`/`writeSync` at or above `--big-fs-kb` (default 256 KiB) |
| `syncNonRegularRead` | `readFileSync` (path or fd), `readSync` (fd) or `openSync` with a read mode whose target `statSync`/`fstatSync` says is a character device, a FIFO or a socket, classified **before** the call. `/dev/null` and a non-blocking open (`O_NONBLOCK`) are exempt |
| `identicalRewrites` | a `writeFileSync`/`fs.writeFile`/`fs.promises.writeFile` under the agent dir or cwd, file up to 4 MiB, whose bytes equal the file's current content: mtime churn with no new bytes (the alias cache rewritten every session) |
| `longLivedTimers` | `setTimeout`/`setInterval` with a delay of at least 10 s on the main thread, **still armed when the phase ends**: the shape of a per-child scheduler or a distill tick that outlives the session |
| `providerRegistrations` | `registerProvider`/`registerNativeProvider`/`unregisterProvider` calls on `Object.getPrototypeOf(ctx.modelRegistry.runtime)`, from the harness extension's first `session_start`. Factory-time registrations happened before any session, so they are reported as the state count `providerState` (the runtime's configured/stored provider set at the first `session_start`), candidate minus vanilla |
| `snapshotRebuilds` | `updateModelSnapshot` calls on the same prototype. A rebuild with no extension frame (pi defers it) is charged to the owner of the last registration that queued it |
| `moduleEvals` / `moduleReEvals` | **evaluations** of a file inside an extension root, not requests to load one, from three channels. `vm.runInThisContext` (jiti's transpiled `.ts`/ESM path): every call runs the file, so every call is an evaluation. `tracing:module.import`: node publishes it for every `import()` call *before* the ESM module-map lookup, and an ESM URL evaluates at most once per realm, so only the first import of a resolved file is an evaluation — N importing edges of one dependency are 1 evaluation and never a re-evaluation. `tracing:module.require`: published for every `require()` call including `require.cache` hits, so only a resolved file that is **not** in `require.cache` is an evaluation, and a deleted cache entry required again is a real re-evaluation that still counts. The first evaluation of a file is reported; every later one is also a re-evaluation, the never-acceptable class (pi's loader caches one cwd) |

The freeze runner sets `JITI_FS_CACHE=false` so every run transpiles from the same state. That flag moves the **advisory timings**, and one thing about the counts: with the cache off jiti evaluates its own transpiler (`jiti/dist/babel.cjs`, inside the extension's root and therefore charged to it), so a run's total can be one module higher — a module body that really runs. It does not change how a **dependency** is counted: `moduleEvals`/`moduleReEvals` count evaluations, not import requests and not transpile passes, so a dependency imported from several edges is 1 evaluation and 0 re-evaluations with the cache off (the runner's default) and on (`--env JITI_FS_CACHE=1`). Before issue #32 part 2 they did not, which is why a consumer's CI could need `--env JITI_FS_CACHE=1` to get honest module counts; that override is no longer needed.

`syncNonRegularRead` is a never-acceptable class because the call need not return: on 2026-12-09 a pi session froze twice when steering rules called `readFileSync` on the path a `gh --body-file /dev/stdin` command passes. Inside pi, `/dev/stdin` is pi's own raw-mode terminal (in RPC mode, its RPC pipe), so a read-to-EOF never returns and the main thread blocks forever; a FIFO with no writer blocks inside `open()` the same way. `bigSyncFs` keys on size, and the size of that read is unknown, while `qualifiedBlocks` needs the call to return before a gap can be sampled. The type is read without opening the target — `statSync` follows `/dev/stdin` to `/proc/self/fd/0`, `fstatSync` answers for an fd — and the event is written **before** the call, so a read that never returns is still counted. Two exemptions, both of them shapes that cannot block. `/dev/null`: its read returns EOF at once by definition, it is the routine `stdio: "ignore"` target, and it is matched by device number so the `/dev/stdin` -> `/dev/null` chain is exempt too. A non-blocking open (`O_NONBLOCK`, numeric flags only — string flags cannot express it): that is the fix for this class, not an instance of it. The pattern pi-steering core ships, `openSync(path, O_RDONLY|O_NONBLOCK|O_NOCTTY)` then `fstatSync(fd).isFile()` then `close`, returns at once on a writer-less FIFO, a terminal or a socket and reads nothing; charging it would make the safe fix fail the gate. A read that does go through is still counted by the `readSync`/`readFileSync(fd)` wrappers whatever the fd was opened with (on an `O_NONBLOCK` fd it returns EAGAIN instead of blocking; the counter records the call, not the kernel's answer). `/dev/zero` (a read that never ends), `/dev/random` and a tty (reads that wait for input) are counted: their shape is the freeze. One extra `stat` per synchronous open/read on the main thread is the cost, paid only by a diagnostic run; a stack is captured only on a hit.

The pi-internal counters cannot be wrapped from outside the process: a harness extension (`src/freeze-harness.js`) is loaded with `-e` in **every** run, candidate and vanilla alike, before the measured extensions. It is not in the measured roots, so its own work attributes as `pi-core`/`unknown` and cancels in the subtraction; it also carries the scenario commands (`/pmb-reload`, `/pmb-fire-timers`). When it cannot reach `ctx.modelRegistry.runtime`, it says so and the run is INCONCLUSIVE (exit 3), never a silent 0.

Phases: `startup` ends at the first RPC `get_state` reply (pi answers only after sessions are bound), so it covers module load, factories, `session_start` and `resources_discover`; everything after it is `idle` and reported separately, never mixed into startup. The probe closes the phase itself, on a complete JSON line whose `type` is `response`; there is no runner-side fallback cut, because the runner measures from spawn and the probe from process start, and a cut across two clocks would silently charge idle work to startup. If the probe never sees a reply, every event stays in `startup`, the report says the startup counts are an upper bound, and none of them is gate-able. An event's owner is the nearest `package.json` directory of the `-e` path it came from, its `node_modules` included (a dependency's cost belongs to its user); events with no extension frame are reported as `pi-core`, `node` or `unknown` and are never charged to an extension. Limitation: a dependency hoisted outside that directory (a pnpm store path, a global install) cannot be traced to its user, so it lands in `unknown` — the call sites are printed for the reviewer. The module counters resolve a relative id and a bare `require` id from a requiring file inside an extension root, but not a bare `import` specifier (`@scope/pkg`): resolving one would cost a resolution for every module the process imports, and jiti and node publish a resolved path for an extension's own files.

The probe also samples the event loop (default every 10 ms, `--sample-ms`) and bands the gaps: 20 ms up to just under 75 ms is **advisory**, and a gap at or over 75 ms is a **qualified block**. 75 ms is the owner-approved gate, from perception research: under 20 ms is imperceptible, about 80 ms is where detection starts, 160 ms is reliably noticed, 200 ms and up everyone notices. Two things make a gap a block:

- **the extension's own sync call at or over the gate** (`spawnSync`/`execSync`/`execFileSync`, a large sync fs read or write). The call's own duration is the gap, measured directly, so no sampler and no scheduler can hide it, and the block counts on any host. `syncSpawn` counts the call and `bigSyncFs` counts its size, neither says how long it blocked: the block row is that second claim, and it is why declaring a 2 MiB read does not excuse a 200 ms freeze. A call owned by `pi-core`, `node` or `unknown` is never charged this way either.
- **a gap the process's own CPU covered at least half of**, with no sync call behind it. This is the shape a busy loop has. It is the one count that depends on the host: a descheduled process makes gaps with no help from any extension, so it is judged only on runs whose own validity signals say the host was quiet, and only when it repeats (see *Valid runs and the block gate*).

Scenarios: `fresh` (`--no-session`), `resume` (a copy of a generated session fixture), `turn` (one RPC `prompt` answered by the scripted provider, phase closed at `agent_end`) and `child` (that turn calls the `Agent` tool, and the phase closes at the child's first model request: exactly what a child costs to start), plus the driven phases `reload` (`ctx.reload()`, re-evaluating the extension set), `shutdown` (`new_session`, then stdin close, so pi's `session_shutdown` handlers run and the process exits), and `timer` (each long-lived timer armed during startup is fired once). Each scenario runs vanilla pi and the candidate pi sequentially, never concurrently, without the GC harness (its forced major GCs would trip the block sampler), offline and with the same isolation flags as the memory run. A scenario gates the phase it drives: `fresh`/`resume` read `startup`, `turn` reads `turn`, `child` reads `child`, `reload` reads `reload`, `shutdown` reads `shutdown`, `timer` reads `timer`; everything outside that phase is reported and never decides the scenario's build. The freeze run defaults to **2 runs per configuration** (`--runs`): the block gate needs a repeat to confirm a CPU-only block, and one run could never do it.

```bash
pnpm exec pi-memory-budget freeze --extension <path> [--scenarios fresh,resume,reload,shutdown,timer] [--runs <n>]
  [--warmup <n>] [--idle-ms <ms>] [--session-mb <n>] [--big-fs-kb <n>] [--sample-ms <ms>]
  [--seed <n>] [--shape <default|rewound|compacted>] [--pi <cmd>] [--pi-arg <arg>]
  [--env K=V] [--config <budget.json>] [--cwd <dir>] [--report <md>] [--json <json>] [--record]
  [--profile] [--profile-dir <dir>]
```

**With a **`freeze` section** in `budget.json the run is a gate; without one it stays report-only.** The gate reads the **scenario's own phase** (see *Scenarios* above), candidate minus vanilla, per owner — background work that lands in `idle` or another phase is reported and never decides a build. Each extension has a maximum per counter; `syncSpawn`, `syncNonRegularRead` and `qualifiedBlocks` are **never-acceptable classes** whose default is 0, so they gate even if an extension declares nothing. The block row is the one whose measured count is not zero for every clean extension: on ubuntu-latest pi blocks its own main thread past the 75 ms gate in every run (158-175 ms measured, unattributed, no sync call behind it), so loading a clean extension moves the candidate-minus-vanilla count by one. `--record` may declare that measured count, which turns the row into a ratchet — a regression adds a whole block on top and fails — while a block a sync call of the extension spans is never recorded and stays deterministic evidence.

```json
{
  "freeze": {
    "scenarios": ["fresh", "resume"],
    "defaults": { "syncSpawn": 0, "qualifiedBlocks": 0 },
    "expect": {
      "my-ext": { "fresh": { "asyncSpawn": 1, "bigSyncFs": 0 } }
    },
    "thresholds": { "blockMs": 75, "bigSyncFsKb": 256 },
    "repeat": 2,
    "waivers": {
      "my-ext.fresh.syncSpawn": "the workspace build moves off the main thread in my-ext#12"
    }
  }
}
```

- `defaults` apply to every extension and scenario. `expect.<extension>.<scenario>.<counter>` declares what the extension actually does; the extension id is the `package.json` name its `-e` path resolves to (what the report calls the owner).
- Exceeding a maximum **FAILs**. Meeting it **PASSes**. Beating it **PASSes** with `can be tightened to N`, so the number ratchets down instead of drifting up. A counter that is non-zero and **undeclared** FAILs with `declare the expected count` — a budget must not silently ignore a count nobody thought about.
- `qualifiedBlocks` is the scenario-level count of qualified blocks at or over `thresholds.blockMs` (default 75 ms, the owner-approved perception gate). Gaps of 20 ms up to just under the gate stay advisory in the report and never gate. How it decides — and when it refuses to — is the subject of the next section. The count is banded at the gate the run is judged by; a config whose `blockMs` differs from the band a run used is refused rather than silently judged at the wrong number.
- A **waiver** keyed `<extension>.<scenario>.<counter>` needs a non-empty reason and is printed as `WAIVED (would FAIL): <reason>` with the measured count. A waiver that no longer fires is reported as unused, never kept silently.
- `pi-core`, `node` and `unknown` are printed for context and **never** charged to an extension.
- **`--record`** writes the measured counts into `freeze.expect` (a read-modify-write of the file you passed, every other key untouched) so onboarding is one command and a reviewable diff. It refuses to record when the startup phase was never closed, and it will not record a never-acceptable class: declaring `syncSpawn: 1` (or a `syncNonRegularRead`) would switch the hard-zero default off with nobody deciding it, so those are printed for a human to declare or waive deliberately. A block count the run could not confirm is reported the same way, with the signal that stood in the way: the run measured no maximum, so nothing is written. A block a sync call of the extension spans is likewise reported and never written: it is deterministic evidence that the main thread was blocked, not a budget line.
- **Exit codes**: 0 pass or waived, 1 FAIL, 2 usage/runtime error (a probe that did not load, a config that does not validate), 3 INCONCLUSIVE — a counter could not be measured (the startup phase was never closed, or the host could not confirm a block) and no verdict is invented from an upper bound. `--record` exits on what it could record, never on the run's verdict: the counters that are undeclared on a first run are exactly the ones it exists to write, so judging them would be circular. **1** means a human must act — it refused to record a measured never-acceptable count (a `syncSpawn`, a `syncNonRegularRead`, or a block the extension's own sync call spans); **3** means the host could not measure something (a block to confirm on a quiet machine) and it recorded the rest; **0** means everything it set out to record it recorded. Every skip is printed with its reason.

**Warm-up.** `--warmup <n>` (default **1**) runs n discarded runs of the candidate before the measured runs of each scenario — same pi, arguments, environment, cwd, `freezeSetup` hook and fixture copy — and throws the results away. It exists because the first-ever load of a graph pays jiti's cold transpile once per cache directory (measured on pi-steering's graph: 1902 ms startup cold against 1022 ms warm). Counts do not care, but the two signals derived from wall time do (the block counts and the probe's calibration ratio), so on a fresh CI runner the first run of a job is the one most likely to show a startup block and a calibration ratio the host did not cause — and it is the run whose block count a consumer is asked to declare or waive. It warms the candidate only: vanilla loads no extension graph, so a warm-up for it would spend a run to warm nothing the delta can see. `--warmup 0` turns it off. A warm-up is never counted and never gated, and it is recorded in `meta.warmup` (count, per-run duration, exit status, first reply) so a reader can see the numbers were taken after it.

One caveat, stated rather than implied: the freeze runner forces `JITI_FS_CACHE=false`, and with jiti's file cache off there is no transpiled artifact to persist — every run transpiles, warm or cold — so a warm-up cannot pre-warm that cache. What it still warms is everything else a first load pays: the extension's sources in the OS page cache, and any per-machine state the extension itself writes on its first run. A consumer who passes `--env JITI_FS_CACHE=1` (pi-steering does; since issue #32 part 2 it no longer buys honest module counts, only the transpile cache in play) puts that cache in play, and then the warm-up does remove that cost from the measured runs. `meta.warmup.jitiFsCache` records which of the two situations a report was produced in.

A warm-up that ends before its idle tail, or whose probe never loads, is a **hard error** with its exit code and stderr (exit code 2), never a silent skip: a warm-up nobody checks could stop warming anything, and the numbers would quietly go back to being one-off-inflated.

### Valid runs and the block gate

Every other counter here is load-independent: a `spawnSync` is a `spawnSync` whether the box is idle or at load 60. A gap is not. A descheduled process shows 300 ms gaps with almost no CPU, and on a loaded machine vanilla pi's own startup blocks and unblocks run to run, so a one-run gate on a gap would fail clean code — measured on a 10-core box at load 20-70, vanilla's own startup qualified 0-4 blocks per run.

So the block gate enforces only on a run that measures its own validity. Three signals, all recorded in the report and the JSON (`validity` per scenario, per run, per signal), all read from the run itself:

| Signal | What it measures | Why it decides |
|---|---|---|
| `calibration` | the probe times a fixed amount of CPU work (sized by CPU time, never wall time) at the start and after the first RPC reply; a ratio of wall to CPU over the limit is the host keeping the main thread off a core | an extension cannot inflate or deflate it |
| `vanillaBlocks` | the **spread** of vanilla pi's own qualified blocks across the job's runs, with no extension loaded | the same measurement, on the same code, one process earlier. A quiet host gives the same count every run; a loaded one gives an erratic count. Deliberately **not** an absolute maximum: on ubuntu-latest vanilla counts one >=75 ms startup block in every single run while the host is idle (load 0.09-0.55, pressure 0-4.8 %, 133-175 ms), so a "vanilla counted 0" rule would make every CI run INCONCLUSIVE and the gate would never enforce anything |
| `cpuPressure`, `load`, `steal` | `/proc/pressure/cpu` some/full avg10, `/proc/loadavg` per core and the hypervisor's share of busy CPU during the run | the machine, not the code |

A run is **valid** when every signal the platform offers is under its limit; a signal the platform does not offer (no `/proc/pressure` on macOS) is *unavailable*, never assumed quiet. Then:

- a block **the extension's own sync call at or over the gate** spans fails the build on any host, valid or not, one run or ten: its duration is deterministic evidence, and pi's own calls (or a dependency hoisted out of the extension root) are never charged to a consumer;
- a block **with only CPU behind it** fails only when at least `freeze.repeat` (default 2) valid runs each saw it. One sighting is a hiccup, not a regression;
- a block seen but not confirmable — too few valid runs, or a count only one run saw when the rule needs two — makes the row **INCONCLUSIVE** and the exit code **3**, with the signal that stood in the way named in the note (`invalid host: ...`);
- **no block at all** is a PASS whatever the host was: nothing seen is nothing to confirm.

The thresholds are numbers with runs behind them, not taste:

```json
"validity": {
  "calibrationRatio": 3,
  "vanillaQualifiedBlocks": 0,
  "cpuPressureSome10": 20,
  "cpuPressureFull10": 5,
  "loadPerCore": 1.5,
  "stealShare": 0.05
}
```

They were read off two measured data sets: the limits the data supports, not the tightest numbers that could be typed in.

| Where | Runs | Load per core | cpu pressure some / full | Calibration wall/cpu | steal | Vanilla qualified blocks | Verdict |
|---|---:|---:|---:|---:|---:|---:|---|
| ubuntu-latest CI (4 vCPU), clean and busy fixtures, two collections | 48 | 0.09-0.55 | 0.0-4.8 / 0.0 | 1.00-1.23 | 0.0 | 1 in every run (spread 0) | VALID |
| 10-core box at load 20-70 | 12 | 2.0-6.1 | 40.9-79.9 / 0.0-41.3 | 1.6-6.2 | 0.0 | 0-4 (spread up to 4) | INVALID |

The signal therefore needs at least two runs: a single run measures no spread, so there the signal is recorded as *unavailable* (never as an absolute maximum, and never as quiet) and the other signals judge the run alone. That is why the freeze command defaults to `--runs 2` and warns when a config's `runs` leaves fewer.

That contrast is why the vanilla signal reads a spread rather than an absolute maximum: on the CI runner pi blocks its own main thread past the 75 ms gate during startup in *every* run, on an idle host (133-175 ms across two 24-run collections, owner `any`, no call site: this is pi's own synchronous startup work, not a subprocess), while the box's own count is erratic. `calibrationRatio` is likewise not the "tightest" of the three host signals — 3 sits above the CI maximum of 1.23 and below the box's 6.2, but what pushes the box's runs to INVALID is load and pressure, the signals that actually separate the two hosts.

The table is reproducible: `.github/workflows/freeze-validity.yml` (manual dispatch) runs the freeze command repeatedly and prints exactly these rows with `tools/validity-table.mjs`. `freeze.validity` overrides any threshold where a host is known to be noisier or quieter; a missing seam stays unavailable whatever the number.

With a `freeze` section the report header is `## Freeze check: PASS|FAIL|INCONCLUSIVE` and a **Gate** table follows: one row per owner/scenario/counter with measured, expected and verdict, then the evidence tables, so a FAIL points at the call site that produced the count and, for a sync fs event, at the path it read.

```bash
pnpm exec pi-memory-budget freeze --extension <path> --config budget.json --record
``` Every counted class is proven non-vacuous in the e2e suite by a fixture extension that violates exactly that class (`test/fixtures/freeze/`): `execSync` in a TypeScript `session_start` (through an ESM named import, which is what `syncBuiltinESMExports` makes visible), an async `execFile`, a 2 MiB `writeFileSync` plus its read back, a `readFileSync` of a FIFO a helper writes to (so it completes, and reading a regular file or `/dev/null` stays 0), a 400 ms busy loop, an identical rewrite plus a 60 s interval, a provider registered at `session_start` (plus its snapshot rebuilds), and fixtures that must count nothing. A TypeScript fixture is also the proof that `vm.runInThisContext` sees the evaluation. A pi that dies before the idle tail ends is reported with its exit code and signal, never smoothed into a normal-looking report.

`setup` in `budget.json` drives the memory cases and its keys are validated against them; the freeze scenarios read `freezeSetup` instead (`{"*": "…"}` or a key per scenario, `fresh`/`resume`). Two keys, not one: a hook written for the memory run's `fresh` must not silently also drive the freeze run's `fresh`.

The scripted provider (`src/freeze-provider.js`) is an extension, not a pi-ai import: it registers a custom `pmb` api whose `streamSimple` answers from an in-process FIFO (`PMB_HARNESS_SCRIPT`, one text or tool call per request), so turn/child runs are offline and deterministic. It is loaded before the measured extensions and excluded from the measured roots, so its own registration cancels against vanilla. The `child` scenario needs an extension that owns an `Agent` tool (pi-subagents); vanilla has none, so its child run answers a plain turn and the candidate-minus-vanilla delta is the child cost. A child session reuses the parent process but gets its own session id: the harness closes the `child` phase when a request arrives from a different id, never when the parent's `Agent` tool merely returned.

`--profile` is the attribution tool, not a check: while the startup phase is open the probe runs a V8 `inspector` `Profiler` at 1 ms, stops it when the phase closes, and writes the `.cpuprofile` into `--profile-dir` (default: the fixture dir); `meta.profiles` names the file each run produced. Nothing is counted or gated by it, and no verdict changes. `.github/workflows/profile-startup.yml` collects one on `ubuntu-latest` (label a PR `profile-startup`, or run it from the Actions tab) with the clean fixture. It is deliberately not scheduled: a profile is a diagnostic.

That profile is how vanilla pi's own startup block got attributed: on an idle ubuntu-latest runner the 133–175 ms the gate reports is 174.5 ms of one uninterrupted module-loading turn — 113.1 ms of pi's bundled chunks, 38.8 ms of node ESM compilation, 22.6 ms native (GC, `ModuleWrap`). pi loads its ESM bundle through `require` (`loadESMFromCJS` → `importSyncForRequire`), so 13 chunks are compiled and evaluated before the event loop turns again. Inside pi the cost is the markdown/math stack, the model catalog and its zod schemas, shiki grammar registration, jiti's fs layer and session services — chunk names are content-hashed per build and pi ships no sourcemaps, so a profile is read by function name and chunk, not by source file.

### Freezing regressions in CI

A consumer repo runs the freeze check in the same job as its memory check, on every pull request:

```yaml
- name: Freeze check
  run: >
    pnpm exec pi-memory-budget freeze
    --extension ./extensions/my-ext/index.ts
    --config budget.json --report freeze-report.md --json freeze-report.json
- if: always()
  run: cat freeze-report.md >> "$GITHUB_STEP_SUMMARY"
```

and, because public-repo CI is free and a regression can arrive with a pi release rather than as a change in the repo, it also carries a scheduled workflow modelled on pi-subagents-tintinweb's `upstream-probe.yml`: a cron trigger plus `workflow_dispatch`, one label (`freeze-probe`), a cache key per pi version and SHA, the probe body in its own steps, and an alarm step that files one issue (or comments on the open ones) with the failing step and its log tail, and closes it when a later run passes. The scheduled run is a notification, not a build gate.

The isolation flags a freeze run passes are the same ones the pi advertises in `pi --help` (see *How it measures*), so the check runs on the pi a consumer's lockfile pins, and `meta.isolation` in the JSON records what was dropped. A pi that exits before answering the first RPC `get_state` is a hard error: the run stops with pi's exit code and stderr tail (exit code 2) instead of waiting out the ready timeout, because a CLI that rejected an argument and a pi that hung are different failures and only one of them is worth waiting for.

## Reading the report

```
## Memory budget: FAIL

### Case: long

| Check | Vanilla | Candidate | Delta | Budget | Result |
|---|---:|---:|---:|---:|---|
| steady added RSS, long | 262.5 | 305.3 | +42.8 | <= +20 MB | FAIL |
| transient spike over vanilla steady, long | 262.5 | 305.3 | +42.8 | <= +100 MB | PASS |
| back under the steadyLong budget after the spike, long | | | 0.0 s | <= 30 s | PASS |
```

- *Vanilla* and *Candidate* are medians in MB (steady for the steady check, candidate max for the spike) **in the metric the checks used**, which the paragraph above the tables names: deduplicated RSS on Linux, summed RSS where that is all the platform can measure (and then the checks are report-only). *Delta* is what the extension adds.
- A second table per case lists steady, **steady summed** (the same window on summed RSS), the run-to-run steady spread, spike, **spike summed**, released, children steady, the max ping gap, the steady **RssAnon/RssFile/RssShmem** breakdown with its own **anon/file/shmem spread**, and post-GC **heapUsed/heapTotal/external/arrayBuffers** from the GC harness. All of it is diagnostic. The gap between *steady* and *steady summed* is the shared file-backed memory the tree maps once: a large *children* value with a small gap means the child is mostly mapping what pi already maps, and a large gap with *children* near zero would mean the dedupe is over-merging (it should not happen: anonymous memory is never deduplicated).
- A large vanilla *spread* explains an INCONCLUSIVE verdict, and the breakdown says where it lives. Spread in **RssAnon** with a flat heapTotal is allocator retention or a genuine allocation difference; spread in **RssFile** is this machine's page cache (the session file and shared libraries) moving under host I/O pressure, not the measured process's retention — the note on the affected check says which, by comparing the anon spread against the budget.
- Every session case also prints `MB retained per MB of session (vanilla)`: vanilla steady divided by the generated fixture size. It is informational, never a budget, and is the quickest way to see pi-core scaling (for example a rewind-heavy file retained almost in full versus a lazily loaded one).
- *Growth with session size* compares the long and long2x deltas. When rewound and rewound2x are selected, a second row makes the same comparison for the rewound shape under the same `growth2x` budget. A FAIL means the extension's memory scales with the session: fix it, or justify it in the PR.
- JSON (`schema: pi-memory-budget/1`) has the same checks plus aggregates and the raw RSS samples of every run (`[t seconds, rss MB, children MB, anon MB, file MB, shmem MB, dedup MB]`: summed RSS first, the deduplicated total last; the breakdown and the deduplicated total are null where the platform cannot read them). `meta.metric` is `dedup` or `rss`, `meta.reportOnly` says whether the checks decided anything, `meta.fixtures` records each fixture's shape, target size and actual bytes, `meta.pi` records the reference/candidate pi commands and versions, `meta.isolation` records the isolation flags that were passed and the ones that were skipped (with the pi that does not advertise them, so partial isolation is never implied), and every run carries `steadyMb`/`spikeMb` in that metric plus `summedSteadyMb`/`summedSpikeMb`.

### macOS is report-only

macOS has no `/proc/<pid>/smaps` and no way to see which pages two processes share, so it cannot compute the number the budgets are on. It keeps measuring summed RSS and printing the full report, but the checks are **REPORT-ONLY**: each one shows the verdict a Linux run would have given (`REPORT-ONLY (would FAIL): …`) and decides nothing. The exit code is 0 unless the run itself failed (tool error, exit 2); **INCONCLUSIVE included**, because there is no verdict to be unsure about — a noisy macOS box must not fail a job for a number it cannot compute. Pass/fail comes from the Linux run: the `ubuntu-latest` CI job in this repo and in every consumer.

The platform seam `PMB_PLATFORM` exists only so the non-Linux behaviour can be tested on Linux (it switches the sampler to the `ps` path and the checks to report-only); it is not a user option.

## CI

```yaml
- run: pnpm install --frozen-lockfile
- name: Memory budget
  run: >
    pnpm exec pi-memory-budget run
    --extension ./extensions/my-ext/index.ts
    --config budget.json
    --report memory-report.md --json memory-report.json
- if: always()
  run: cat memory-report.md >> "$GITHUB_STEP_SUMMARY"
- if: always()
  uses: actions/upload-artifact@v4
  with: { name: memory-budget, path: "memory-report.*" }
```

Run it on `ubuntu-latest` (stable numbers, and the only place the deduplicated metric exists): that job is the gate. A macOS job can run the same command for information, but its report is report-only and its exit code never fails the build. Use the same pi version for the candidate and the baseline: pi is a devDependency, so both are covered by the lockfile. Copy the "Memory budget" section from [docs/consumer-verification-section.md](docs/consumer-verification-section.md) into your `docs/verification.md`.

## Development

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test
PMB_E2E=1 pnpm test:e2e     # real pi, ~15 minutes; CI runs it on ubuntu and macOS
```

The e2e thresholds are deliberately loose where RSS noise is involved and tight where the metric is deterministic (see the "Green means" list in [docs/verification.md](docs/verification.md)): the forked-node-child case asserts summed > +35 MB, deduplicated < +25 MB and a gap > 20 MB, because a fresh node child's *own* anonymous RSS is ~14 MB on a quiet machine (5 MB buffer plus the runtime) — that memory is real and stays in the deduplicated number; what disappears is the ~33 MB of node binary and shared libraries it maps, which is what the issue was about. Vanilla's deduplicated steady must equal its summed steady within 1 MB: one process shares nothing with itself, so that is a direct check of the dedupe arithmetic against the kernel's `VmRSS`.

Plain ESM with JSDoc types, no build step. See [docs/verification.md](docs/verification.md) for the checklist. License: MIT.
