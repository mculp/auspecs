# Ruby Minitest adapter

The adapter plans for a clean checkout at a full candidate SHA. It uses the
same planner as the Node CLI. It reads Ruby syntax using Ripper and leaves
suite execution to the caller.

## Plan a candidate

The fixture uses Node 22.22.3 and Ruby 3.4.13. Use Ruby 3.4 or later, a Node
version supported by Auspecs, and the locked Auspecs dependencies. Keep the
target checkout free of ignored files and keep the audit file outside it.

~~~sh
mise exec node@22.22.3 -- npm ci --ignore-scripts
mise exec node@22.22.3 ruby@3.4.13 -- node adapters/ruby-minitest/cli.js \
  --root /path/to/checkout --audit /trusted/ruby-audit.json \
  --base "$AUDITED_SHA" --at "$CANDIDATE_SHA" --subject "$PROGRESS_SUBJECT"
~~~

The default JSON includes the candidate, progress subject, mode, fallback
reasons, stock command and selection. When the planner ran, it also includes
the core plan with its fingerprint and dependency chains. Add
`--format selection` to emit just the selection array. A full plan emits
an empty array in that format. Command-line misuse exits with status 2.

## Review the audit

~~~json
{
  "version": 1,
  "base": "<full reviewed stock commit SHA>",
  "checks": ["tests/a_test.sh", "tests/b_test.rb"],
  "paths": ["lib/value.rb", "tests/a_test.rb"],
  "wrappers": {},
  "external": ["minitest/autorun"]
}
~~~

- Review `bin/test` at the base for the discovery contract below. The
  base must be an ancestor of the candidate. Only modified Ruby files in
  `paths` can narrow a run. Inventory, runner, bundler and other config
  changes escape to stock.
- List the suites that may be omitted in `checks`. Review their transitive
  dependencies and test isolation at the base. Give them only editable inputs
  whose effects on those suites are covered by literal local loads. Review
  any shared state, implicit reads, and load-path behavior before adding a
  path. Use stock if these effects cannot be bounded. Every other suite is
  always run. An audited edit to one of its test files can still omit other
  suites. The adapter verifies the file's stock runner and its own loads.
- The provider follows literal `require_relative` into verified regular Ruby
  files, with or without the `.rb` extension. `external` names reviewed
  literal `require` targets supplied by the pinned runtime or lockfile.
  Confirm these cannot resolve to checkout code. Unresolved loads, computed
  loads, and recognized indirect loading or I/O in the inspected graph escape
  to stock. Ruby can hide effects behind ordinary calls. The review is part
  of the proof.
- A simple wrapper can be scoped when its body is a fail-fast shell prologue
  followed by literal whole-file Ruby commands. For a complex wrapper that
  suppresses standalone Ruby files, `wrappers` must list exactly the files the
  reviewer proved it runs under stock. Such wrappers always run. A grep hit in
  a comment, skipped branch, or unrelated command cannot prove an invocation.
  Missing evidence or a mismatch escapes to stock.

## Run the selection

Stock is `bin/test` with no arguments. Use `GIRAFFE_TEST_JOBS=1` for
serial evidence. Stock discovers `tests/*_test.sh` wrappers, direct
`tests/*_test.rb` files stock has not assigned to wrappers, then
`evals/grade_test.py` and `evals/build/grade_test.py`. Both graders are
always included. Run each selected shell, Ruby or Python file with
`bash`, `ruby` or `python3` respectively, from the candidate root, with
the same environment as stock and no method or line filters.

Before narrowing, the caller must match the selection to the current
candidate SHA and progress subject. Validate a nonempty array of at most 500
unique, safe, existing files in the worktree, each with exactly `path` and
`reason`. Each reason must be a nonblank string of up to 300 characters.
Verify the paths are in the current runnable inventory. Use the full
configured suite for missing, stale, invalid, empty, or unexecutable selections.
Run configured required checks and lint on both paths, including the
`bundle exec sandi` floor where configured. Record which files and required
checks actually ran, their exits, and any fallback reason. A plan alone cannot
establish a passing run.

## Fixture evidence

Run `mise exec node@22.22.3 ruby@3.4.13 -- node --test test/ruby-minitest.test.js`.
The fixture commits an edit to `lib/value.rb` and expects `tests/a_test.sh`,
the always-run smoke wrapper and both graders. The dependency chain goes
through `tests/a_test.rb` and `lib/a.rb`. It omits `tests/b_test.rb` and
runs two Minitest cases in the selected wrapper. An edited wrapped Ruby file
still selects the whole wrapper. A comment that would suppress a Ruby file,
an unresolved or computed load, an ignored file, inventory drift, and a
candidate mismatch all produce full plans. Keep the plan JSON together with
the fixture runner output when comparing selection against stock. The transport
fixture emits 500 unique rows and escapes to stock when a 501st row is needed.
