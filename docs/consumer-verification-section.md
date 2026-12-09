<!-- Paste this section into your repo's docs/verification.md. Replace the extension path. -->

## Memory budget

Every pi extension must stay within strict memory budgets compared with vanilla pi (`pi -ne`), on a fresh session and on long sessions. The check is [`@cad0p/pi-memory-budget`](https://github.com/cad0p/pi-memory-budget); do not copy the harness into this repo.

| Check | Budget (added RSS vs vanilla) |
|---|---|
| Steady, fresh session | <= +20 MB |
| Steady, long session (200 MB synthetic) | <= +20 MB |
| Growth with session size (2x vs 1x) | <= +5 MB more; growth proportional to the session needs a justification in the PR. The same budget applies to the opt-in rewound/rewound2x pair |
| Transient spike | <= +100 MB, and back under the steady budget within 30 s of the peak (held for 3 samples) |
| Regression vs `main` | <= +5 MB, otherwise justified in the PR |

- **CI:** the `memory-budget` step runs `pnpm exec pi-memory-budget run --extension <path> --config budget.json` on `ubuntu-latest` and fails the job on any FAIL. The report is in the job summary and the `memory-budget` artifact.
- **Before a PR that touches code loaded at startup or per session entry:** run it locally, with the `main` build as `--baseline-extension`, and paste the markdown report under `## Memory budget` in the PR body:

  ```bash
  pnpm exec pi-memory-budget run --extension ./extensions/<name>/index.ts \
    --baseline-extension <path to main checkout>/extensions/<name>/index.ts \
    --config budget.json --report memory-report.md
  ```

- **Rewind-heavy sessions:** the default matrix stays `fresh,long,long2x` for CI time. If the extension reads session entries or the session tree, add `--cases fresh,long,long2x,rewound,rewound2x` (and `compacted` when compaction handling matters) at least in the PR that touches that code. `rewound` is mostly abandoned navigate_tree branches with only about 1-2% of bytes on the active branch: an extension that accidentally uses `getEntries()` instead of the active branch stands out there even when the mostly linear `long` control looks fine. Adding all three session cases doubles the default matrix's nominal window time, so they are opt-in rather than part of the default gate.
- **Regression tests:** a fix for a memory problem lands with a test that fails on the old behaviour (for example a bound on what is retained per session entry), not only with the budget run.
- **Waivers:** a budget that cannot be met is never skipped. Put it in `budget.json` under `waivers` with a reason that links the issue; the report prints it as WAIVED with the measured value, and the PR body must say why.
- **Needs a workspace** (a vault, a repo)? Pass `--cwd` and `--env`, or a `setup` command (memory cases) / `freezeSetup` command (freeze scenarios) in `budget.json`. The two keys are separate on purpose: a hook written for the memory run's `fresh` must not silently also drive the freeze run's `fresh`.
- **What is measured:** deduplicated RSS of the pi process plus every descendant — anonymous RSS of each process plus each file mapping counted once across the tree, so a forked node child is not charged the node binary pi already maps (summed RSS is reported next to it). An extension cannot hide memory in a spawned helper. Measured after a quiescence wait (stable for 10 s, capped at `--settle-max` 120 s), with every pi process running `--expose-gc` and a GC harness so steady is retained memory, not uncollected garbage. An INCONCLUSIVE verdict (release could not be observed, never-settled reference, or vanilla's own run-to-run spread larger than the budget) fails the job like a FAIL and needs a human look, not a waiver.
- **macOS is report-only:** it has no `/proc/<pid>/smaps`, so it cannot compute the deduplicated number. A macOS run prints the same report with `REPORT-ONLY` checks and exits 0; the gate is the `ubuntu-latest` job.
- **Reading the numbers:** medians of 3 runs; RSS noise is a few MB but tens of MB on big sessions. A result within 5 MB of a budget deserves a rerun with `--runs 5` before a verdict.

## Freeze budget (report-only until the gate lands)

A pi extension must not block the main thread. `pi-memory-budget freeze` counts the events that freeze the TUI instead of timing them, so the result does not move when the machine is loaded:

| Counter | Meaning |
|---|---|
| `syncSpawn` | `spawnSync`/`execSync`/`execFileSync` on the main thread |
| `asyncSpawn` | async subprocesses started |
| `bigSyncFs` | synchronous fs reads/writes at or above 256 KiB |
| `syncNonRegularRead` | a synchronous `readFileSync`/`readSync`/`openSync` (read mode) whose target is a character device, FIFO or socket, classified before the call; `/dev/null` and a non-blocking open (`O_NONBLOCK`, the safe read-regular-file pattern) are exempt |

- `startup` is everything up to the first RPC reply (module load, factories, `session_start`, `resources_discover`); anything after it is `idle` and reported separately. A count is attributed to the extension whose `-e` path (or a dependency under its `node_modules`) is on the stack; `pi-core`, `node` and `unknown` events are reported and never charged to an extension.
- The event loop is sampled too: a gap of 20 ms up to just under 75 ms is advisory, and a gap at or over 75 ms is a qualified block only when the main thread's own CPU covered at least half of it or a counted sync call spans at least half of it (a call that merely ran near the gap is not blamed for it). The 75 ms gate comes from perception research: under 20 ms is imperceptible, about 80 ms is where detection starts, 160 ms is reliably noticed. The block count is printed with that threshold. `syncSpawn` and `syncNonRegularRead` gate unconditionally at a default of 0; a block count needs a run whose own validity signals say the host was quiet.
- **CI:** add a `freeze-check` step next to the memory one, running `pnpm exec pi-memory-budget freeze --extension <path> --config budget.json --report freeze-report.md --json freeze-report.json` on `ubuntu-latest`, and put `freeze-report.md` in the job summary. Add a `freeze` section to `budget.json` to make it a gate: the startup phase is decided per owner, `syncSpawn`, `syncNonRegularRead` and qualified blocks at or over 75 ms are hard-zero unless declared, every other counter must be declared in `freeze.expect` (use `--record` once to write what the extension does), and the exit codes are 0 pass or waived, 1 FAIL, 2 error, 3 INCONCLUSIVE. Without the section the command is report-only and exits 0.
- **A count, not a duration:** `qualifiedBlocks` fails at or over 75 ms with the CPU-or-spanning-sync qualification, so a descheduled runner cannot fake a FAIL and a blocked main thread cannot hide as noise. Do not raise `thresholds.blockMs` to make a red build go away: the perception research behind 75 ms (detection starts around 80 ms, 160 ms is reliably noticed) is the reason the number exists.
- **Scheduled check:** because a regression can arrive with a pi release rather than as a change in this repo, the repo also carries a scheduled workflow modelled on pi-subagents-tintinweb's `upstream-probe.yml` (cron plus `workflow_dispatch`, a cache key per pi version and SHA, an alarm step that files one issue with the failing step and its log tail and closes it when a later run passes). Treat it as a notification, not a build gate.
- **Fixtures before review:** prove each counter is non-vacuous with a fixture extension that violates it (`execSync` in `session_start`, an async spawn, a synchronous 2 MiB write, a sync read of a FIFO a helper writes to, a 400 ms busy loop) and a run that shows the count going from 0 to the expected number while a clean fixture stays at 0. The table separates the `startup` phase (what a gate reads) from `idle` (reported, never gated), so a background count cannot be mistaken for a startup one.
- **A count is not a duration:** a fix that makes the block shorter is not a fix; move the call off the main thread or drop it. Waivers are for counts that are provably unavoidable, with an issue link.
