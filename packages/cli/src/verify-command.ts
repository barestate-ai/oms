import { parseArgs } from 'node:util';
import { VERIFY_OUTPUT_BYTES, VERIFY_TIMEOUT_MS, verifyProject, type ProjectVerification } from '@oms/engine';
import { commandHelp } from './help.ts';

export function formatProjectVerification(result: ProjectVerification, json: boolean): string {
  const { status } = result;
  const cap = (value: string, max: number) => {
    if (Buffer.byteLength(value) <= max) return value;
    return (
      Buffer.from(value)
        .subarray(0, max - 3)
        .toString('utf8')
        .replace(/\ufffd$/, '') + '…'
    );
  };
  for (let limit = 900; ; limit = Math.floor(limit / 2)) {
    const take = (lines: string[]) => {
      let available = limit;
      return lines.flatMap((line) => {
        if (available < 50) return [];
        const value = cap(line, Math.min(available, 350));
        available -= Buffer.byteLength(value) + 8;
        return [value];
      });
    };
    const failingTests = take(result.failingTests);
    const errors = take(result.errors);
    const diagnosis = result.diagnosis === null ? null : cap(result.diagnosis, limit * 2);
    const output = json
      ? JSON.stringify({ status, failingTests, errors, diagnosis })
      : [
          status,
          ...(failingTests.length ? ['Failing tests:', ...failingTests.map((name) => `  ${name}`)] : []),
          ...(errors.length ? ['Errors:', ...errors.map((line) => `  ${line}`)] : []),
          ...(diagnosis ? ['Diagnosis:', diagnosis] : []),
        ].join('\n');
    if (Buffer.byteLength(output) + 1 <= VERIFY_OUTPUT_BYTES) return output;
  }
}

export async function runVerifyCommand(
  args: string[],
  context: { folder: string; signal?: AbortSignal; log(line: string): void; error(line: string): void },
  verify: typeof verifyProject = verifyProject,
): Promise<number> {
  let project: string;
  let json: boolean;
  let timeoutMs: number;
  try {
    const { values } = parseArgs({
      args,
      options: { project: { type: 'string' }, json: { type: 'boolean' }, minutes: { type: 'string' } },
    });
    project = values.project ?? context.folder;
    json = values.json ?? false;
    timeoutMs = values.minutes === undefined ? VERIFY_TIMEOUT_MS : Math.ceil(Number(values.minutes) * 60_000);
    if (!project || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
      throw new Error('Invalid project directory or time cap.');
  } catch {
    context.error(commandHelp('verify'));
    return 2;
  }
  const result = await verify({ project, timeoutMs, signal: context.signal });
  context.log(formatProjectVerification(result, json));
  return result.status === 'fail' ? 1 : 0;
}
