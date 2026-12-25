const escape = (text) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const token = /\*\*\/|\*\*|\*|\?|\{([^{}]*)\}|[^*?{}]+/gy;

// Globs with one addition: `{name}` captures any text, so a rule can reuse it in its targets.
export function compilePattern(pattern) {
  const names = [];
  let source = '';
  token.lastIndex = 0;
  while (token.lastIndex < pattern.length) {
    const match = token.exec(pattern);
    if (!match) throw new Error(`Invalid pattern ${JSON.stringify(pattern)}.`);
    const [text, group] = match;
    if (text === '**/') source += '(?:.*/)?';
    else if (text === '**') source += '.*';
    else if (text === '*') source += '[^/]*';
    else if (text === '?') source += '[^/]';
    else if (group === undefined) source += escape(text);
    else if (group.includes(',')) source += `(?:${group.split(',').map(escape).join('|')})`;
    else {
      if (!/^[a-z]\w*$/i.test(group)) throw new Error(`Invalid pattern ${JSON.stringify(pattern)}.`);
      source += names.includes(group) ? `\\k<${group}>` : `(?<${group}>.+)`;
      if (!names.includes(group)) names.push(group);
    }
  }
  return { names, regex: new RegExp(`^${source}$`, 's') };
}

export function matcher(patterns) {
  const compiled = patterns.map((pattern) => compilePattern(pattern).regex);
  return (path) => compiled.some((regex) => regex.test(path));
}

// Returns the paths a rule asks for when `path` changes, or null when the rule does not apply.
export function ruleTargets(rule, path, candidates) {
  const match = compilePattern(rule.match).regex.exec(path);
  if (!match) return null;
  const groups = match.groups ?? {};
  const wanted = rule.run.map((target) => {
    const parts = target.split(/(\{[a-z]\w*\})/i);
    const regex = parts.map((part) => {
      const name = /^\{([a-z]\w*)\}$/i.exec(part)?.[1];
      return name === undefined ? compilePattern(part).regex.source.slice(1, -1) : escape(groups[name]);
    }).join('');
    return new RegExp(`^${regex}$`, 's');
  });
  return candidates.filter((candidate) => wanted.some((regex) => regex.test(candidate)));
}
