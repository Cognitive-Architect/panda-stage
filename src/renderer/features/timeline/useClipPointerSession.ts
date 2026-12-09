import { useCallback, useLayoutEffect, useRef } from 'react';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { isImeComposingEvent } from '../../ui/keyboard';

type Pointer = Pick<PointerEvent, 'pointerId' | 'timeStamp'>;

interface ClipPointerSession<Draft> {
  pointer: Pointer;
  capture: HTMLElement | null;
  draft: Draft;
  listeners: AbortController;
  projectInstanceId: number | null;
  revision: number | undefined;
}

export function takeClipPointerSession<Draft>(
  ref: { current: ClipPointerSession<Draft> | null },
  pointer?: Pointer,
): Draft | undefined {
  const session = ref.current;
  if (!session || (pointer && !matches(session.pointer, pointer))) return;
  ref.current = null;
  session.listeners.abort();
  const { capture, pointer: { pointerId } } = session;
  if (capture?.hasPointerCapture(pointerId)) capture.releasePointerCapture(pointerId);
  return session.draft;
}

function matches(start: Pointer, event: Pointer): boolean {
  return start.pointerId === event.pointerId && start.timeStamp <= event.timeStamp;
}

export function useClipPointerSession<Draft>(
  scope: string,
  clearPreview: (preview: null) => void,
  suspended: boolean,
) {
  const active = useRef<ClipPointerSession<Draft> | null>(null);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const revision = editorProjectStore.getSnapshot()?.revision;

  const finish = useCallback((pointer?: Pointer) => {
    const session = active.current;
    const draft = takeClipPointerSession(active, pointer);
    if (!session || draft === undefined) return;
    clearPreview(null);
    if (!pointer || (session.projectInstanceId === editorProjectStore.getProjectInstanceId() &&
      session.revision === editorProjectStore.getSnapshot()?.revision)) return draft;
  }, [clearPreview]);

  useLayoutEffect(() => () => { finish(); }, [scope, finish, projectInstanceId, revision, suspended]);

  const start = ({ pointerId, timeStamp }: Pointer, capture: HTMLElement | null, draft: Draft): void => {
    const listeners = new AbortController();
    capture?.setPointerCapture(pointerId);
    active.current = {
      pointer: { pointerId, timeStamp }, capture, draft, listeners,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      revision: editorProjectStore.getSnapshot()?.revision,
    };
    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposingEvent(event)) return;
      event.preventDefault();
      finish();
    }, { signal: listeners.signal });
    if (!capture) {
      // Untimed dialogue has no capture. A release outside the clip only cancels it.
      const cancelOutsideClip = (event: PointerEvent) => { finish(event); };
      window.addEventListener('pointerup', cancelOutsideClip, { signal: listeners.signal });
      window.addEventListener('pointercancel', cancelOutsideClip, { signal: listeners.signal });
    }
  };

  return {
    isActive: () => active.current !== null,
    start,
    finish,
    draftFor: (pointer: Pointer) => {
      const session = active.current;
      return session && matches(session.pointer, pointer) ? session.draft : undefined;
    },
    lostCapture: (event: Pointer & { target: EventTarget }) => {
      const capture = active.current?.capture;
      if (capture && event.target === capture && !capture.hasPointerCapture(event.pointerId)) finish(event);
    },
  };
}
