# Chunky adapter

Give Auspex the complete tracked inventory for the stock Node runner. Include the `*.test.js` files under `src/`, `server/`, `tools/`, and `data/`, along with any other files Node discovers. Mark `src/boot-loader.test.js` and stock-discovered support files as `always: true`.

Run `auspex --root DIR --config FILE --base REF --json` with the effective base for the run. For a pinned run, pass `--at SHA` from the matching clean Git checkout. When the plan selects a subset, pass each `selectedChecks[].path` as a separate `./`-prefixed argument after `node --test --`. Use the complete Node run if Auspex produces a full plan, fails, or gives invalid output. Keep the existing browser and tool selection additive, with its exclusions, scheduling, and retries. Keep `npm test` and the opt-in GPU opening-frames check separate.

## Audit a scope

The optional `scope` field has `version: 1`, `auditedAt` (a full commit ID), and `paths` (an array of `{ "path": "src/example.js", "checks": ["src/example.test.js"] }` entries). List every changed path the audit covers and the check paths it affects. Include the check itself when allowing edits to a test. Keep opaque readers and other mandatory checks in the always-run inventory when their dependencies need broader coverage.

Audit imports, readers, and runner settings for each allowed path against the complete suite at the audit commit. Each scoped impact needs a verified import, a changed test, or a `policy.readRules` entry. The scoped graph supports ESM and checks direct named `readFileSync` calls using a literal relative URL and `import.meta.url` against declared repository inputs. Computed reads, unresolved loads, and other runtime I/O in the scoped graph fall back.

The full inventory graph can reject a scope when it finds an undeclared affected check. Its loader and resolution gaps beyond the scoped graph appear in `scope.outsideScope`. The audit must cover those gaps. With no scope, the default Node provider uses the full inventory graph.

Keep the audit commit after runner wiring and before adding the scope config. Edits to the config in the requested diff force a full plan. The audit expires if the checkout differs from the audit commit outside the requested, covered changes. Refresh the audit after broader changes. Shared HTML, boot files, package policy, and unknown paths force full plans.
