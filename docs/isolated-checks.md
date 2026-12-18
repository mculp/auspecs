# Reuse a local result for an isolated check

Use this for an existing Node test whose full input list you can review. The
test must work with a fresh temporary directory, `TZ=UTC`, locked npm packages
and no inherited application environment. It may create its own ephemeral
IPv4 loopback listener. Other endpoints stay outside this mode.

1. At the clean audit commit, run `npm ci` with Node 22.22.3. On macOS, write a
   JSON recipe with `inputs` and `packages` arrays. List the test entry, every
   tracked input it needs, `package.json`, and `package-lock.json`. List npm
   package names installed at the repository root.
2. Run `auspecs --record-isolated-check test/slow.test.js --inputs recipe.json`.
   Keep the recipe outside the checkout or ignored. The command prints a
   receipt only after the test passes in a temporary tree assembled from the
   listed files and packages.
3. Put the receipt in `scope.isolatedChecks` in the audit configuration.
   Keep the entry marked `always: true`. The usual scope rules still apply.
4. For a local comparison, pass `--use-isolated-checks` to the planner.
   `scope.isolatedOmissions` records each reused receipt. A changed input,
   changed package, runtime mismatch, known impact, or missing proof keeps the
   check selected. Plans without the flag and all CI plans keep the check
   selected.

The receipt describes a trusted test running with the recorded input contract.
Review the recipe alongside the test. Before using it for fast feedback, compare
the selected checks with the ordinary full command on the same edits. A single
pass can miss execution paths. Tests that depend on the surrounding checkout,
optional packages, ambient services, or the user's environment need their
ordinary run unless those dependencies have been accounted for. The isolated
runner is for trusted code.

## Share a receipt across worktrees

Pick a private directory on the Mac that runs the checks, for example
`$HOME/.cache/auspecs/isolated`. Run the recording command once with
`--isolated-cache "$HOME/.cache/auspecs/isolated"`. The producer must start
from a clean checkout with locked dependencies. Repeating the command with
the same inputs reads the saved result.

For worktree plans, put a reviewed recipe with `check`, `cache: true`,
`inputs` and `packages` in `scope.isolatedChecks`. Continue to mark that
check `always: true`. Pass `--use-isolated-checks --isolated-cache DIR` to
the planner. The planner checks the actual bytes of the inputs and the
installed packages before using the receipt. Each checkout still needs a
valid scope audit for its comparison. A cache miss or unreadable cache
keeps the check selected.

Keep the cache local to the test account and warm it on each Mac where you
use it. A changed runtime, test, listed file, lockfile, or package requires
a new result. The cache is for local feedback. All existing full checks
required for shipping continue to apply.
