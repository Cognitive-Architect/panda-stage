import { createContext, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type { Project } from '../../../domain';
import { useExportForegroundPlayback } from '../../shell/exportForegroundPlayback';
import type { CharacterInstanceEditScope, CharacterInstanceItemSelection } from '../../stores/selectionStore';

export interface CanvasPropertyPreview {
  project: Project;
  instance: number | null;
  revision: number;
  shotId: string;
  layerId: string | null;
  previewTimeMs?: number;
  batchScope?: { ids: readonly string[]; autoKey: boolean };
  characterActionScope?: { instanceEdit: CharacterInstanceEditScope; selection: CharacterInstanceItemSelection | null };
  characterPartScope?: {
    instanceEdit: CharacterInstanceEditScope; partId?: string; autoKey: boolean;
    selection?: CharacterInstanceItemSelection | null;
  };
  timeMs: number;
}

export const CanvasPropertyPreviewContext = createContext<CanvasPropertyPreview | null>(null);
export const SetCanvasPropertyPreviewContext = createContext<Dispatch<SetStateAction<CanvasPropertyPreview | null>> | null>(null);

export function CanvasPropertyPreviewProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [preview, setPreview] = useState<CanvasPropertyPreview | null>(null);
  // Only the existing running character-action audition uses this scope;
  // static property drafts do not hold the renderer.
  useExportForegroundPlayback(Boolean(preview?.characterActionScope && preview.previewTimeMs !== undefined));
  return <SetCanvasPropertyPreviewContext.Provider value={setPreview}>
    <CanvasPropertyPreviewContext.Provider value={preview}>{children}</CanvasPropertyPreviewContext.Provider>
  </SetCanvasPropertyPreviewContext.Provider>;
}
