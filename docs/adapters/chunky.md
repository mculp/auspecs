# Chunky adapter

Give Auspecs the complete stock Node inventory. Before using a subset, compare the inventory with effective discovery for the same checkout, Node version, working directory, and runner options. Count ignored and generated tests that stock Node would discover. Use the complete stock command if discovery cannot be verified or differs from the inventory. Auspecs validates declared paths against its Git inputs, so including an ignored discovered test also forces full. Mark `src/boot-loader.test.js` and stock-discovered support files as `always: true`.

Run `auspecs --root DIR --config FILE --base REF --json` with the effective base for the run. A pin from before the rename has only `auspex`. For a pinned run, pass `--at SHA` from the matching clean Git checkout. When the plan selects a subset, pass each `selectedChecks[].path` as a separate `./`-prefixed argument after `node --test --`. Scoped inventories reject leading dashes and glob syntax, including extglobs, on every check path. Use the complete Node run if Auspecs produces a full plan, fails, or gives invalid output. Keep the existing browser and tool selection additive, with its exclusions, scheduling, and retries. Keep `npm test` and the opt-in GPU opening-frames check separate.

## Audit a scope

The optional `scope` field has `version: 1`, `auditedAt` (a full commit ID), and `paths` (an array of `{ "path": "src/example.js", "checks": ["src/example.test.js"] }` entries). List every changed path the audit covers and the check paths it affects. Include the check itself when allowing edits to a test. Keep opaque readers and other mandatory checks in the always-run inventory when their dependencies need broader coverage.

Audit imports, readers, and runner settings for each allowed path against the complete suite at the audit commit. An always-run check can be listed as an impact and already has the `always-run` reason. Other impacts need a verified import, a changed test, or a `policy.readRules` entry. The scoped graph supports ESM and checks direct named `readFileSync` calls using a literal relative URL and `import.meta.url` against declared repository inputs. Computed reads, unresolved loads, and other runtime I/O in the scoped graph fall back.

A local const arrow can pass its argument into a read URL directly or through a single template substitution. The helper must stay private to its block or module, with only direct calls that pass a literal string. Declare read rules for all resulting paths. Computed arguments, shadowing, and aliases remain unverified.

A check that imports one named export need not inherit network operations from a different exported function that its own module never references. The network operation still counts when a reachable import names that function, uses a namespace or a dynamic import, or re-exports from its module.

The full inventory graph can reject a scope when an import or a provable literal read uncovers an undeclared affected check. Runtime, loader, and resolution gaps beyond the scoped graph appear in `scope.outsideScope`. The `checks` list names inventory roots the graph can connect to each diagnostic. A literal `readFileSync` call that reaches a changed file through a symbolic or hard link forces full. Links that reach unchanged files do not. The audit must cover dynamic and other unverified readers, including computed, CommonJS and namespace reads through links. With no scope, the default Node provider uses the full inventory graph.

After auditing the runner and inputs, add the in-repo config at a path absent from the audit commit. Its introduction must have the audit commit as its only parent, with no later config-path changes. Intervening edits, reversions, and merges that change the config path force full. A fresh audit can introduce a config at a fresh path. Changes to the config in the requested diff always force full. Drift outside the requested, covered paths, including Git-normalized byte drift, also forces full. Scoped worktree plans fingerprint the actual bytes of requested files, including staged edits.

Scoped worktree and pinned plans require `core.checkStat=default`, enabled `core.trustctime` and `core.fileMode`, and tracked symlinks checked out as links. Use the complete suite on checkouts that cannot track executable modes. Shared HTML, boot files, package policy, and unknown paths remain full-suite inputs.

## Discover impacts for local edits

For a reviewed set of local paths, use `scope.discover` with a nonempty array of repository-relative globs and set `scope.paths` to `[]`. For example, `"discover": ["src/example-view.js", "src/example-view.test.js"]` covers edits to two existing files. Pin `auditedAt` and verify the complete test inventory as above. Use narrow globs for leaves and keep shared boundaries in `policy.fullSuiteOn`. Add explicit read rules for effects the graph cannot connect, such as a changelog scanner.

Auspecs walks the full test inventory and selects reverse imports, verified literal reads, and declared readers. It keeps every check that reaches an unverified dependency unless a valid isolated receipt covers it. An unattributed dependency, an unmapped change, a new file, or a path outside the reviewed globs forces the full suite. CI event plans with discovery also use the full suite.
