import {
  changedPaths,
  enabled,
  fingerprint,
  git,
  hookInput,
  readState,
  statePath,
  writeState,
} from './session-state.mjs';

if (enabled) {
  try {
    const { session_id, cwd } = await hookInput();
    const path = statePath(session_id);
    if (path && !(await readState(path))) {
      const root = git(cwd, 'rev-parse', '--show-toplevel').trimEnd();
      let base = null;
      try {
        base = git(root, 'rev-parse', '--verify', 'HEAD').trim();
      } catch {
        // A new repository can have an unborn HEAD.
      }
      // Snapshot only relevant dirty files. At Stop, compare the union with the
      // current diff so a pre-existing edit reverted during the session also counts.
      const dirty = [...changedPaths(root, base)].map((path) => [path, fingerprint(root, path)]);
      await writeState(path, { root, base, dirty, blocks: 0, hinted: false });
    }
  } catch {
    // No usable Git baseline; don't attribute existing changes to this session.
  }
}
