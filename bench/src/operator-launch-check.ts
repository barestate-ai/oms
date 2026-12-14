/** Launcher-only identity check. Keep this free of @oms imports: it must run before the scored runner can load the wrong engine. */
import { parseArgs } from 'node:util';
import { assertOperatorEngineMatch } from './operator-safety.ts';

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    commit: { type: 'string' },
  },
});
if (!values.repo || !values.commit)
  throw new Error('usage: node bench/src/operator-launch-check.ts --repo <path> --commit <sha>');
const identity = assertOperatorEngineMatch(values.repo, values.commit);
console.log(`operator engine identity ok: ${identity.engineEntry} at ${identity.head}`);
