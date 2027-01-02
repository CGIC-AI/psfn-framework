// Tells node's own test runner to write one line of JSON for each test, as the other runners write a report.
export default async function* (events) {
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const left = data.skip !== undefined || data.todo !== undefined;
    yield `${JSON.stringify({ file: data.file, title: data.name, outcome: left ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed', ms: Math.round(data.details.duration_ms), why: data.details.error?.cause?.message ?? data.details.error?.message })}\n`;
  }
}
