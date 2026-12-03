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
- **Needs a workspace** (a vault, a repo)? Pass `--cwd` and `--env`, or a `setup` command, in `budget.json`.
- **What is measured:** deduplicated RSS of the pi process plus every descendant — anonymous RSS of each process plus each file mapping counted once across the tree, so a forked node child is not charged the node binary pi already maps (summed RSS is reported next to it). An extension cannot hide memory in a spawned helper. Measured after a quiescence wait (stable for 10 s, capped at `--settle-max` 120 s), with every pi process running `--expose-gc` and a GC harness so steady is retained memory, not uncollected garbage. An INCONCLUSIVE verdict (release could not be observed, never-settled reference, or vanilla's own run-to-run spread larger than the budget) fails the job like a FAIL and needs a human look, not a waiver.
- **macOS is report-only:** it has no `/proc/<pid>/smaps`, so it cannot compute the deduplicated number. A macOS run prints the same report with `REPORT-ONLY` checks and exits 0; the gate is the `ubuntu-latest` job.
- **Reading the numbers:** medians of 3 runs; RSS noise is a few MB but tens of MB on big sessions. A result within 5 MB of a budget deserves a rerun with `--runs 5` before a verdict.
