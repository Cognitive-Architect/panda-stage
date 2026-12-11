import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import type { GenesisActorInput } from '../../domain/services/GenesisActorService';
import { ResourceActivityDock } from './ResourceActivityDock';
import type { Ref } from 'react';
import type { ResourceActivity, ResourceCommands } from './ResourceActivityDock';
import type {
  CreateFlaCharacter,
  FlaCharacterCreateOperationState,
  QueryFlaCharacterCreateStatus,
} from '../features/fla-import/FlaCharacterImportFlow';
import type { CreateAdaptiveCharacterFromGraphic } from '../features/fla-import/createAdaptiveCharacterFromGraphic';
import type { ImportFlaGraphicInstance } from '../features/fla-import/fla-graphic-instance-import';
import type {
  PendingFlaCharacterCreateCredential,
  PendingFlaCharacterCreateRecord,
} from '../features/fla-import/fla-character-create-recovery';
import type {
  FlaCharacterCreateOutcome,
  FlaCharacterCreateStatusResponse,
} from '../../shared/fla-character-create-api';
import type { AdaptivePartsAssemblyActionsRef } from '../features/characters/CharacterManager';
import type { EditorShellLayoutMode } from './shellMode';

export interface LeftWorkspaceProps {
  projectSnapshot: EditorProjectSnapshot;
  commandsRef?: Ref<ResourceCommands>;
  onPreviewDraft?: (project: EditorProjectSnapshot['project'], startMs?: number) => void;
  shellMode?: EditorShellLayoutMode;
  drawerOpen?: boolean;
  docked?: boolean;
  /** Workbench panel visibility; false means the dock is closed or folded. */
  panelVisible?: boolean;
  /** The formal editor playback owner is preparing or playing. */
  playbackActive?: boolean;
  onDrawerOpenChange?(open: boolean): void;
  activeActivity?: ResourceActivity;
  onActiveActivityChange?(activity: ResourceActivity): void;
  adaptivePartsActionsRef?: AdaptivePartsAssemblyActionsRef;
  onCreateFlaCharacter?: CreateFlaCharacter;
  onCreateGenesisActor?: (input: GenesisActorInput) => Promise<string>;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onImportGraphicInstance?: ImportFlaGraphicInstance;
  onQueryFlaCharacterCreateStatus: QueryFlaCharacterCreateStatus;
  flaCharacterRecoveryRecord: PendingFlaCharacterCreateRecord;
  onQueryPendingFlaCharacterCreateStatus(
    credential: PendingFlaCharacterCreateCredential,
  ): Promise<FlaCharacterCreateStatusResponse>;
  onResolvePendingFlaCharacterRecovery(
    credential: PendingFlaCharacterCreateCredential,
    result: 'committed' | 'not-committed',
    committedOutcome?: FlaCharacterCreateOutcome,
  ): boolean | Promise<boolean>;
  onFlaCharacterRecoveryCredentialChange(
    credential: PendingFlaCharacterCreateCredential | null,
  ): void;
  onFlaCharacterOperationStateChange(
    state: FlaCharacterCreateOperationState,
  ): void;
  onSafeFlaCharacterExit(operationId: string): void;
  flaCharacterRecoveryAction?: React.JSX.Element | null;
  flaCharacterRecoveryBusy?: boolean;
  onFlaCharacterImportStart?(): void;
  onFlaCharacterCommitStateChange?(committing: boolean): void;
}

export function LeftWorkspace({
  projectSnapshot,
  commandsRef,
  onPreviewDraft,
  shellMode,
  drawerOpen,
  docked,
  panelVisible = true,
  playbackActive = false,
  onDrawerOpenChange,
  activeActivity,
  onActiveActivityChange,
  adaptivePartsActionsRef,
  onCreateFlaCharacter,
  onCreateGenesisActor,
  onCreateCharacterFromGraphic,
  onImportGraphicInstance,
  onQueryFlaCharacterCreateStatus,
  flaCharacterRecoveryRecord,
  onQueryPendingFlaCharacterCreateStatus,
  onResolvePendingFlaCharacterRecovery,
  onFlaCharacterRecoveryCredentialChange,
  onFlaCharacterOperationStateChange,
  onSafeFlaCharacterExit,
  flaCharacterRecoveryAction,
  flaCharacterRecoveryBusy,
  onFlaCharacterImportStart,
  onFlaCharacterCommitStateChange,
}: LeftWorkspaceProps): React.JSX.Element {
  return (
    <aside
      aria-label="左侧工作区"
      className="left-workspace"
      data-testid="left-workspace-scroll"
    >
      <ResourceActivityDock
        commandsRef={commandsRef}
        onPreviewDraft={onPreviewDraft}
        activeActivity={activeActivity}
        adaptivePartsActionsRef={adaptivePartsActionsRef}
        compact={
          docked ? false : shellMode === undefined ? undefined : shellMode === 'landscape'
        }
        drawerOpen={drawerOpen}
        docked={docked}
        hideSectionLabels={shellMode === 'portrait'}
        key={`resource:${projectSnapshot.projectRoot}`}
        onActiveActivityChange={onActiveActivityChange}
        onDrawerOpenChange={onDrawerOpenChange}
        panelVisible={panelVisible}
        playbackActive={playbackActive}
        onCreateFlaCharacter={onCreateFlaCharacter}
        onCreateGenesisActor={onCreateGenesisActor}
        onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
        onImportGraphicInstance={onImportGraphicInstance}
        onQueryFlaCharacterCreateStatus={onQueryFlaCharacterCreateStatus}
        flaCharacterRecoveryRecord={flaCharacterRecoveryRecord}
        onQueryPendingFlaCharacterCreateStatus={onQueryPendingFlaCharacterCreateStatus}
        onResolvePendingFlaCharacterRecovery={onResolvePendingFlaCharacterRecovery}
        onFlaCharacterRecoveryCredentialChange={onFlaCharacterRecoveryCredentialChange}
        onFlaCharacterOperationStateChange={onFlaCharacterOperationStateChange}
        onSafeFlaCharacterExit={onSafeFlaCharacterExit}
        flaCharacterRecoveryAction={flaCharacterRecoveryAction}
        flaCharacterRecoveryBusy={flaCharacterRecoveryBusy}
        onFlaCharacterImportStart={onFlaCharacterImportStart}
        onFlaCharacterCommitStateChange={onFlaCharacterCommitStateChange}
        presentation={shellMode === 'landscape' ? 'landscape' : 'default'}
        snapshot={projectSnapshot}
      />
    </aside>
  );
}
