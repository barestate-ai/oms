import type { CommitAttribution, WorkspaceGitIdentity } from '@oms/engine';
import type { Person, SyncItem } from './server.ts';

export interface CommitAttributionTracker {
  source(): CommitAttribution;
  sent(person: Person | undefined): void;
  synced(person: Person, items: readonly SyncItem[]): void;
  host(): WorkspaceGitIdentity;
}

interface TrackedPerson {
  key: string;
  name: string;
  identity: WorkspaceGitIdentity;
  fallbackNotice?: string;
}

const complete = (identity: WorkspaceGitIdentity): identity is Required<WorkspaceGitIdentity> =>
  !!identity.name && !!identity.email;

/** Shared-session commit attribution. The prompt's sender authors; everyone else who spoke in the task co-authors. */
export function createCommitAttribution(hostIdentity: WorkspaceGitIdentity): CommitAttributionTracker {
  const host: TrackedPerson = { key: 'host', name: 'the session host', identity: hostIdentity };
  const participants = new Map<string, TrackedPerson>();
  let current = host;

  const tracked = (person: Person | undefined): TrackedPerson => {
    if (!person || person.role === 'owner') return host;
    const key = person.id;
    const existing = participants.get(key);
    if (existing) return existing;
    const sent = person.gitIdentity ?? {};
    const missing = !sent.name || !sent.email;
    const identity = {
      name: sent.name ?? hostIdentity.name,
      email: sent.email ?? hostIdentity.email,
    };
    const trackedPerson: TrackedPerson = {
      key,
      name: person.name,
      identity,
      ...(missing
        ? {
            fallbackNotice: `${person.name} did not send a complete git identity, so commits use the session host's identity`,
          }
        : {}),
    };
    participants.set(key, trackedPerson);
    return trackedPerson;
  };

  return {
    host: () => hostIdentity,
    sent(person) {
      const sender = tracked(person);
      if (!participants.has(sender.key) && sender !== host) participants.set(sender.key, sender);
      current = sender;
    },
    synced(person, items) {
      if (items.some((item) => item.who === 'user')) tracked(person);
    },
    source() {
      const author = `${current.identity.name ?? ''}\u0000${current.identity.email ?? ''}`;
      const seen = new Set<string>([author]);
      const coAuthors = [...participants.values()]
        .filter((person) => person.key !== current.key)
        .map((person) => person.identity)
        .filter(complete)
        .filter((identity) => {
          const key = `${identity.name}\u0000${identity.email}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      return {
        identity: current.identity,
        coAuthors,
        ...(current.fallbackNotice ? { fallbackNotice: current.fallbackNotice } : {}),
      };
    },
  };
}
