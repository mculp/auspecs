#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { planRuby } from './plan.js';

const usage = 'Usage: node adapters/ruby-minitest/cli.js --root DIR --audit FILE ' +
  '--base SHA --at SHA --subject ID [--format plan|selection]';

try {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      audit: { type: 'string' },
      base: { type: 'string' },
      at: { type: 'string' },
      subject: { type: 'string' },
      format: { type: 'string', default: 'plan' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    if (!['plan', 'selection'].includes(values.format) ||
        !['root', 'audit', 'base', 'at', 'subject'].every((key) => values[key])) throw new Error(usage);
    const result = planRuby({
      root: values.root, auditPath: values.audit, base: values.base, at: values.at, subject: values.subject,
    });
    console.log(JSON.stringify(values.format === 'selection' ? result.selection : result, null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
