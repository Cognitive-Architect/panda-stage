import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import type { LocalQaIssueCode } from './localQaPreflight';

export type CreativeExceptionScope = 'shot' | 'character' | 'series';

export interface DirectorCreativeException {
  readonly id: string;
  /** Default is 'shot'. Broader 'character' or 'series' scopes require explicit directorApproved = true (#2711). */
  readonly scope: CreativeExceptionScope;
  readonly directorApproved: boolean;
  readonly issueCode: LocalQaIssueCode | string;
  readonly shotId?: string;
  readonly characterId?: string;
  readonly seriesId?: string;
  readonly reason: string;
  /** Content hash of the action/asset/composition inputs when the exception was granted. */
  readonly inputFingerprint: string;
  readonly createdAt: string;
}

export interface CreativeExceptionMatchContext {
  readonly issueCode: LocalQaIssueCode | string;
  readonly shotId: string;
  readonly characterId?: string;
  readonly seriesId?: string;
  readonly currentInputFingerprint: string;
}

export type CreativeExceptionCheckResult =
  | { readonly matched: true; readonly exception: DirectorCreativeException }
  | { readonly matched: false; readonly invalidatedReason?: 'input-changed' | 'unapproved-broad-scope' };

export function computeExceptionInputFingerprint(inputs: {
  readonly actionId?: string;
  readonly assetIds?: readonly string[];
  readonly compositionHash?: string;
}): string {
  return bytesToHex(sha256(stableReceiptJson(inputs)));
}

/**
 * Creates a validated director creative exception (#2711):
 * - Defaults to `scope: 'shot'` (current shot only).
 * - Broader `'character'` or `'series'` scopes are rejected unless explicitly approved by the director.
 * - Binds to `inputFingerprint` so any change to underlying action/asset/composition automatically invalidates it.
 */
export function createCreativeException(input: {
  readonly id: string;
  readonly scope?: CreativeExceptionScope;
  readonly directorApproved?: boolean;
  readonly issueCode: LocalQaIssueCode | string;
  readonly shotId?: string;
  readonly characterId?: string;
  readonly seriesId?: string;
  readonly reason: string;
  readonly inputFingerprint: string;
  readonly createdAt?: string;
}): DirectorCreativeException {
  const scope = input.scope ?? 'shot';
  const directorApproved = input.directorApproved ?? (scope === 'shot');
  if (scope !== 'shot' && !directorApproved) {
    throw new Error(
      `Creative exception scope "${scope}" requires explicit directorApproved = true; default scope is "shot".`,
    );
  }
  if (scope === 'shot' && !input.shotId) {
    throw new Error('Shot-scoped creative exception requires shotId.');
  }
  if (scope === 'character' && !input.characterId) {
    throw new Error('Character-scoped creative exception requires characterId.');
  }
  if (scope === 'series' && !input.seriesId) {
    throw new Error('Series-scoped creative exception requires seriesId.');
  }
  if (!input.reason.trim()) {
    throw new Error('Creative exception requires a non-empty director reason.');
  }
  return {
    id: input.id,
    scope,
    directorApproved,
    issueCode: input.issueCode,
    ...(input.shotId ? { shotId: input.shotId } : {}),
    ...(input.characterId ? { characterId: input.characterId } : {}),
    ...(input.seriesId ? { seriesId: input.seriesId } : {}),
    reason: input.reason.trim(),
    inputFingerprint: input.inputFingerprint,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

/**
 * Evaluates whether a QA issue is covered by an active, non-stale creative exception.
 */
export function matchCreativeException(
  exceptions: readonly DirectorCreativeException[],
  context: CreativeExceptionMatchContext,
): CreativeExceptionCheckResult {
  let invalidatedReason: 'input-changed' | 'unapproved-broad-scope' | undefined;

  for (const exc of exceptions) {
    if (exc.issueCode !== context.issueCode) continue;

    const scopeMatches =
      (exc.scope === 'shot' && exc.shotId === context.shotId) ||
      (exc.scope === 'character' && Boolean(context.characterId) && exc.characterId === context.characterId) ||
      (exc.scope === 'series' && Boolean(context.seriesId) && exc.seriesId === context.seriesId);

    if (!scopeMatches) continue;

    if (exc.scope !== 'shot' && !exc.directorApproved) {
      invalidatedReason = 'unapproved-broad-scope';
      continue;
    }

    if (exc.inputFingerprint !== context.currentInputFingerprint) {
      invalidatedReason = 'input-changed';
      continue;
    }

    return { matched: true, exception: exc };
  }

  return invalidatedReason ? { matched: false, invalidatedReason } : { matched: false };
}
