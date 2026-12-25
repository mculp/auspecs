import { readFileSync } from 'node:fs';
import { isRepoPath } from '../planner.js';
import { compilePattern } from './patterns.js';

export const configFile = 'auspecs.json';

const nodeTests = ['**/*.test.{js,mjs,cjs,ts,mts,cts}', '**/*-test.{js,mjs,cjs,ts,mts,cts}',
  '**/*_test.{js,mjs,cjs,ts,mts,cts}', '**/test-*.{js,mjs,cjs,ts,mts,cts}',
  '**/test.{js,mjs,cjs,ts,mts,cts}', '**/test/**/*.{js,mjs,cjs,ts,mts,cts}'];
const webTests = ['**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs}', '**/__tests__/**/*.{js,jsx,ts,tsx}'];

// `{files}` becomes one argument per selected file. `all` runs the complete suite.
export const runners = {
  node: { files: nodeTests },
  rspec: { files: ['spec/**/*_spec.rb'], command: ['bundle', 'exec', 'rspec', '{files}'], all: ['bundle', 'exec', 'rspec'] },
  jest: { files: webTests, command: ['npx', '--no-install', 'jest', '--runTestsByPath', '{files}'], all: ['npx', '--no-install', 'jest'] },
  vitest: { files: webTests, command: ['npx', '--no-install', 'vitest', 'run', '{files}'], all: ['npx', '--no-install', 'vitest', 'run'] },
  playwright: { files: ['**/*.spec.{js,ts,mjs}'], command: ['npx', '--no-install', 'playwright', 'test', '{files}'], all: ['npx', '--no-install', 'playwright', 'test'] },
  pytest: { files: ['**/test_*.py', '**/*_test.py'], command: ['python3', '-m', 'pytest', '{files}'], all: ['python3', '-m', 'pytest'] },
};

function fail(message) {
  throw new Error(`Invalid ${configFile}: ${message}`);
}

function object(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) fail(`${label} does not accept ${JSON.stringify(extra)}.`);
  return value;
}

function patterns(value, label, { empty = true } = {}) {
  if (!Array.isArray(value) || (!empty && !value.length) || !value.every(isRepoPath)) {
    fail(`${label} must list repository-relative patterns.`);
  }
  try {
    value.forEach(compilePattern);
  } catch (error) {
    fail(`${label}: ${error.message}`);
  }
  return value;
}

function command(value, label) {
  if (!Array.isArray(value) || !value.length || !value.every((part) => typeof part === 'string' && part)) {
    fail(`${label} must be an array of arguments.`);
  }
  return value;
}

function readRule(rule, index) {
  const label = `rules[${index}]`;
  const { match, run, because } = object(rule, label, ['match', 'run', 'because']);
  patterns([match], `${label}.match`);
  if (!Array.isArray(run) || !run.length || !run.every(isRepoPath)) fail(`${label}.run must list test patterns.`);
  if (because !== undefined && typeof because !== 'string') fail(`${label}.because must be text.`);
  const { names } = compilePattern(match);
  for (const target of run) {
    for (const [, name] of target.matchAll(/\{([a-z]\w*)\}/gi)) {
      if (!names.includes(name)) fail(`${label}.run uses {${name}}, which ${label}.match does not capture.`);
    }
    patterns([target.replace(/\{[a-z]\w*\}/gi, 'x')], `${label}.run`);
  }
  return { match, run, ...(because && { because }) };
}

function readSuite(suite, index) {
  const label = `suites[${index}]`;
  object(suite, label, ['name', 'runner', 'files', 'exclude', 'ignore', 'always', 'command', 'all', 'results', 'fill', 'env']);
  const { name, runner, exclude = [], ignore = [], always = [], results, fill, env = {} } = suite;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(name)) fail(`${label} needs a simple name.`);
  if (runner !== undefined && !Object.hasOwn(runners, runner)) {
    fail(`${label}.runner must be one of ${Object.keys(runners).join(', ')}, or left out with a command.`);
  }
  const preset = runners[runner] ?? {};
  const recorded = runner === 'node';
  if (recorded && (suite.command || suite.all || results || fill)) {
    fail(`${label}: the node runner records its own evidence and does not accept command, all, results or fill.`);
  }
  const files = suite.files ?? preset.files;
  if (!files) fail(`${label} needs files.`);
  if (fill !== undefined) {
    object(fill, `${label}.fill`, ['percent']);
    if (typeof fill.percent !== 'number' || !(fill.percent >= 0 && fill.percent <= 100)) {
      fail(`${label}.fill.percent must be from 0 to 100.`);
    }
  }
  object(env, `${label}.env`, Object.keys(env));
  if (!Object.values(env).every((value) => typeof value === 'string')) fail(`${label}.env values must be text.`);
  if (results !== undefined && !isRepoPath(results)) fail(`${label}.results must be a repository-relative path.`);
  const parsed = { name, recorded, files: patterns(files, `${label}.files`, { empty: false }),
    exclude: patterns(exclude, `${label}.exclude`), ignore: patterns(ignore, `${label}.ignore`),
    always: patterns(always, `${label}.always`), env,
    ...(fill && { fill }), ...(results && { results }) };
  if (!recorded) {
    parsed.command = command(suite.command ?? preset.command, `${label}.command`);
    parsed.all = command(suite.all ?? preset.all, `${label}.all`);
    if (parsed.command.filter((part) => part === '{files}').length !== 1) fail(`${label}.command needs one "{files}".`);
  }
  return parsed;
}

export function parseConfig(value) {
  object(value, 'the config', ['version', 'base', 'runAllOn', 'ignore', 'rules', 'predict', 'history', 'suites']);
  const { version, base = 'origin/main', runAllOn = [], ignore = [], rules = [], predict, history, suites } = value;
  if (version !== 1) fail('version must be 1.');
  if (typeof base !== 'string' || !base) fail('base must be a Git ref.');
  if (!Array.isArray(rules)) fail('rules must be an array.');
  if (!Array.isArray(suites) || !suites.length) fail('suites needs at least one suite.');
  if (history !== undefined && !isRepoPath(history)) fail('history must be a repository-relative path.');
  if (predict !== undefined) {
    object(predict, 'predict', ['command', 'timeoutSeconds']);
    command(predict.command, 'predict.command');
    const { timeoutSeconds = 60 } = predict;
    if (!(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0)) fail('predict.timeoutSeconds must be positive.');
  }
  const parsed = suites.map(readSuite);
  const prediction = predict && { timeoutSeconds: 60, ...predict };
  if (new Set(parsed.map(({ name }) => name)).size !== parsed.length) fail('suite names must be unique.');
  return { base, runAllOn: patterns(runAllOn, 'runAllOn'), ignore: patterns(ignore, 'ignore'),
    rules: rules.map(readRule), ...(prediction && { predict: prediction }), ...(history && { history }), suites: parsed };
}

export function readConfig(path) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${error.message}`);
  }
  return parseConfig(value);
}
