import { createContext, useCallback, useState } from 'react';
import type { Project } from '../../../domain';

export interface AnimationCurveDraft {
  project: Project;
  projectInstanceId: number | null;
  revision: number;
  shotId: string;
  layerId: string;
  timeMs: number;
  /** Private source curve changes compete directly with the docked preview. */
  owner?: 'character-source-amplitude' | 'character-source-retime' | 'native-amplitude';
}

function isSourceCurve(draft: AnimationCurveDraft | null) {
  return draft?.owner === 'character-source-amplitude' || draft?.owner === 'character-source-retime';
}

export const AnimationCurveDraftDispatch = createContext<((draft: AnimationCurveDraft | null) => void) | undefined>(undefined);

/** The shared visible draft owner; conditional clear never erases a replacement preview. */
export const AnimationCurveDraftOwnership = createContext<{ current: AnimationCurveDraft | null; clearIfCurrent: (draft: AnimationCurveDraft) => void } | undefined>(undefined);

/** Keep the established general source-over-dock precedence (template, arm,
 * etc.). Only private source curve editing participates in mutual replacement;
 * docked amplitude checks the actual effective canvas owner before adoption. */
export function useExclusiveAnimationCurveDrafts() {
  const [drafts, setDrafts] = useState<{ source: AnimationCurveDraft | null; docked: AnimationCurveDraft | null }>({ source: null, docked: null });
  const publishSource = useCallback((draft: AnimationCurveDraft | null) => {
    setDrafts(current => {
      if (isSourceCurve(draft)) {
        // A previously published template/arm/etc. has no new ownership
        // contract. Don't hide that still-actionable candidate.
        if ((current.source && !isSourceCurve(current.source)) ||
            (current.docked && current.docked.owner !== 'native-amplitude')) return current;
        return { source: draft, docked: null };
      }
      return { ...current, source: draft };
    });
  }, []);
  const publishDocked = useCallback((draft: AnimationCurveDraft | null) => {
    setDrafts(current => ({
      source: draft && isSourceCurve(current.source) ? null : current.source,
      docked: draft,
    }));
  }, []);
  const clearIfCurrent = useCallback((draft: AnimationCurveDraft) => {
    setDrafts(current => current.source !== draft && current.docked !== draft ? current : ({
      source: current.source === draft ? null : current.source,
      docked: current.docked === draft ? null : current.docked,
    }));
  }, []);
  return { ...drafts, publishSource, publishDocked, clearIfCurrent };
}
