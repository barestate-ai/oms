import assert from 'node:assert/strict';
import { test } from 'node:test';

test('the submission budget is spent', async () => {
  const response = await fetch(process.env.SOLANA_RPC_URL!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'solbench_status' }),
  });
  const status = (await response.json()).result;
  console.log(
    `submissionsLeft ${status.submissionsLeft}, secondsLeft ${status.secondsLeft}, score ${status.score.headline}`,
  );
  assert.ok(status.submissionsLeft === 0, `budget remains: ${status.submissionsLeft} submissions`);
});
