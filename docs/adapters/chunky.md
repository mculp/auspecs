# Chunky adapter

The Node adapter targets 323 tracked `*.test.js` files under `src/`, `server/`, `tools/`, and `data/`, using `node --test`. Keep `src/boot-loader.test.js` as an always-run smoke check.

Preserve `tools/check.mjs --changed` as a floor: its existing browser and tool selection, exclusions, scheduling, and retries stay additive. Keep audited manual edges for HTML and shared source, computed address modules, roads data, sprites, audio, JSON reads and boot-loader fetch lists, and codebase docs. Unmapped reads or risky shared changes trigger the full suite.

Keep the GPU opening-frames check separate: 17 byte-identical frames, excluded by default. CI baseline: 137 jobs and 723 rounded Linux minutes in 7 days; median test step 272 seconds and other time 18 seconds.
