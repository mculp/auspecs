# Validation

Shadow mode keeps the full suite authoritative while recording what the planner would select. Compare failures outside the plan and track flakes and skips separately.

## Local Node shadow run

Use Node 22 in an isolated checkout with the same dependencies for both runs. Keep patches and results outside the checkout. Use an explicit base and add `--at SHA` for a clean, pinned target.

```sh
npm ci
node scripts/node-shadow.mjs --root /path/to/checkout --base BASE_SHA \
  --config auspex.json --timeout-ms 240000 > /path/to/results/case.json
```

Stock authority covers direct `node --test` with default discovery and the shadow reporter. The package must declare `test: "node --test"` without test lifecycle hooks. Startup flags and Node environment overrides such as `NODE_OPTIONS` are unsupported. The command records the effective argv, working directory, and Node version. It refuses unsupported settings with exit `2` before running tests.

Stock discovery runs first. A verified subset uses separate file arguments. A fallback runs stock Node again. Before and after each attempt, the runner checks Git checkout integrity, in-checkout files and directories, and metadata such as modification times. It excludes the root `.git` internals and access times. Links must resolve through inventoried paths inside the checkout without a cycle. The operator controls external files, services, and any changes that occur and clear between snapshots. The first verified full run controls the exit code. Exit `2` means full authority is unverified.

Test IDs include the entry file and the definition and occurrence of each ancestor. `fileResults` records the process outcome of each entry file. Siblings with the same definition make identities ambiguous. Use `mode`, `comparison.comparable`, and both runs' `verified` flags for selective recall. The command repeats each verified failing run once by default. A fail/pass change in the same mode is a flake. A failure outside the plan stays unverified until repeated in the full suite. Use `--retries 0` to keep only the first runs.

Pass `--evidence FILE` with a JSON array of records containing the exact failure `id`, a `category` from `static-graph`, `runtime-read`, `policy-config`, or `diff-range`, and a `detail` describing the evidence. The report retains uncategorized failures and evidence that did not match a failure. Review skip and todo outcomes separately.

For a batch, save a pinned base, a manifest of patches, a frozen input content fingerprint, and one result per change. Resume from the first missing or unverified result. Reuse verified results only when the collector, pins, and inputs match. A fresh clone can share the content fingerprint with a prior checkout. File creation times are checked within each run. Read host load alongside local wall times. Browser and tool checks have their own results.

## Gates

1. Seeded regressions and 100 paired changes, with zero unexplained misses.
2. 30 matched pairs, median speedup of at least 20%, no p95 regression, and zero confirmed misses.
3. Local default plus 7 clean CI shadow days with positive net replay savings.
4. CI canary. Any confirmed miss rolls back to the full suite.

## Miss categories

- **Static:** import graph or dependency closure was incomplete.
- **Read:** data or asset read rules missed a dependency.
- **Config:** shared configuration or policy was missed.
- **Range:** the change range or baseline was wrong.

## CI minutes

Measure each job as `ceil(seconds / 60)`, including setup, planner, retries, and audits. Compare summed weekly minutes against the baseline of 723 rounded Linux minutes across 137 jobs in 7 days. The 272-second test step and 18 seconds of other time are medians, not per-job totals.

See [CI planning and minute replay](ci.md) for the ledger format and seven-day shadow recipe.
