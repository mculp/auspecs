# Validation

Shadow mode keeps the full suite authoritative while recording what the planner would select. Compare failures outside the plan; separate flakes and skips.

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
