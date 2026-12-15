# Validation

Shadow mode keeps the full suite authoritative while recording what the planner would select. Compare failures outside the plan and track flakes and skips separately.

## Local Node shadow run

Use Node 22 in an isolated checkout with the same dependencies for both runs. Keep patches, ignored inputs, and results outside the checkout. Use an explicit base and add `--at SHA` for a clean, pinned target.

```sh
npm ci
node scripts/node-shadow.mjs --root /path/to/checkout --base BASE_SHA \
  --config auspex.json --timeout-ms 240000 > /path/to/results/case.json
```

The command saves the actual plan, observed stock inventory, argv, exit codes, test outcomes, and wall times. It runs stock discovery first and uses separate file arguments only for a verified subset. A fallback runs stock Node again and does not count toward selective recall. The first full run controls the exit code. Exit `2` means the full result could not be verified.

Use `mode`, `comparison.comparable`, and the two runs' `verified` flags when counting completed pairs. Test IDs contain the stock entry file, definition location, nested names, and occurrence. An outcome missing from one side appears with a `null` status. The command repeats each verified failing run once by default. A fail/pass change in the same mode is a flake. A failure outside the plan stays unverified until repeated in the full suite. Use `--retries 0` to keep only the first runs.

Pass `--evidence FILE` with a JSON array of records containing the exact failure `id`, a `category` from `static-graph`, `runtime-read`, `policy-config`, or `diff-range`, and a `detail` describing the evidence. The report retains uncategorized failures and evidence that did not match a failure. Review skip and todo outcomes separately.

For a batch, save a pinned base, a manifest of patches, and one result per change. Resume from the first missing result and use the recorded host load when interpreting wall times. These runs cover Node. Browser and tool checks have their own results.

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
