# Design

## Contract

`ChangeSet + dependency providers + check inventory + policy -> Plan -> runner adapter`

The planner is deterministic. Each selected check has a reason. A runner adapter executes the plan; it does not decide what to select.

## Change inputs

For a local workspace, combine the merge-base to `HEAD` diff against `origin/main`, staged and unstaged changes, and non-ignored untracked paths. Record both sides of renames and deletions using NUL-safe paths. Immutable snapshot mode (`--at`) verifies a fixed commit.

For CI, use `before..head` on pushes or `merge-base..tested SHA` for pull requests. Verify fetched history, ancestry, and a successful baseline under the same policy. Run the full suite for force pushes, new branches, shallow or missing history, unknown, failed, or cancelled predecessors, or manual dispatch.

Also fall back to the full suite on unmapped changes or reads, parse or resolution failures, risky renames or deletions, shared HTML or boot files, package manifests or lockfiles, workflow files, planner or policy files, and test harness changes. Never report green if a prerequisite was skipped.

## Providers and output

Providers supply dependency edges. Policy supplies read rules for data and assets and can require the full suite for shared inputs. The planner selects changed checks, checks that depend on changed paths, and always-run checks.

The [provider and policy interface](providers.md) also accepts dependency edges from an external selector.

`--dry` gives people a sorted plan with reasons. `--json` gives machines the refs, fingerprint, check IDs, paths, reasons, and fallback cause.

Coalesce identical in-flight requests by snapshot, diff and untracked bytes, runtime, flags, policy, and provider versions. Recheck after completion. V1 reuses plans only; completed-result caching is deferred.

## V1 scope

V1 prunes Node tests only. It supports the planner contract, a Node import graph provider, explicit read rules, and runner adapters. Runtime coverage tracing, completed-result caching, and finer browser pruning are deferred.

## Existing tools

Jest `--findRelatedTests` follows reverse JavaScript dependencies, but requires Jest and misses arbitrary reads. Vitest `--changed` uses its module graph, but requires Vitest and local prior-run state is not a trusted CI baseline. Nx `affected` has project graphs and declared inputs, but is too coarse for a single package without substantial splitting. Dependency-cruiser provides a machine-readable import graph for the existing Node runner and pairs with explicit read rules. Use it as the v1 graph provider.
