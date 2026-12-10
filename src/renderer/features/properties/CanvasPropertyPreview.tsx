import { createContext, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type { Project } from '../../../domain';
import type { CharacterInstanceEditScope } from '../../stores/selectionStore';

export interface CanvasPropertyPreview {
  project: Project;
  instance: number | null;
  revision: number;
  shotId: string;
  layerId: string | null;
  previewTimeMs?: number;
  batchScope?: { ids: readonly string[]; autoKey: boolean };
  characterPartScope?: { instanceEdit: CharacterInstanceEditScope; partId: string; autoKey: boolean };
  timeMs: number;
}

export const CanvasPropertyPreviewContext = createContext<CanvasPropertyPreview | null>(null);
export const SetCanvasPropertyPreviewContext = createContext<Dispatch<SetStateAction<CanvasPropertyPreview | null>> | null>(null);

export function CanvasPropertyPreviewProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [preview, setPreview] = useState<CanvasPropertyPreview | null>(null);
  return <SetCanvasPropertyPreviewContext.Provider value={setPreview}>
    <CanvasPropertyPreviewContext.Provider value={preview}>{children}</CanvasPropertyPreviewContext.Provider>
  </SetCanvasPropertyPreviewContext.Provider>;
}
