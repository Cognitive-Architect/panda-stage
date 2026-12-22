import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react';

type Acquire = () => (() => void);
const ForegroundPlaybackContext = createContext<Acquire | undefined>(undefined);

/** Advisory ownership of the foreground transport for one open editor.
 * Overlapping auditions count once; releasing one cannot resume background work
 * while another is still active. This owns no playback clock or project state. */
export function ExportForegroundPlaybackProvider({ children, projectRoot, projectId, openInstanceId, editorPlaybackActive }: {
  children: ReactNode;
  projectRoot?: string;
  projectId?: string;
  openInstanceId: number | null;
  editorPlaybackActive: boolean;
}) {
  const acquire = useMemo<Acquire | undefined>(() => {
    if (!projectRoot || !projectId || openInstanceId === null) return;
    const context = { projectRoot, projectId, openInstanceId };
    const owners = new Set<symbol>();
    const notify = (active: boolean) => {
      void window.pandaStage?.exportPreparation?.resources?.({ operation: 'foreground', context, active }).catch(() => {});
    };
    return () => {
      const owner = Symbol();
      owners.add(owner);
      if (owners.size === 1) notify(true);
      return () => { if (owners.delete(owner) && owners.size === 0) notify(false); };
    };
  }, [projectRoot, projectId, openInstanceId]);
  useLayoutEffect(() => editorPlaybackActive ? acquire?.() : undefined, [acquire, editorPlaybackActive]);
  return <ForegroundPlaybackContext.Provider value={acquire}>{children}</ForegroundPlaybackContext.Provider>;
}

export function useExportForegroundPlayback(active: boolean) {
  const acquire = useContext(ForegroundPlaybackContext);
  useLayoutEffect(() => active ? acquire?.() : undefined, [active, acquire]);
}
