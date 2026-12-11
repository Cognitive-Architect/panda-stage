import { useCallback, useSyncExternalStore } from 'react';

type Listener = () => void;

export const DIALOGUE_AUTHORING_TEXT_MAX_LENGTH = 10_000;

export type DialogueDraftSpeakerType = 'character' | 'narrator';

export interface DialogueDraftIdentity {
  projectRoot: string;
  shotId: string | null;
}

export interface DialogueAuthoringDraftSnapshot {
  singleSpeakerType: DialogueDraftSpeakerType;
  singleCharacterId: string;
  singleText: string;
  singleAudioAssetId?: string;
  batchRaw: string;
  batchMapping: Record<number, string>;
}

export interface SingleDialogueDraftErrors {
  speaker: string | null;
  text: string | null;
}

export function validateSingleDialogueDraft(
  draft: Pick<
    DialogueAuthoringDraftSnapshot,
    'singleCharacterId' | 'singleText'
  > & { singleSpeakerType?: DialogueDraftSpeakerType },
  characterIds: readonly string[],
): SingleDialogueDraftErrors {
  const text = draft.singleText.trim();
  const speaker =
    draft.singleSpeakerType === 'narrator'
      ? null
      : draft.singleCharacterId === ''
        ? '请选择角色。'
        : !characterIds.includes(draft.singleCharacterId)
          ? '所选角色已不存在，请重新选择。'
          : null;
  const textError =
    text.length === 0
      ? '请输入台词内容。'
      : text.length > DIALOGUE_AUTHORING_TEXT_MAX_LENGTH
        ? `台词内容不能超过 ${DIALOGUE_AUTHORING_TEXT_MAX_LENGTH} 个字符。`
        : null;
  return { speaker, text: textError };
}

const EMPTY_DRAFT: DialogueAuthoringDraftSnapshot = {
  singleSpeakerType: 'character',
  singleCharacterId: '',
  singleText: '',
  batchRaw: '',
  batchMapping: {},
};

const EMPTY_SNAPSHOT: DialogueAuthoringDraftSnapshot = Object.freeze({
  ...EMPTY_DRAFT,
  batchMapping: Object.freeze({}) as Record<number, string>,
});

/** Stable key for one open project instance's Shot draft space. */
export function dialogueDraftIdentityKey(identity: DialogueDraftIdentity): string {
  return `${identity.projectRoot}\u0000${identity.shotId ?? ''}`;
}

/**
 * Transient, non-persisted scratch state for the Dialogue Sheet authoring
 * inputs (single-add form + batch paste). It is deliberately NOT a project
 * mutation and never flows through History, save or the schema: it is the
 * uncommitted UI draft.
 *
 * The draft is bound to a (projectRoot, shotId) identity. Leaving an identity
 * suspends its snapshot instead of destroying it, so returning to the same
 * Shot restores the text and speaker mapping. A Shot A draft still can never be
 * committed into Shot B: the commit reads the Shot that is current at commit
 * time, and only the current identity's snapshot is visible. A different
 * project root drops the suspended snapshots, and `clear()` is the explicit
 * discard path used by cancel/abandon.
 *
 * The batch surface keeps additional task state (stable row ids, logical
 * ordinals, CSV slots and audio bindings). It is stashed here under the same
 * identity through the opaque `stashBatchSession`/`getBatchSession` pair so the
 * existing single draft owner remains the only owner of subtitle draft state.
 *
 * This is a single-sheet scratch buffer created by the DialogueSheet, not a
 * global draft framework.
 */
export class DialogueAuthoringDraft {
  private identity: DialogueDraftIdentity | null = null;
  private snapshot: DialogueAuthoringDraftSnapshot = { ...EMPTY_DRAFT };
  private readonly snapshots = new Map<
    string,
    { identity: DialogueDraftIdentity; snapshot: DialogueAuthoringDraftSnapshot }
  >();
  private readonly batchSessions = new Map<string, unknown>();
  private readonly batchGenerations = new Map<string, number>();
  private readonly listeners = new Set<Listener>();

  readonly getSnapshot = (): DialogueAuthoringDraftSnapshot => this.snapshot;

  /**
   * Snapshot for an explicit identity. Reading another Shot's suspended draft
   * never mutates the current binding; the authoring surfaces render from this
   * so a Shot switch can never paint or commit the previous Shot's text.
   */
  readonly getSnapshotForKey = (
    key: string | null,
  ): DialogueAuthoringDraftSnapshot => {
    if (key === null) return this.snapshot;
    return this.snapshots.get(key)?.snapshot ?? EMPTY_SNAPSHOT;
  };

