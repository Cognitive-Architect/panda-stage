import type { LucideIcon } from 'lucide-react';
import {
  ArrowDown,
  ArrowUp,
  BringToFront,
  ClipboardPaste,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  GitBranch,
  Layers,
  Link2,
  Lock,
  Pencil,
  RefreshCw,
  SendToBack,
  SlidersHorizontal,
  Trash2,
  Unlink2,
  Unlock,
} from 'lucide-react';
import type { Layer } from '../../../domain';

export type LayerObjectCommandGroup =
  | 'edit'
  | 'select'
  | 'state'
  | 'order'
  | 'parent'
  | 'danger';

export interface LayerObjectCommand {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly group: LayerObjectCommandGroup;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly transfersFocus?: boolean;
  readonly run: () => boolean | void;
}

export interface BuildLayerObjectCommandsInput {
  readonly layer: Layer;
  readonly isBackground: boolean;
  readonly isControl: boolean;
  readonly isLocked: boolean;
  readonly isHidden: boolean;
  readonly canMoveForward: boolean;
  readonly canMoveBackward: boolean;
  readonly hasClipboard: boolean;
  readonly onRename: () => boolean | void;
  readonly onCopy: () => void;
  readonly onPaste: () => void;
  readonly onToggleVisible: () => void;
  readonly onToggleLocked: () => void;
  readonly onMoveForward: () => void;
  readonly onMoveBackward: () => void;
  readonly onBringToFront: () => void;
  readonly onSendToBack: () => void;
  readonly onOpenBaseParentPicker: () => boolean | void;
  readonly onDetachBaseParent: () => void;
  readonly onOpenDynamicParentPicker: () => boolean | void;
  readonly onFocusParentProperties?: () => void;
  readonly isInMultiSelection?: boolean;
  readonly isActiveLayer?: boolean;
  readonly onSetActiveLayer?: () => void;
  readonly onSelectSameSource?: () => void;
  readonly onSelectSameKind?: () => void;
  readonly onSelectChildren?: () => void;
  readonly onInvertSelection?: () => void;
  readonly onDelete: () => boolean | void;
}

/**
 * Single command table shared by both the row's right-click ContextMenu and
 * the row's More DropdownMenu. All commands operate strictly on the bound
 * target layer ID without implicitly switching primary selection (except the
 * explicit "父级属性" inspection action).
 */
export function buildLayerObjectCommands(
  input: BuildLayerObjectCommandsInput,
): LayerObjectCommand[] {
  const { layer, isBackground, isControl, isLocked, isHidden } = input;
  const editable = !isBackground && !isLocked;

  const commands: LayerObjectCommand[] = [
    {
      id: 'rename',
      label: '重命名',
      icon: Pencil,
      group: 'edit',
      disabled: !editable,
      transfersFocus: true,
      run: input.onRename,
    },
    {
      id: 'copy',
      label: '复制图层',
      icon: Copy,
      group: 'edit',
      disabled: !editable,
      run: input.onCopy,
    },
    {
      id: 'paste',
      label: '粘贴图层',
      icon: ClipboardPaste,
      group: 'edit',
      disabled: !input.hasClipboard,
      run: input.onPaste,
    },
    ...(input.isInMultiSelection && !input.isActiveLayer && input.onSetActiveLayer
      ? [
          {
            id: 'set-active-layer',
            label: '设为活动参照',
            icon: Crosshair,
            group: 'select' as const,
            disabled: isBackground,
            run: input.onSetActiveLayer,
          },
        ]
      : []),
    ...(input.onSelectSameSource && !isBackground
      ? [
          {
            id: 'select-same-source',
            label: '选同源实例',
            icon: Layers,
            group: 'select' as const,
            run: input.onSelectSameSource,
          },
        ]
      : []),
    ...(input.onSelectSameKind && !isBackground
      ? [
          {
            id: 'select-same-kind',
            label: '选同类型图层',
            icon: Layers,
            group: 'select' as const,
            run: input.onSelectSameKind,
          },
        ]
      : []),
    ...(input.onSelectChildren && !isBackground
      ? [
          {
            id: 'select-children',
            label: '选子级图层',
            icon: GitBranch,
            group: 'select' as const,
            run: input.onSelectChildren,
          },
        ]
      : []),
    ...(input.onInvertSelection && !isBackground
      ? [
          {
            id: 'invert-selection',
            label: '反选图层',
            icon: RefreshCw,
            group: 'select' as const,
            run: input.onInvertSelection,
          },
        ]
      : []),
    {
      id: 'toggle-visible',
      label: isHidden ? '显示图层' : '隐藏图层',
      icon: isHidden ? Eye : EyeOff,
      group: 'state',
      disabled: isLocked || isBackground || isControl,
      run: input.onToggleVisible,
    },
    {
      id: 'toggle-lock',
      label: isLocked ? '解锁图层' : '锁定图层',
      icon: isLocked ? Unlock : Lock,
      group: 'state',
      disabled: isBackground,
      run: input.onToggleLocked,
    },
    {
      id: 'move-forward',
      label: '上移一层',
      icon: ArrowUp,
      group: 'order',
      disabled: !editable || !input.canMoveForward,
      run: input.onMoveForward,
    },
    {
      id: 'move-backward',
      label: '下移一层',
      icon: ArrowDown,
      group: 'order',
      disabled: !editable || !input.canMoveBackward,
      run: input.onMoveBackward,
    },
    {
      id: 'bring-to-front',
      label: '置顶',
      icon: BringToFront,
      group: 'order',
      disabled: !editable || !input.canMoveForward,
      run: input.onBringToFront,
    },
    {
      id: 'send-to-back',
      label: '置底',
      icon: SendToBack,
      group: 'order',
      disabled: !editable || !input.canMoveBackward,
      run: input.onSendToBack,
    },
    {
      id: 'set-base-parent',
      label: '设置基础父级…',
      icon: Link2,
      group: 'parent',
      disabled: !editable,
      transfersFocus: true,
      run: input.onOpenBaseParentPicker,
    },
  ];

  if (layer.parentLayerId) {
    commands.push({
      id: 'detach-base-parent',
      label: '解除基础绑定',
      icon: Unlink2,
      group: 'parent',
      disabled: !editable,
      run: input.onDetachBaseParent,
    });
  }

  commands.push({
    id: 'set-dynamic-parent',
    label: '当前帧切换父级…',
    icon: GitBranch,
    group: 'parent',
    disabled: !editable,
    transfersFocus: true,
    run: input.onOpenDynamicParentPicker,
  });

  if (input.onFocusParentProperties) {
    commands.push({
      id: 'parent-properties',
      label: '父级属性',
      icon: SlidersHorizontal,
      group: 'parent',
      disabled: isBackground,
      run: input.onFocusParentProperties,
    });
  }

  commands.push({
    id: 'delete',
    label: '删除图层',
    icon: Trash2,
    group: 'danger',
    disabled: !editable,
    danger: true,
    transfersFocus: true,
    run: input.onDelete,
  });

  return commands;
}
