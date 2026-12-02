import type { Shot } from '../../../domain';
import {
  Copy,
  Clock3,
  FilePlus2,
  Layers3,
  LayoutTemplate,
  Music2,
  Pencil,
  Trash2,
} from 'lucide-react';

/** The docked object menu opens one of these target-bound editors. */
export type ShotObjectEditorKind = 'rename' | 'duration';

/** Commands in the same group sit together; another group starts a separator. */
export type ShotObjectCommandGroup = 'edit' | 'duplicate' | 'template' | 'danger';

export interface ShotObjectCommand {
  readonly id: string;
  readonly label: string;
  readonly icon: typeof Pencil;
  readonly group: ShotObjectCommandGroup;
  readonly danger?: boolean;
  readonly run: () => void;
}

export interface ShotObjectCommandHandlers {
  onEdit: (kind: ShotObjectEditorKind) => void;
  onDuplicate: () => void;
  onDuplicateStructure: (includeNonDialogueAudio: boolean) => void;
  onSaveTemplate: () => void;
  onCreateFromTemplate: () => void;
  onRemove: () => void;
}

/** BGM/SFX retention is only offered when the target actually carries it. */
export function hasRetainableShotAudio(
  shot: Pick<Shot, 'audioClips'>,
): boolean {
  return shot.audioClips.some((clip) => clip.role !== 'dialogue');
}

/**
 * The single object-command definition for one Shot. The docked list renders
 * this exact list twice: as the row's context menu and as its more menu.
 */
export function buildShotObjectCommands(
  shot: Pick<Shot, 'audioClips'>,
  handlers: ShotObjectCommandHandlers,
): readonly ShotObjectCommand[] {
  return [
    {
      id: 'rename',
      label: '重命名',
      icon: Pencil,
      group: 'edit',
      run: () => handlers.onEdit('rename'),
    },
    {
      id: 'duration',
      label: '时长',
      icon: Clock3,
      group: 'edit',
      run: () => handlers.onEdit('duration'),
    },
    {
      id: 'duplicate',
      label: '复制镜头',
      icon: Copy,
      group: 'duplicate',
      run: handlers.onDuplicate,
    },
    {
      id: 'duplicate-structure',
      label: '仅复制布景与动作',
      icon: Layers3,
      group: 'duplicate',
      run: () => handlers.onDuplicateStructure(false),
    },
    ...(hasRetainableShotAudio(shot)
      ? [
          {
            id: 'duplicate-structure-with-audio',
            label: '复制结构并保留 BGM/音效',
            icon: Music2,
            group: 'duplicate' as const,
            run: () => handlers.onDuplicateStructure(true),
          },
        ]
      : []),
    {
      id: 'save-template',
      label: '存为镜头模板…',
      icon: LayoutTemplate,
      group: 'template',
      run: handlers.onSaveTemplate,
    },
    {
      id: 'create-from-template',
      label: '从模板新建镜头…',
      icon: FilePlus2,
      group: 'template',
      run: handlers.onCreateFromTemplate,
    },
    {
      id: 'delete',
      label: '移除镜头',
      icon: Trash2,
      group: 'danger',
      danger: true,
      run: handlers.onRemove,
    },
  ];
}
