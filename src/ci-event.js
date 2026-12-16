import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
const commitId = (value) => hex(value, 40) || hex(value, 64);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function outside(root, path) {
  const name = relative(root, path);
  return isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`);
}

export function readCIEvidence(root, eventPath, contextPath, configBytes) {
  const full = (code) => ({ issue: { code } });
  let context;
  try {
    const path = resolve(contextPath);
    const target = realpathSync(path);
    if (!outside(root, path) || !outside(root, realpathSync(dirname(path))) || !outside(root, target)) {
      return full('ci-context-in-checkout');
    }
    context = JSON.parse(readFileSync(target, 'utf8'));
  } catch {
    return full('ci-context-unverified');
  }
  if (!record(context) || !hex(context.policy, 64)) return full('ci-context-unverified');
  if (context.configSha256 !== sha256(configBytes)) return full('ci-policy-config-mismatch');

  let event;
  try {
    const bytes = readFileSync(eventPath);
    if (context.eventSha256 !== sha256(bytes)) return full('ci-event-unverified');
    event = JSON.parse(bytes.toString('utf8'));
  } catch {
    return full('ci-event-unverified');
  }
  if (!record(event)) return full('ci-event-unverified');
  if (event.name === 'workflow_dispatch') return full('ci-manual-dispatch');
  if (event.name !== 'push' && event.name !== 'pull_request') return full('ci-event-unsupported');
  if (event.forced === true) return full('ci-force-push');
  if (event.name === 'push' && (event.created === true || (commitId(event.before) && /^0+$/.test(event.before)))) {
    return full('ci-new-branch');
  }
  const base = event.name === 'push' ? event.before : event.base;
  if (event.forced !== false || (event.name === 'push' && event.created !== false) ||
      !commitId(base) || !commitId(event.head)) return full('ci-event-unverified');

  const { predecessor, policy } = context;
  if (!record(predecessor) || !commitId(predecessor.sha)) return full('ci-predecessor-unverified');
  if (predecessor.conclusion !== 'success') return full('ci-predecessor-not-green');
  if (predecessor.approved !== true) return full('ci-predecessor-unapproved');
  if (predecessor.policy !== policy) return full('ci-predecessor-policy-mismatch');

  return { name: event.name, base, head: event.head, policy, predecessor: predecessor.sha };
}
