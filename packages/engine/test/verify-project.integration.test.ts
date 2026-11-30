import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultHarnessEnvironment } from '../src/runtime/environment.ts';
import { verifyProject } from '../src/runtime/verify-project.ts';
import { skipUnavailable } from '../../sandbox/test-support/infrastructure.ts';

test('verifies a real Anchor project on offline Surfpool', { timeout: 310_000 }, async (t) => {
  const project = process.env.OMS_VERIFY_PROJECT;
  if (!project) return t.skip('Set OMS_VERIFY_PROJECT to an Anchor project with dependencies installed');
  const { binary } = defaultHarnessEnvironment(process.env.SURFPOOL_BINARY, 'host');
  if (await skipUnavailable(t, { surfpool: binary })) return;
  const result = await verifyProject({ project, surfpoolBinary: binary });
  assert.equal(result.status, 'pass', JSON.stringify(result));
});
