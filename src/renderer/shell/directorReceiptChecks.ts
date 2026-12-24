import type { z } from 'zod';
import { directorSelectionKey, type DesktopDirectorCommandSchema } from '../../shared/desktop-automation-director-api';

type Command = z.infer<typeof DesktopDirectorCommandSchema>;
export type DirectorReviewEdit = Extract<Command['action'], { kind: 'reverse' | 'restore' }>;
type ReceiptCheck = { action: DirectorReviewEdit; revision: number; inFlight: boolean; editKey: string; historyScopes: string[] };

export const directorReceiptScope = ({ sessionId, projectId, instanceId }: Command['session'], shotId: string) =>
  JSON.stringify([sessionId, projectId, instanceId, shotId]);

export const directorReceiptEditKey = ({ sessionId, projectId, instanceId }: Command['session'], action: DirectorReviewEdit) =>
  JSON.stringify([sessionId, projectId, instanceId, action.kind, action.reviewId,
    action.kind === 'reverse' && action.selection ? directorSelectionKey(action.selection) : null,
    action.kind === 'reverse' && action.groups ? action.groups.map(group => group.shotId + ':' + group.kind).sort() : null,
    action.kind === 'reverse' && !!action.preserveConflicts]);

/** The open project's EditorShell owns these transient checks, not the rehearsal panel. */
export function createDirectorReceiptChecks(instanceId: number | null) {
  const entries = new Map<string, ReceiptCheck>();
  const recordedVersions = new Map<string, number>();
  const listeners = new Set<() => void>();
  return {
    instanceId,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: (scope: string) => entries.get(scope),
    recordedVersion: (scope: string) => recordedVersions.get(scope) ?? 0,
    replace(scope: string, expected: ReceiptCheck | undefined, next: ReceiptCheck | undefined, recorded = false) {
      if (entries.get(scope) !== expected) return false;
      if (next && [...entries.values()].some(entry => entry !== expected && entry.editKey === next.editKey)) return false;
      if (next) entries.set(scope, next);
      else entries.delete(scope);
      if (recorded) for (const key of expected?.historyScopes ?? [scope]) {
        recordedVersions.set(key, (recordedVersions.get(key) ?? 0) + 1);
      }
      listeners.forEach(listener => listener());
      return true;
    },
  };
}

export type DirectorReceiptChecks = ReturnType<typeof createDirectorReceiptChecks>;
