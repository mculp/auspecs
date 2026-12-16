# Providers and policy

Use the existing CLI with `--config /absolute/path/to/auspex.json` for a private check inventory and policy. Keep that file and any private provider code outside the Auspecs repository. Keep both in a trusted location, especially for CI.

To wrap another selector, call the public package export `import { createPlan } from 'auspex'` (the package keeps its old name) from your own adapter. The CLI continues to use its built-in Node provider.

```js
const plan = createPlan({ changeSet, checks, providers: [result], policy });
```

- `changeSet` supplies `refs`, a `digest` identifying the diff and relevant file bytes, `changes` as `{ status, path, from? }` records, and `issues` for gaps in change collection. For Git worktrees and pinned checkouts, import `repositoryRoot` and `readChangeSet` from `auspex/git` and call `readChangeSet(repositoryRoot(dir), { base, at })`. Omit `at` for a local worktree plan. Statuses `A`, `M`, and `?` can be selected. Other statuses force the full suite.
- `checks` is the complete stock inventory. Each check has a unique `id`, a repository-relative `path`, and optionally `always: true`.
- `policy` is optional and uses the same fields as the CLI. `readRules` entries are `{ glob, readers }`. For a matched rule, each reader must reach a check or the planner falls back. `fullSuiteOn` lists globs that force the full suite. Use repository-relative paths and patterns with forward slashes.
- Each provider result is `{ version, edges, issues }`. Use a nonempty version string and update it when the provider logic or its private rules change. Each edge is a pair `[readerPath, dependencyPath]`. For a selector that returns affected checks, report `[checkPath, changedPath]` for every match. Return an empty array for either field when there are no entries.
- Report uncertainty as an issue with a nonempty string `code` and optional `path`, `from`, and string `detail`. Turn selector failures into issues. Only return an issue-free result when the provider's coverage is known. Every issue forces the full inventory, including when another provider reports a match.

Auspecs combines provider edges, follows them in reverse, and adds policy and always-run checks. The version 1 plan uses the reason code `import` for a dependency edge, including an edge from a wrapped selector. Unknown changes, invalid provider results, and the planner's full-suite rules still trigger fallback.

The adapter must verify the inventory, snapshot, and trusted provider/config inputs before running a subset. Run stock on a full plan, an error, an empty selection, or any result the adapter cannot safely run. The built-in audited scope is specific to the Node CLI.

The [isolated apps example](../examples/isolated-apps.mjs) wraps a selector that assigns a change to all checks in its app directory. Run `node examples/isolated-apps.mjs` to see the notes and smoke checks selected for a sample change. Pass `shared/config.yml` to see a full plan for a path the selector cannot map.
