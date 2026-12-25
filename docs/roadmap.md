# Roadmap

- **W1 — Planner core.** Node import-graph provider using dependency-cruiser, plus `--dry` and `--json`. Done means deterministic plans explain every selection and fall back safely.
- **W2 — Chunky adapter and shadow mode.** Done means the adapter preserves existing checks and passes Gate 1.
- **W3 — Ruby/Minitest adapter.** Done means a second language uses the same planner contract; repository-specific choices are documented with its owner.
- **W4 — CI integration.** Use base..head, baseline checks, and minute accounting. Done means Gates 2 and 3 pass.
- **W5 — Canary and expand.** Done means Gate 4 passes before broader rollout.
- **W6 — Suites.** One `auspecs.json` for any language and runner, a local runner, recorded evidence for Node, and rules, prediction, ranked fill and learning for the rest. Done means a shadow run on real changes shows the recall target.
- **Next.** Recorded evidence for Ruby, so RSpec and Minitest suites can skip tests on proof. Shared records for CI. Selection inside large test files.
