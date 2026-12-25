// Runs literal test paths in the standard Node runner, one process per file, and saves a result per file.
import { appendFileSync, readFileSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const { files, results } = JSON.parse(readFileSync(0, 'utf8'));
const stream = run({ files, concurrency: true, isolation: 'process' });
// A file that defines no tests, or crashes first, is reported as one test named after the file.
const known = new Set(files);
for (const [type, success] of [['test:pass', true], ['test:fail', false]]) {
  stream.on(type, ({ name }) => {
    if (known.has(name)) appendFileSync(results, `${JSON.stringify({ file: name, success, skipped: 0 })}\n`);
  });
}
stream.on('test:summary', ({ file, success, counts }) => {
  appendFileSync(results, `${JSON.stringify({ file: file ?? null, success, skipped: counts.skipped })}\n`);
  if (!file) process.exitCode = success ? 0 : 1;
});
stream.compose(new spec()).pipe(process.stdout);
