# Verification checklist: pi-memory-budget

What must be true before a change to this repo merges, and how to prove it.

## Freeze gate

`pi-memory-budget freeze` gates the startup phase on counts, and is green when:

- `syncSpawn` is 0 for every extension that does not declare a maximum (a fixture calling `execSync` in `session_start` must FAIL with exit 1 and name the extension and its call site);
- `syncNonRegularRead` is 0 for every extension that does not declare a maximum (a fixture doing a `readFileSync` of a FIFO a helper writes to must count exactly one and FAIL with exit 1; a regular file and `/dev/null` must count 0, because a read of those cannot block, and so must a non-blocking `openSync(..., O_RDONLY|O_NONBLOCK|O_NOCTTY)` + `fstatSync` + `close` of a writer-less FIFO — that is the safe pattern, and charging it would fail the fix);
- every other counted class is declared in `freeze.expect`, and a count below its maximum prints `can be tightened to N` rather than passing silently;
- `qualifiedBlocks` is either a confirmed count at or under its maximum, or (when the host was too loaded to judge, or the block was seen in fewer runs than `freeze.repeat`) an INCONCLUSIVE row with exit 3 and the invalidating signal in the note. Never a FAIL on a loaded host, never a PASS for a block that could not be confirmed. The default maximum is 0, and on ubuntu-latest even a clean extension measures 1 (pi's own startup blocks past the gate there, 158-175 ms, unattributed): `--record` declares that measured count so the row becomes a ratchet, and the CI instrument asserts the pair (clean PASSes with its recorded count, the 400 ms fixture exits 1);
- a block a **counted sync call of the extension** spans fails on any host: `execFileSync("sleep", ["0.4"])` in `session_start` must FAIL, with the call in the evidence table, whatever the load. A large sync fs call over the gate counts the same way (it blocks for its own duration, which the size-based `bigSyncFs` counter does not measure), and a call owned by `pi-core`, `node` or `unknown` is never charged this way;
- every counter is non-vacuous: `test/fixtures/freeze/` has one fixture per counted class (`ext-sync.ts`, `ext-async.js`, `ext-bigfs.js`, `ext-nonregular.js`, `ext-rewrite-timer.js`, `ext-provider.js`, `ext-busy.js`, `ext-sync-block.js`, `ext-smallfs.js`, `ext-clean.js`), and the e2e suite asserts a count of 0 where nothing offends and a FAIL where one does;
- the validity signals are printed for every run (calibration, vanilla's own block-count spread, cpu pressure, load per core, steal) with their thresholds, so "we did not decide" can be checked instead of trusted. Vanilla's own qualified blocks are a spread, not an absolute maximum: ubuntu-latest measured one >=75 ms startup block in all 24 runs on an idle host, so an absolute rule would make every CI run INCONCLUSIVE;
- the report's Validity prose prints the block row's own verdict (PASS with nothing to confirm, INCONCLUSIVE with exit 3, FAIL with exit 1), never a second opinion next to the Gate table; a zero delta on a host that could not decide says that the candidate and vanilla both counted and the subtraction cancelled;
- a platform without `/proc` (macOS) leaves the pressure signals unavailable, which is never read as quiet: the calibration and vanilla's own blocks still decide, and the thresholds are the same.

The thresholds in `freeze.validity` are derived from two data sets, both reproducible with `.github/workflows/freeze-validity.yml` and `tools/validity-table.mjs`: ubuntu-latest CI (quiet, all runs VALID) and a 10-core box at load 20-70 (all runs INVALID). A change to a threshold must paste the new table into the PR.

## CI gates

CI (`.github/workflows/ci.yml`) runs the `test` job on `ubuntu-latest` and `macos-latest`; the contexts are `test (ubuntu-latest)` and `test (macos-latest)`. The job runs, in order:

1. `pnpm install --frozen-lockfile`
2. `pnpm lint` (biome)
3. `pnpm typecheck` (`tsc --noEmit`, `checkJs`)
4. `pnpm test` (unit tests, offline, a few seconds)
5. `PMB_E2E=1 pnpm test:e2e`: the real CLI against a real pi (devDependency) and the fixture extensions in `test/fixtures` (`test/e2e.test.mjs` for the memory run, `test/freeze-e2e.test.mjs` for the freeze checks).

The two validators (`validate-package-version`, `validate-release-pr`) only check version and changelog conventions. Correctness lives in the `test` matrix, so both `test` contexts are required checks.

The `macos-latest` job runs the same commands but its budget checks are report-only (no `/proc/<pid>/smaps`, so no deduplicated metric): its CLI exits 0 on what would be a FAIL on Linux, and the e2e test asserts exactly that. The gate is `test (ubuntu-latest)`.

**Green means:**

- lint, typecheck and unit tests pass on both OSes;
- every freeze counter is proven non-vacuous: `ext-sync.ts` (a TypeScript extension with an ESM named `execSync` import in `session_start`) is counted as exactly one `syncSpawn` in the startup phase and attributed to `fx-freeze`, `ext-async.js` as one `asyncSpawn`, `ext-bigfs.js` as two `bigSyncFs` events at 2048 KiB each, `ext-nonregular.js` as exactly one `syncNonRegularRead` of a FIFO that a helper writer opens (the helper is its one `asyncSpawn`; without the writer the read would never return, which is the point of the class), `ext-rewrite-timer.js` as exactly one `identicalRewrites` (the second write has identical bytes) and one `longLivedTimers` (a 60 s interval still armed at the startup close), `ext-provider.js` as one `providerRegistrations` with at least one `snapshotRebuilds` and a numeric `providerState` under `any` (a missing `ctx.modelRegistry.runtime` must produce an INCONCLUSIVE `@seam` row, not a 0; a TypeScript fixture also proves `vm.runInThisContext` sees the evaluation), `ext-smallfs.js` (64 KiB) and `ext-clean.js` as zero (the clean fixture reads its own regular `package.json` and `/dev/null`, so `syncNonRegularRead: 0` is a measurement rather than an absence of reads), `ext-busy.js` (a 400 ms busy loop) as a block at or over the 75 ms gate whose 400 ms of own CPU is measured, with `qualified` asserted to follow the rule (CPU covering at least half the gap) rather than a quiet runner, and `ext-child-env.js` as an `asyncSpawn` whose node child sees no `PMB_FREEZE_*` variable (the one-shot token is gone). The freeze report says `## Freeze check: REPORT-ONLY`, the JSON schema is `pi-memory-budget/freeze/3`, and the resume scenario loads a generated 20 MiB session with no candidate-owned event. The `turn` scenario is proven end to end: the scripted provider answers one prompt, its own sync spawn lands in the `turn` phase on candidate and vanilla alike (so the phase was open and is not charged to the extension), and the extension's startup counts are untouched. The `child` phase is exercised by the pi-subagents consumer job, which owns the `Agent` tool and a fixture project whose `general-purpose` agent uses the scripted model. The driver scenarios are proven end to end: `ext-reload-work.js` (a factory-time `execSync`) is re-evaluated inside `reload` (one `moduleReEvals` and one `syncSpawn` there, the first load's spawn in `startup`, none in `shutdown`), `ext-timer-work.js` (a 60 s timeout whose callback spawns) reports one `longLivedTimers` in `startup` and its `syncSpawn` only in `timer` when the harness fires it, and `ext-shutdown-work.js` (a `session_shutdown` handler spawning) counts in `shutdown` with pi exiting 0 and the idle tail not marked truncated. Do not widen these: a count that moves means the probe lost its seam, not that the box was busy;
- the e2e run shows that `ext-pass.js` (about 5 MB) passes with exit 0, `ext-leak.js` (about 60 MB) fails the steady budget with exit 1 and is WAIVED (exit 0) when the config carries a reason, `ext-grow.js` (memory proportional to the session) fails `growth2x`, pi loads the generated fixture with the same entry count, and no pi process is left behind;
- the deduplicated metric (issue #10) is right, on the same run:
  - `ext-fork-5mb.js` forks a node child holding 5 MB. Asserted on the medians of 2 runs: **summed** delta over vanilla > +35 MB (the old metric, which charges the child the node binary pi already maps), **deduplicated** delta < +25 MB, and the gap between the two > 20 MB. The numbers are not tighter because a fresh node child's own anonymous RSS is ~14 MB here (5 MB buffer + runtime) and that memory is real; only the ~33 MB of shared file-backed pages disappear. Do not widen these to make a flake go away: a smaller gap means the dedupe stopped working, a larger deduplicated delta means anon memory leaked;
  - vanilla (one process, nothing shared with itself) has deduplicated steady within 1 MB of summed steady on both `fresh` and `long`: a direct check of the dedupe arithmetic against the kernel's `VmRSS`;
  - with `PMB_PLATFORM=darwin` (the test seam) the CLI measures through `ps`, prints `## Memory budget: REPORT-ONLY`, keeps `wouldBe: FAIL` on a check that measured +60 MB, and exits 0 where the Linux run exits 1.

Every measured pi runs with `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1` and `PI_TELEMETRY=0` (startup network work made the vanilla level bimodal), and no settle is accepted before `--settle-min` (default 30 s). Steady is GC-normalized since #3: every pi process runs with `--expose-gc` and the harness extension in `src/gc-harness.js`, so the margin being measured is retained memory, not uncollected garbage. On top of that, a check whose reference configuration (vanilla, or the baseline extension for `regression`) has a run-to-run steady spread larger than the check's own budget is INCONCLUSIVE — the CLI then exits 3 (no FAIL) — instead of turning baseline noise into a red-herring PASS or FAIL. A runner flake should therefore show as INCONCLUSIVE, never as a wrong verdict.

If an e2e assertion flakes on a runner, do not widen it silently: the margins are 5 MB (pass) against 20 MB budget and 60 MB (fail) against it, and the GC harness keeps steady noise in the low MB range. A flake means the measurement got noisier than that: check the run-to-run spread in the JSON report (`aggregates.<case>.<config>.steadySpreadMb`) and investigate the sampler or the window first.

## Offline gates (before pushing)

```bash
pnpm lint && pnpm typecheck && pnpm test
```

Every commit must pass these three. Do not edit `CHANGELOG.md` or the version on feature branches (the validator rejects it); user-facing notes go in the PR body under `## Release notes`.

## Independent review

A second reviewer (human or agent) who did not write the change checks:

- the budget numbers against the approved defaults (README table, `DEFAULT_BUDGETS`, the vault note `open-source/github/pi-memory-budget/_about`), and that the checks read the metric those numbers were approved for — deduplicated RSS on Linux (issue #10), with summed RSS still reported and macOS report-only;
- that waivers can never be silent: a waiver without a reason is refused, and a waived check is still printed with its measured value;
- that no pi process can be orphaned (exit, SIGINT, errors) and that at most one pi process runs at a time;
- that fixtures contain no real session content, and that the rewind/compaction shapes imitate entry structure only (anchors, summaries, compaction checkpoints) rather than copying a private session;

## Live proof, by change type

| Change | Proof |
|---|---|
| Sampler, runner, settle/window logic | run `pi-memory-budget run` with `--runs 1` on a known extension, compare against `grep VmRSS /proc/<pid>/status` plus the `task/*/children` descendants, taken by hand at the same moment; check `pgrep -f -- "--mode rpc"` is empty afterwards |
| The deduplicated metric, the settle metric, the report-only mode | one real run on an extension that forks node (`napkin-context` on a real vault, `--runs 3 --cases fresh`): the report names the metric, the *steady summed*/*spike summed* columns are above the deduplicated ones by roughly the child's file-backed RSS, and the spike delta drops by that amount against a previous summed run (issue #10: +86.6 summed vs +40.5 deduplicated on napkin-context). Vanilla's deduplicated steady must equal its summed steady (single process). Then the same command with `PMB_PLATFORM=darwin`: verdict `REPORT-ONLY`, exit 0. Per-sample cost: `readRss` reads `smaps` for every process in the tree; on a 260 MB node process with a node child it is ~8 ms median (16 ms worst) per 200 ms sample, and a fresh pi (~50 MB, 113 mappings) ~1–3 ms — well inside the interval |
| Fixture generator | `pi-memory-budget fixture --mb 5 --out f.jsonl`, open it with `pi --mode rpc --session f.jsonl -ne` and RPC `get_entries`: the count must equal the generator's entry count (the e2e test automates this); two runs with the same seed must be byte-identical (`cmp`) |
| Fixture shapes (`rewound`, `compacted`) | `pi-memory-budget fixture --mb 12 --out f.jsonl --shape rewound` prints the active-branch bytes against the total; the unit tests load the result through pi's own `parseSessionEntries` + `SessionManager.inMemory` and assert `getBranch().length === stats.activeBranchEntries`, an active branch around 1-2% of bytes, `branch_summary` entries parented on `anchor:` labels with an abandoned `fromId`, and that `compacted`'s `buildContextEntries()` starts at the final compaction. After a change that affects session loading or the report, run `--cases rewound,rewound2x,compacted` on a real extension (it needs the concurrent-memory-job rule above to be satisfied) and paste the report |
| pi-vs-pi (`--baseline-pi`/`--candidate-pi`) | two pi builds, no `--extension`: the report header names both commands and versions, the *Vanilla* column is the reference build, the checks are the same steady/spike/release/growth set, and `MB retained per MB of session (vanilla)` is printed per session case |
| Budgets, evaluation, report | unit tests plus one real run with a waiver and one without, pasting both reports in the PR |
| Freeze gate (`freeze` section) | unit tests: every config typo refused, undeclared non-zero FAILs, at-maximum PASSes, below-maximum PASSes with the ratchet note, waiver WAIVED with its reason, unused waiver reported, `pi-core`/`node`/`unknown` never produce a check, an unclosed startup phase is INCONCLUSIVE rather than a verdict, and `--record` round-trips the config (refusing an unclosed run and a never-acceptable class). Live: `ext-sync.ts` exits 1 undeclared, 0 once declared, 0 and `WAIVED (would FAIL)` with a reason; `--record` on `ext-async.js` writes `expect` that the next run passes with; `ext-clean.js` passes on `fresh,resume`; the block gate agrees with the measured qualified count |
| Freeze probe, attribution, phases | `pnpm test` covers the preload probe against plain node (an `execSync` attributed to the fixture's `package.json` root, a 120 ms CPU loop at or over the 75 ms gate, a 2 MiB sync write counted and 64 KiB not, a FIFO read/open/readSync counted and a regular file, `/dev/null`, a write-only open and a non-blocking open of a writer-less FIFO not, an unarmed process writing nothing, and the banding itself asserted on synthetic events: a 30 ms CPU gap is recorded and stays advisory, a 90 ms gap with 4 ms of CPU is over the gate but unqualified, so it is not a gate candidate) and `measureFreeze` against the fake pi. The live proof is `PMB_E2E=1 node --test test/freeze-e2e.test.mjs` on both OSes, plus one run against the owner's real extension set with `--json`, where the `pi-core` and `node` rows must be the only ones left after the fixtures pass |
| Freeze report | a run's markdown must name the phase of every count and list the blocks with their duration, CPU and attribution; a `--runs 2` run must print the same counts twice (that is what "deterministic" means here) |
| pi version bump (devDependency) | full e2e on both OSes; if the session format changed, update `src/fixture.mjs` against pi's `docs/session-format.md` |
| Before the first publish | `npm pack --dry-run --json` lists `src`, `docs`, `README.md`, `CHANGELOG.md`, `LICENSE`; install the git dependency into a scratch project and run the CLI from `node_modules/.bin` |

## Memory budget of this package

The CLI itself is not loaded into pi. It is a separate Node process and adds nothing to the pi processes it measures.
