import { createContext, Fragment, memo, useContext, useRef, type ComponentType, type ReactNode } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { MoreHorizontal } from 'lucide-react';
import { DecorativeIcon, IconButton } from '../../ui';
import type { LayerObjectCommand } from './layerObjectCommands';

interface LayerObjectMenuItemProps {
  asChild?: boolean;
  disabled?: boolean;
  onSelect?: (event: Event) => void;
  children?: ReactNode;
}

const DropdownMenuItem = DropdownMenu.Item as unknown as ComponentType<LayerObjectMenuItemProps>;
const ContextMenuItem = ContextMenu.Item as unknown as ComponentType<LayerObjectMenuItemProps>;

// Only a mounted menu reads the row's current actions. Closed triggers can
// keep their identity across edits without retaining old command closures.
type ReadCommands = () => readonly LayerObjectCommand[];
const RowCommands = createContext<ReadCommands>(() => []);

interface LayerObjectMenuItemsProps {
  readonly Item: ComponentType<LayerObjectMenuItemProps>;
  readonly onSelectCommand: (command: LayerObjectCommand) => void;
}

function LayerObjectMenuItems({
  Item,
  onSelectCommand,
}: LayerObjectMenuItemsProps): React.JSX.Element {
  const commands = useContext(RowCommands)();
  return (
    <>
      {commands.map((command, index) => {
        const Icon = command.icon;
        const previous = commands[index - 1];
        return (
          <Fragment key={command.id}>
            {previous && previous.group !== command.group ? (
              <div className="workbench-layer-menu-separator" role="separator" />
            ) : null}
            <Item
              asChild
              disabled={command.disabled}
              onSelect={() => onSelectCommand(command)}
            >
              <button
                className={`workbench-layer-menu-item${command.danger ? ' workbench-layer-menu-danger' : ''}`}
                data-danger={command.danger ? 'true' : undefined}
                data-testid={`layer-menu-${command.id}`}
                disabled={command.disabled}
                type="button"
              >
                <Icon aria-hidden="true" size={14} />
                <span>{command.label}</span>
              </button>
            </Item>
          </Fragment>
        );
      })}
    </>
  );
}

export interface LayerObjectMenuTriggerProps {
  readonly layerId: string;
  readonly layerName: string;
  readonly onOpenChange?: (layerId: string, open: boolean) => void;
}

export const LayerObjectMenuTrigger = memo(function LayerObjectMenuTrigger({
  layerId,
  layerName,
  onOpenChange,
}: LayerObjectMenuTriggerProps): React.JSX.Element {
  const handedOffRef = useRef(false);
  return (
    <DropdownMenu.Root modal={false} onOpenChange={open => onOpenChange?.(layerId, open)}>
      <DropdownMenu.Trigger asChild>
        <IconButton
          variant="secondary"
          className="workbench-layer-more-trigger"
          aria-label={`图层操作 ${layerName}`}
          data-layer-no-drag="true"
          data-testid="layer-row-more-trigger"
          title="图层操作"
          icon={<DecorativeIcon icon={MoreHorizontal} />}
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          aria-label={`图层操作 ${layerName}`}
          className="workbench-menu workbench-layer-object-menu"
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            if (handedOffRef.current) {
              handedOffRef.current = false;
              event.preventDefault();
            }
          }}
          sideOffset={4}
        >
          <LayerObjectMenuItems
            Item={DropdownMenuItem}
            onSelectCommand={(command) => {
              const accepted = command.run();
              handedOffRef.current =
                Boolean(command.transfersFocus) && accepted !== false;
            }}
          />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
});

export interface LayerObjectContextMenuProps {
  readonly layerName: string;
  readonly getCommands: ReadCommands;
  readonly children: ReactNode;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onReturnFocus?: () => void;
}

export function LayerObjectContextMenu({
  layerName,
  getCommands,
  children,
  onOpenChange,
  onReturnFocus,
}: LayerObjectContextMenuProps): React.JSX.Element {
  const handedOffRef = useRef(false);
  return (
    <RowCommands.Provider value={getCommands}>
      <ContextMenu.Root modal={false} onOpenChange={onOpenChange}>
        <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content
            aria-label={`图层操作 ${layerName}`}
            className="workbench-menu workbench-layer-object-menu"
            collisionPadding={8}
            onCloseAutoFocus={(event) => {
              if (handedOffRef.current) {
                handedOffRef.current = false;
                event.preventDefault();
                return;
              }
              if (!onReturnFocus) return;
              event.preventDefault();
              onReturnFocus();
            }}
          >
            <LayerObjectMenuItems
              Item={ContextMenuItem}
              onSelectCommand={(command) => {
                const accepted = command.run();
                handedOffRef.current =
                  Boolean(command.transfersFocus) && accepted !== false;
              }}
            />
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    </RowCommands.Provider>
  );
}
