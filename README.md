# Auspecs

Auspecs is one planner that picks the tests a change can affect for local runs and CI. When it is unsure, it runs everything.

Local runs and CI both pay for tests a change cannot affect. Auspecs aims to reduce that cost with deterministic plans, a reason for every selection, full-suite fallback on uncertainty, shadow mode before trust, and runner-agnostic adapters.

The planner core and Node import provider are available for local plans. The [Chunky adapter contract](docs/adapters/chunky.md) supports audited local scopes. [Isolated check receipts](docs/isolated-checks.md) support local comparisons for checks with reviewed inputs.

## Quick start

```sh
auspecs init --runner node   # or rspec, jest, vitest, playwright, pytest
auspecs run                  # the first Node run is full and records what each test reads
auspecs plan                 # later: what a change would run, and why
```

[Suites](docs/suites.md) covers the config, other languages, prediction, ranked fill, learning from misses, and use as a workflow step.

## Name and compatibility

Auspecs was called Auspex before. The command is now `auspecs`. These keep the old name so existing callers work:

- the `auspex` command and the `bin/auspex.js` file, which both commands run
- the private npm package name `auspex` and its imports: `auspex`, `auspex/git`, and `auspex/node`
- the default `auspex.json` config file
- the Ruby adapter command path, Plan and receipt fields, and fallback behavior
- the GitHub repository URL

Commits from before the rename have no `auspecs` command. A caller pinned to one keeps using `auspex` or `bin/auspex.js`.

## Plan Node checks

Use Node.js 22.20+ on the Node 22 line, Node 24, or Node 26 and later. Run `npm ci` in the Auspecs checkout, then give the CLI a complete inventory for the target repository. For example, an `auspex.json` in that repository could contain

```json
{
  "checks": [
    { "id": "stats", "path": "test/stats.test.js" },
    { "id": "smoke", "path": "test/smoke.test.js", "always": true }
  ],
  "policy": {
    "readRules": [{ "glob": "fixtures/**/*.json", "readers": ["src/stats.js"] }],
    "fullSuiteOn": ["test/setup.js"]
  }
}
```

```sh
node bin/auspex.js --root /path/to/repo --dry
node bin/auspex.js --root /path/to/repo --json
```

Where the package is installed, run `auspecs --root /path/to/repo --dry`.

By default the CLI uses the merge base with `origin/main` and includes committed, staged, unstaged, and non-ignored untracked changes. Use `--base REF` to pick another base, `--config FILE` to pick another inventory and policy file, or `--at REF` to plan for the matching clean checkout. Pinned mode falls back when a Git conversion leaves raw checkout bytes different from the indexed blob. Both output modes report selections and fallback reasons. A successful command means it produced a plan.

The Node provider follows static imports and re-exports, literal dynamic imports, and direct literal CommonJS calls. It checks local targets and workspace links with Node's default resolvers. Ordinary Node built-ins need no local edge. Loading or re-exporting the `module` or `process` built-in triggers a full-suite plan, as do opaque installed packages, indirect loader access, and Node startup settings such as `NODE_OPTIONS`. The inventory owner supplies read rules for filesystem reads, assets, and shared configuration, and full-suite rules for generated dependencies and repository-specific setup. Run `npm test` to verify the planner and CLI.

- [Suites](docs/suites.md)
- [Design](docs/design.md)
- [Providers and policy](docs/providers.md)
- [Validation](docs/validation.md)
- [CI planning and minute replay](docs/ci.md)
- [Roadmap](docs/roadmap.md)
- [Chunky adapter](docs/adapters/chunky.md)
- [Ruby Minitest adapter](docs/adapters/ruby-minitest.md)
