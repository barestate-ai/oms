import { spawnSync } from 'node:child_process';
import { hookInput } from './session-state.mjs';

const LIMIT = 2048;
const SOLANA_COMMAND = /^\s*(?:[^\s;&|]*\/)?(?:anchor|solana|surfpool|cargo[ \t]+build-sbf)(?=$|[\s;&|<>])/;
const EXIT_CODE = /^Exit code ([1-9]\d*)(?:\r?\n|$)/;

function failedOutput(event) {
  if (event.tool_name !== 'Bash' || !SOLANA_COMMAND.test(event.tool_input?.command ?? '')) return;
  if (event.hook_event_name === 'PostToolUseFailure' && !event.is_interrupt) {
    return typeof event.error === 'string' && EXIT_CODE.test(event.error) ? event.error : undefined;
  }
  if (event.hook_event_name !== 'PostToolUse') return;
  const response = event.tool_response;
  if (typeof response === 'string') return EXIT_CODE.test(response) ? response : undefined;
  if (response?.interrupted || !Number.isInteger(response?.exitCode) || response.exitCode <= 0) return;
  return [response.stdout, response.stderr].filter((part) => typeof part === 'string').join('\n');
}

try {
  const event = await hookInput();
  const output = failedOutput(event);
  if (output && typeof event.cwd === 'string') {
    const { status, stdout } = spawnSync('oms', ['diagnose', '-'], {
      cwd: event.cwd,
      input: output,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 64 << 10,
    });
    if (status === 0) {
      const additionalContext = stdout
        .subarray(0, LIMIT)
        .toString('utf8')
        .replace(/\uFFFD$/, '')
        .trim();
      if (additionalContext)
        console.log(
          JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext } }),
        );
    }
  }
} catch {
  // A malformed event or unavailable diagnosis does not affect the Bash result.
}
