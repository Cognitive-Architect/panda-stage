import type { AssetFolderRelinkScope, AssetFolderRelinkResponse, AssetFolderRelinkApply, AssetFolderRelinkApplyResponse } from '../../../shared/genesis-completion-api';
import type { GenesisRestoreRequest, GenesisRestoreResponse } from '../../../shared/genesis-completion-api';
import type { GenesisVisualCommitRequest, GenesisVisualCommitResponse, GenesisVisualPlanRequest, GenesisVisualPlanResponse } from '../../../shared/genesis-visual-api';
import type { ExternalAppearanceApplyRequest, ExternalAppearanceApplyResponse } from '../../../shared/character-appearance-api';
import type { ProjectResourceImportChooseRequest, ProjectResourceImportChooseResponse } from '../../../shared/project-resource-import-api';
import { createContext } from 'react';
import type { Project } from '../../../domain';
import type {
  GenesisScriptCommitRequest, GenesisScriptCommitResponse, GenesisScriptCompareRequest, GenesisScriptCompareResponse, GenesisScriptPlanRequest, GenesisScriptPlanResponse,
} from '../../../shared/genesis-script-api';

export interface EditorialPreviewGeometry {
  width: number;
  height: number;
  fit: 'contain' | 'cover';
  cropPosition?: number;
  startTimeMs?: number;
  startPaused?: boolean;
  /** Internal guard for a transient Project comparison; never a command-supplied model. */
  readOnlySource?: Project;
  takeAudition?: import('../../../domain/services/EditorialSequenceService').EditorialTakeAudition;
  soundAudition?: import('../../../domain/services/EditorialCueRetimeService').OccurrenceSoundAuditionPlan;
  /** Revalidate the exact named audio sources before each explicit playback. */
  validateSoundAudition?: (variantId: string) => Promise<void>;
  sceneCutEdits?: 'saved-version';
}

export interface GenesisScriptActions {
  /** Existing workbench preview lifecycle, not a second playback state. */
  previewOpen?: boolean;
  plan(request: GenesisScriptPlanRequest): Promise<GenesisScriptPlanResponse>;
  compare?(request: GenesisScriptCompareRequest): Promise<GenesisScriptCompareResponse>;
  commit(request: GenesisScriptCommitRequest, label: string,
    present: (shotId: string, project: Project) => boolean,
    settled?: (response: GenesisScriptCommitResponse) => void): Promise<GenesisScriptCommitResponse>;
  reconcile?(token: string): Promise<void>;
  chooseAppearance?(request: ProjectResourceImportChooseRequest): Promise<ProjectResourceImportChooseResponse>;
  applyAppearance?(request: ExternalAppearanceApplyRequest): Promise<ExternalAppearanceApplyResponse>;
  planFolderRelink?(request: AssetFolderRelinkScope): Promise<AssetFolderRelinkResponse>;
  applyFolderRelink?(request: AssetFolderRelinkApply): Promise<AssetFolderRelinkApplyResponse>;
  restoreAsset?(request: GenesisRestoreRequest): Promise<GenesisRestoreResponse>;
  planVisual?(request: GenesisVisualPlanRequest): Promise<GenesisVisualPlanResponse>;
  commitVisual?(request: GenesisVisualCommitRequest): Promise<GenesisVisualCommitResponse>;
  preview(project: Project, shotId: string, range?: 'project' | 'shot', geometry?: EditorialPreviewGeometry): boolean;
}

export const GenesisScriptContext = createContext<GenesisScriptActions | null>(null);
