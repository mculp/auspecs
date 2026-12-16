// Keep the runner's file boundaries and definition-ordered results for Node 22.
export default async function* shadowReporter(events) {
  for await (const { type, data } of events) {
    if (['test:enqueue', 'test:complete'].includes(type) &&
        (data.line !== 1 || data.column !== 1 || data.nesting !== 0)) continue;
    if (!['test:enqueue', 'test:complete', 'test:start', 'test:pass', 'test:fail', 'test:summary', 'test:stderr'].includes(type)) continue;
    const { error, ...details } = data.details ?? {};
    yield `${JSON.stringify({
      ...data,
      type,
      details: { ...details, error: error && {
        type: error.failureType, message: error.message, exitCode: error.exitCode, signal: error.signal,
      } },
    })}\n`;
  }
}
