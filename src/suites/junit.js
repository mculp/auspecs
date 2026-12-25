import { posix } from 'node:path';

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function attributes(text) {
  return Object.fromEntries([...text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, a, b]) =>
    [name, (a ?? b).replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) => entities[entity])]));
}

// Finds which test files failed in a JUnit report. Returns null when a failure cannot be tied to one file.
export function failedFiles(xml, tests, root) {
  const known = new Set(tests);
  function resolve(value) {
    if (!value) return;
    const path = posix.normalize(value.replaceAll('\\', '/').replace(`${root}/`, ''));
    if (known.has(path)) return path;
    const matches = tests.filter((test) => test.endsWith(`/${path}`));
    return matches.length === 1 ? matches[0] : undefined;
  }
  const failed = new Set();
  const suites = [];
  let current;
  const body = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  for (const [, close, tag, attrs, selfClose] of body.matchAll(/<(\/?)(testsuite|testcase|failure|error)\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g)) {
    if (tag === 'testsuite') {
      if (close) suites.pop();
      else if (!selfClose) suites.push(attributes(attrs));
    } else if (tag === 'testcase') {
      current = close || selfClose ? undefined : attributes(attrs);
    } else if (!close) {
      const places = [current?.file, current?.classname, ...suites.toReversed().flatMap(({ file, name }) => [file, name])];
      const path = places.map(resolve).find(Boolean);
      if (!path) return null;
      failed.add(path);
    }
  }
  return [...failed].sort();
}
