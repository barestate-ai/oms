import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hostBackend } from '../src/runtime/execution-backend.ts';
import type { HostApprovalPolicy } from '../src/runtime/host-approval.ts';
import { createSandboxTools } from '../src/runtime/sandbox-tools.ts';

/** A folder chat's tools with no approval handler, as a headless run has: only the policy decides. */
function headlessTools(t: TestContext, approvalPolicy: HostApprovalPolicy, yolo: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oms-deny-policy-')));
  const control = mkdtempSync(join(tmpdir(), 'oms-deny-policy-control-'));
  const tools = createSandboxTools({
    backend: hostBackend(),
    taskName: 'deny-policy',
    approvalPolicy,
    mounts: {
      projectMount: { hostPath: root, containerPath: '/work', mode: 'rw' },
      extraMounts: [],
      readOnlyMounts: [],
      volumes: [],
      shadowMounts: [],
    },
    leaseDir: root,
    sourceControlDir: control,
    surfnetPort: 8899,
    signal: new AbortController().signal,
    hostTrust: { yolo, allowed: new Set() },
  });
  t.after(async () => {
    await tools.dispose();
    rmSync(root, { recursive: true, force: true });
    rmSync(control, { recursive: true, force: true });
  });
  return { tools, root };
}

for (const yolo of [true, false]) {
  test(`a deny policy refuses host commands even with YOLO ${yolo ? 'on' : 'off (Seatbelt-confined)'}`, async (t) => {
    const { tools, root } = headlessTools(t, 'deny', yolo);
    await assert.rejects(() => tools.execute(['/bin/sh', '-c', 'touch ran']), /Host command denied/);
    await assert.rejects(() => tools.startTerminal(80, 24), /Host command denied/);
    assert.equal(existsSync(join(root, 'ran')), false);
  });
}

test('an allow policy still runs host commands for a chat with YOLO on', async (t) => {
  const { tools } = headlessTools(t, 'allow', true);
  assert.equal((await tools.execute(['/bin/sh', '-c', 'printf ran'])).stdout, 'ran');
});
