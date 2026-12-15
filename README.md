# Auspex

Auspex is one planner that picks the tests a change can affect for local runs and CI. When it is unsure, it runs everything.

Local runs and CI both pay for tests a change cannot affect. Auspex aims to reduce that cost with deterministic plans, a reason for every selection, full-suite fallback on uncertainty, shadow mode before trust, and runner-agnostic adapters.

Status: design stage. Nothing is built.

- [Design](docs/design.md)
- [Validation](docs/validation.md)
- [Roadmap](docs/roadmap.md)
- [Chunky adapter](docs/adapters/chunky.md)
- [Ruby Minitest adapter](docs/adapters/ruby-minitest.md)
