# CI planning and minute replay

## Plan an event

Run the pinned Auspecs CLI from a trusted checkout. Point it at the exact clean worktree that CI will test.

```sh
node bin/auspex.js --json --root DIR --config FILE \
  --ci-event EVENT.json --ci-context CONTEXT.json
```

Use full lowercase commit IDs in the normalized event JSON.

- Push uses `{"name":"push","before":"…","head":"…","forced":false,"created":false}`. The planner verifies that `before` is an ancestor and diffs `before..head`.
- Pull request uses `{"name":"pull_request","base":"…","head":"…","forced":false}`. `base` is the event's target tip and `head` is the tested SHA. The planner diffs from their unique merge base. Set `forced: false` only when the caller can verify the PR update was nonforced.
- Manual dispatch always uses the stock suite. A forced update, new branch, missing or shallow history, or ambiguous range also uses stock. CI planning uses locally available Git objects.

The calling CI code must verify event provenance and the source repository and ref before writing the event file. Supply a protected context file outside the tested checkout. It contains `eventSha256` and `configSha256` over the exact file bytes, the current `policy` digest, and `predecessor` with `sha`, `policy`, `conclusion`, and `approved`. All digests are lowercase SHA-256. Define the policy digest from the pinned planner, inventory and rules, runner settings, and required check policy. Keep it stable while those inputs are unchanged.

Look up the authoritative predecessor for push `before` or the PR merge base. Set `approved: true` only if a trusted source shows the exact commit ran every required prerequisite and finished successfully under the same policy in the approved workflow context. Use the authoritative attempt and treat unknown, skipped, failed or cancelled checks as ineligible. The context records this verification. Protect it from changes by tested code. Auspecs verifies file digests, ancestry, and the predecessor's SHA, approval, conclusion and policy. The selector makes no network queries for proofs.

CI scope planning verifies the audit through both the exact predecessor and the tested head. It checks committed path history, including changes later reverted, and rechecks declared impacts against each tree. Use an audited config tracked in both trees. When both proofs hold, selection uses the genuine event range plus the always-run checks. A selective run alone cannot approve the next predecessor.

CI checks links in the effective checkout, including ignored directories, on the first scoped push and later pushes. A symbolic link needs a direct, tracked regular target inside the tree. Regular files with multiple hard links use stock because their other names can be outside the audited tree. The only exception is for regular files at recognized object and metadata paths in Git's verified private object store at the checkout root. This includes the single multi-pack index and split commit graph chains and shards. The walk still inspects other paths and symbolic links. Use stock when a link cannot be verified or when an alias and an unresolved import or reader prevent verifying the affected checks. The predecessor proof keeps the live alias evidence alongside its tracked snapshot. The planner checks decoded file URLs for links and uses strict syntax for verified read rules.

The command emits the usual Plan JSON. CI range plans use `refs.mode` of `ci-push` or `ci-pull_request`. `refs.mergeBase` is the start of the selected range. Use the stock command on full mode, planner error, invalid output, an empty selection, or a selection the adapter cannot run safely. Verify effective test discovery and all required checks before accepting a subset. Run selected paths as literal arguments alongside required browser, tool, and other checks. A plan alone confers no test status.

## Replay job minutes

```sh
node scripts/ci-minutes.mjs test/fixtures/ci-minutes.json
node scripts/ci-minutes.mjs LEDGER.json
```

The ledger has `stock` and `candidate` arrays of `{ "id": "repo/run/attempt/job", "kind": "suite", "seconds": 120.01 }` records. Use actual execution IDs for measured jobs and unique synthetic IDs for counterfactual jobs. Record each job's complete runner elapsed seconds, including setup through teardown, with no queue time. Include failed and cancelled jobs that used a runner. Mark separate planner, retry, audit and other jobs as `planner`, `retry`, `audit` and `other`. For work inside a job, include its time in that job's elapsed duration once. Duplicate identical records count once per ledger, while conflicting records fail the replay. A shared physical job may appear in both scenarios and contributes once to each.

The report rounds every job up separately, then reports summed minutes, counts by kind and `netSavedMinutes` from the supplied stock and candidate ledgers. The 137-job, 723-minute historical Linux week is reference metadata. To evaluate a comparable measured week, reconcile all stock job attempts with billing records and supply those jobs as `stock`. Use a candidate ledger for the same week's workloads, runner class, and check requirements. For the historical week, use its individual job records if available and verify that they total 137 jobs and 723 minutes. Label savings from estimated candidate durations as a projection.

## Seven-day CI shadow

1. Obtain owner approval for the scope, runtime, budget and stop switch. Pin the planner, stock checks, runtime, and policy. Verify complete discovery. Test the fallbacks and cutoff locally before the first day.
2. Keep stock authoritative for every event. Preassign shadow samples across push and PR cases, including expected fallbacks. For each sample retain the tested SHA, range proof, policy, selected checks and reasons, full and candidate outcomes, and runner time for every job attempt. Verify the same immutable inputs and runner settings for both sides.
3. Keep the actual shadow ledger and the projected selective ledger. The shadow ledger includes stock and all extra shadow executions. The selective ledger uses observed or explicitly estimated end-to-end job seconds for planner, subset or stock fallback, required jobs, retries, and any recurring audit jobs. Use actual runner starts and finishes where available. Treat missing data as an incomplete sample and charge every started job in the shadow ledger.
4. Review daily. Compare failure IDs against the plan, reproduce outside-plan failures on the same inputs, and record skips, flakes and fallback costs. If a required result or discovery is unverified, use stock or mark the run unverified. Any confirmed miss or incorrect range disables selection and sends the case to the owner to fix and replay locally. Stop extra jobs when the budget is reached.
5. Require seven consecutive clean days with full coverage of the planned samples, zero confirmed misses, all prerequisites verified and positive rounded net replay savings before considering a canary. Investigate gaps and restart the window after fixes. Keep the stock command ready for immediate rollback.

A proposed budget is up to 30 additional standard Linux job executions across the week, with up to 5 rounded minutes per execution including setup and teardown. Planner-only jobs, retries and audits use the same allowance. With that cap enforced, extra usage is 0–150 minutes, or 723–873 total for a week that otherwise matches the baseline. This is a budget scenario. Local subset timings and historical step medians cannot predict the weekly job mix or per-job rounding.
