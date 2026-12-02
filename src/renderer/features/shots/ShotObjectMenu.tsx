import { Fragment, useRef, type ComponentType, type ReactNode } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { MoreHorizontal } from 'lucide-react';
import type { ShotObjectCommand } from './shotObjectCommands';

interface ShotObjectMenuItemProps {
  asChild?: boolean;
  disabled?: boolean;
  onSelect?: (event: Event) => void;
  children?: ReactNode;
}

// Both real Radix menus accept the same item props. The cast keeps one item
// renderer instead of a second hand-written copy of every command.
const DropdownMenuItem = DropdownMenu.Item as unknown as ComponentType<ShotObjectMenuItemProps>;
const ContextMenuItem = ContextMenu.Item as unknown as ComponentType<ShotObjectMenuItemProps>;

interface ShotObjectMenuItemsProps {
  commands: readonly ShotObjectCommand[];
  disabled?: boolean;
  Item: ComponentType<ShotObjectMenuItemProps>;
  onSelectCommand: (command: ShotObjectCommand) => void;
}

function ShotObjectMenuItems({
  commands,
  disabled = false,
  Item,
  onSelectCommand,
}: ShotObjectMenuItemsProps): React.JSX.Element {
  return (
    <>
      {commands.map((command, index) => {
        const Icon = command.icon;
        const previous = commands[index - 1];
        return (
          <Fragment key={command.id}>
            {previous && previous.group !== command.group ? (
              <div className="shot-quick-menu-separator" role="separator" />
            ) : null}
            <Item
              asChild
              disabled={disabled}
              onSelect={() => onSelectCommand(command)}
            >
              <button
                className={`shot-quick-action${command.danger ? ' shot-quick-delete' : ''}`}
                data-testid={`shot-quick-${command.id}`}
                disabled={disabled}
                type="button"
              >
                <Icon aria-hidden="true" size={16} />
                <span>{command.label}</span>
              </button>
            </Item>
          </Fragment>
        );
      })}
    </>
  );
}

export interface ShotObjectMenuTriggerProps {
  commands: readonly ShotObjectCommand[];
  disabled?: boolean;
}

/** The row's always-present more entry. */
export function ShotObjectMenuTrigger({
  commands,
  disabled = false,
}: ShotObjectMenuTriggerProps): React.JSX.Element {
  const handedOffToEditorRef = useRef(false);
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          aria-label="更多镜头操作"
          className="shot-quick-action shot-quick-trigger"
          data-testid="shot-quick-more"
          disabled={disabled}
          title="更多镜头操作"
          type="button"
        >
          <MoreHorizontal aria-hidden="true" size={16} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          className="workbench-menu shot-quick-docked-menu"
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            if (handedOffToEditorRef.current) {
              handedOffToEditorRef.current = false;
              event.preventDefault();
            }
          }}
          sideOffset={4}
        >
          <ShotObjectMenuItems
            commands={commands}
            disabled={disabled}
            Item={DropdownMenuItem}
            onSelectCommand={(command) => {
              const accepted = command.run();
              handedOffToEditorRef.current =
                Boolean(command.transfersFocus) && accepted !== false;
            }}
          />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export interface ShotObjectContextMenuProps extends ShotObjectMenuTriggerProps {
  children: ReactNode;
  /** The row owns the real return target; the menu never guesses one. */
  onReturnFocus?: () => void;
}

/** The right-click entry renders the same commands for the same target. */
export function ShotObjectContextMenu({
  children,
  commands,
  disabled = false,
  onReturnFocus,
}: ShotObjectContextMenuProps): React.JSX.Element {
  const handedOffToEditorRef = useRef(false);
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className="workbench-menu shot-quick-docked-menu"
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            if (handedOffToEditorRef.current) {
              handedOffToEditorRef.current = false;
              event.preventDefault();
              return;
            }
            if (!onReturnFocus) return;
            event.preventDefault();
            onReturnFocus();
          }}
        >
          <ShotObjectMenuItems
            commands={commands}
            disabled={disabled}
            Item={ContextMenuItem}
            onSelectCommand={(command) => {
              const accepted = command.run();
              handedOffToEditorRef.current =
                Boolean(command.transfersFocus) && accepted !== false;
            }}
          />
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