  readonly getIdentityKey = (): string | null =>
    this.identity ? dialogueDraftIdentityKey(this.identity) : null;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Re-bind to an identity. Leaving an identity suspends its snapshot; binding
   * a Shot that still has a suspended snapshot restores it, while a fresh Shot
   * starts empty. Snapshots from another project root are dropped so a draft
   * can never survive into a different open project. Returns true when the
   * active identity actually changed.
   */
  bindIdentity(next: DialogueDraftIdentity): boolean {
    const nextKey = dialogueDraftIdentityKey(next);
    if (this.identity) {
      const currentKey = dialogueDraftIdentityKey(this.identity);
      if (currentKey === nextKey) return false;
      this.snapshots.set(currentKey, {
        identity: this.identity,
        snapshot: this.snapshot,
      });
    }
    for (const [key, entry] of [...this.snapshots]) {
      if (entry.identity.projectRoot !== next.projectRoot) {
        this.snapshots.delete(key);
        this.batchSessions.delete(key);
        this.batchGenerations.delete(key);
      }
    }
    this.identity = next;
    this.set(this.snapshots.get(nextKey)?.snapshot ?? { ...EMPTY_DRAFT });
    return true;
  }

  /**
   * Suspend or replace the opaque batch task state for an identity. The draft
   * owner stores it verbatim; only the batch surface understands the payload.
   */
  stashBatchSession(key: string, session: unknown): void {
    this.batchSessions.set(key, session);
  }

  getBatchGeneration(key: string): number {
    return this.batchGenerations.get(key) ?? 0;
  }

  getBatchSession<T>(key: string): T | undefined {
    return this.batchSessions.get(key) as T | undefined;
  }

  setSingleCharacterId(value: string): void {
    this.set({
      ...this.snapshot,
      singleCharacterId: value,
      singleSpeakerType: value === '' ? 'character' : this.snapshot.singleSpeakerType,
    });
  }

  /**
   * Switch the single-add speaker between a real Character and narration.
   * Narration clears the Character draft field so a stale character can never be
   * committed together with `speakerType: 'narrator'`.
   */
  setSingleSpeakerType(value: DialogueDraftSpeakerType): void {
    this.set({
      ...this.snapshot,
      singleSpeakerType: value,
      singleCharacterId: value === 'narrator' ? '' : this.snapshot.singleCharacterId,
    });
  }

  setSingleAudioAssetId(assetId: string | undefined): void {
    const next = { ...this.snapshot };
    if (assetId) next.singleAudioAssetId = assetId;
    else delete next.singleAudioAssetId;
    this.set(next);
  }

  setSingleText(value: string): void {
    this.set({ ...this.snapshot, singleText: value });
  }

  /**
   * Close the whole shared authoring shell and discard every transient field,
   * including the suspended batch task state, for the current identity only.
   */
  clear(): void {
    if (this.identity) {
      const key = dialogueDraftIdentityKey(this.identity);
      this.snapshots.delete(key);
      this.batchSessions.delete(key);
      this.batchGenerations.set(key, this.getBatchGeneration(key) + 1);
    }
    this.snapshot = { ...EMPTY_DRAFT };
    this.emit();
  }

  setBatchRaw(value: string, mapping = this.snapshot.batchMapping): void {
    this.set({ ...this.snapshot, batchRaw: value, batchMapping: mapping });
  }

  setBatchMapping(lineNumber: number, characterId: string): void {
    this.set({
      ...this.snapshot,
      batchMapping: { ...this.snapshot.batchMapping, [lineNumber]: characterId },
    });
  }

  private set(next: DialogueAuthoringDraftSnapshot): void {
    this.snapshot = next;
    if (this.identity) {
      const key = dialogueDraftIdentityKey(this.identity);
      this.snapshots.set(key, {
        identity: this.identity,
        snapshot: next,
      });
    }
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/**
 * Subscribe to one identity's draft snapshot without re-binding the owner.
 * Authoring surfaces use this so the render always paints the Shot that is
 * actually current, even during the layout-effect window before `bindIdentity`.
 */
export function useDialogueAuthoringDraft(
  draft: DialogueAuthoringDraft,
  identityKey: string | null,
): DialogueAuthoringDraftSnapshot {
  const subscribe = useCallback(
    (listener: Listener): (() => void) => draft.subscribe(listener),
    [draft],
  );
  const getSnapshot = useCallback(
    (): DialogueAuthoringDraftSnapshot => draft.getSnapshotForKey(identityKey),
    [draft, identityKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
