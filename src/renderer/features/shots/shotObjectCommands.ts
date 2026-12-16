import type { Shot } from '../../../domain';
import {
  Clapperboard,
  Copy,
  Clock3,
  Layers3,
  LockKeyhole,
  LockKeyholeOpen,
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
  /** True when this command hands keyboard focus to an in-place editor. */
  readonly transfersFocus?: boolean;
  /** Returns false if the request was rejected (e.g. stale target/project). */
  readonly run: () => boolean | void;
}

export interface ShotObjectCommandHandlers {
  onEdit: (kind: ShotObjectEditorKind) => boolean;
  onDuplicate: () => void;
  onDuplicateStructure: (includeNonDialogueAudio: boolean) => void;
  approval?: 'approved' | 'review';
  onApproval?: (kind: 'finalize' | 'unlock') => boolean;
  onTakes?: () => boolean;
  onSaveTemplate: () => void;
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
  const commands: ShotObjectCommand[] = [
    {
      id: 'rename',
      label: '重命名',
      icon: Pencil,
      group: 'edit',
      transfersFocus: true,
      run: () => handlers.onEdit('rename'),
    },
    {
      id: 'duration',
      label: '时长',
      icon: Clock3,
      group: 'edit',
      transfersFocus: true,
      run: () => handlers.onEdit('duration'),
    },
    ...(handlers.onApproval && handlers.approval !== 'approved' ? [{
      id: 'finalize',
      label: handlers.approval === 'review' ? '重新定稿' : '定稿镜头',
      icon: LockKeyhole,
      group: 'edit' as const,
      run: () => handlers.onApproval?.('finalize'),
    }] : []),
    ...(handlers.onApproval && handlers.approval ? [{
      id: 'unlock',
      label: '解除定稿',
      icon: LockKeyholeOpen,
      group: 'edit' as const,
      run: () => handlers.onApproval?.('unlock'),
    }] : []),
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
    ...(handlers.onTakes ? [{
      id: 'takes',
      label: '镜头方案…',
      icon: Clapperboard,
      group: 'template' as const,
      transfersFocus: true,
      run: handlers.onTakes,
    }] : []),
    {
      id: 'save-template',
      label: '存为镜头模板…',
      icon: LayoutTemplate,
      group: 'template',
      run: handlers.onSaveTemplate,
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
  return handlers.approval
    ? commands.filter(command => !['rename', 'duration', 'takes', 'delete'].includes(command.id))
    : commands;
}
