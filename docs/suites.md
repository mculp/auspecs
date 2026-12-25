# Suites

A suite is a set of test files and the command that runs them. One repository can have several, such as Node unit tests, RSpec and browser tests. They share one `auspecs.json`, and each gets its own plan.

`auspecs plan` shows what would run and why. `auspecs run` runs it. The older flag commands and `auspex.json` still work as before.

## Two kinds of evidence

**Recorded** (`runner: "node"`). While a test file runs, Auspecs notes every repository file it touches: imports, reads, folder listings, and files it looked for and did not find. After a pass, the file is skipped until one of those inputs changes. No rules or audits are needed.

These always run: a test with no record, a test that failed, a test with skipped cases, and a test that does something Auspecs cannot watch, such as starting another program or using the network. A change to a lockfile, installed package, Node version, `runAllOn` file, or common variable such as `TZ` or `CI` runs everything. A pass is trusted for 7 days, because some tests depend on the date.

A record does not cover other environment variables, or files outside the repository. Put shared settings files in `runAllOn`, and list tests that depend on the machine under `always`.

**Estimated** (every other runner). Auspecs compares the change with `base` and picks tests in this order:

1. Rules, such as a naming convention.
2. Predictions from a command you supply.
3. A ranked fill: the next most likely tests, up to a share of the suite.

It runs the full suite when a changed file matches no rule, a file moved or was deleted, a shared file changed, or the predictor failed. It also runs the full suite until you set `fill`. Setting it, even to 0, accepts that the plan is an estimate.

## Config

```json
{
  "version": 1,
  "base": "origin/main",
  "ignore": ["docs/**", "*.md"],
  "runAllOn": ["config/**"],
  "rules": [
    { "match": "app/{path}.rb", "run": ["spec/{path}_spec.rb"] },
    { "match": "app/models/*.rb", "run": ["spec/requests/**/*_spec.rb"], "because": "Requests use every model." }
  ],
  "predict": { "command": ["node", "predict.mjs"], "timeoutSeconds": 60 },
  "suites": [
    { "name": "unit", "runner": "node" },
    { "name": "ruby", "runner": "rspec", "ignore": ["web/**"], "fill": { "percent": 10 } },
    { "name": "browser", "files": ["e2e/**/*.spec.ts"], "command": ["npx", "playwright", "test", "{files}"],
      "all": ["npx", "playwright", "test"], "results": "tmp/junit.xml" }
  ]
}
```

- `{path}` in `match` captures text for `run` to reuse. `*`, `**`, `?` and `{a,b}` work as in other globs.
- `ignore` lists files that cannot affect estimated suites. A suite can add its own.
- `runner` is a preset: `node`, `rspec`, `jest`, `vitest`, `playwright` or `pytest`. Any other tool works with `files`, `command` and `all`. `{files}` becomes the selected paths.
- `results` is a JUnit report the command writes. Auspecs needs it to know which files failed.
- A suite also accepts `exclude`, `always` and `env`.

Recorded suites also run any test that a rule or prediction names.

## Prediction

The command gets `{ "version", "base", "changes", "tests" }` on stdin and prints `{ "tests": [{ "path", "reason" }] }`. [One example](../examples/predict-claude.mjs) asks Claude Code. It sends the diff to a model, so check that this is allowed first.

A prediction can add tests but never remove one. The answer is saved for that exact change, so the plan stays the same when you ask again.

## Learn from misses

1. `auspecs run --shadow` runs everything and compares. A failure outside the plan is run again. If it fails twice, it is a miss.
2. `auspecs miss TEST` records a failure that a full run found somewhere else. Run it on the commit that failed.
3. `auspecs learn` turns misses into rules. `--write` edits the config. `--pr` opens a draft pull request with `gh` and leaves your checkout alone.
4. `auspecs score` shows recall, tests run, and the fill that would have caught each miss. It says 99% recall is shown only when the evidence supports it with 95% confidence. With no misses, that takes 299 failing runs.

Records and history live in the clone's Git folder, so worktrees share them. Set `AUSPECS_STORE` to move them, or `history` to keep the history in the repository.

## Use as a workflow step

`auspecs run --json` prints one JSON object on stdout and sends test output to stderr. `pass` is true only if every test it needed ran and passed. `ran` lists the test files. The exit code is 0 for a pass, 1 for a failure and 2 when the result could not be verified.

In a [Giraffe](https://github.com/mculp/giraffe-rb) config:

```yaml
workflow_tools:
  Affected tests:
    version: "1"
    role: check
    argv: ["auspecs", "run", "--json"]
    inputs: []
    outputs: [ran, pass, verified, notes, suites]
    capabilities: {network: true, writes: true}
    limits: {timeout_seconds: 900, max_output_bytes: 2000000}
workflow:
  name: Test before push
  finish: VERIFY
  nodes:
    - {id: w-tests, name: Affected tests, kind: tool, tool: Affected tests, before: VERIFY, after: [], inputs: {}}
```

Keep a full run before release or on a schedule.
