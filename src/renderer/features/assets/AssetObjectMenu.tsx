import { useRef, type ReactNode } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Ellipsis } from 'lucide-react';
import { DecorativeIcon, IconButton } from '../../ui';

export interface AssetObjectCommand {
  id: string;
  label: string;
  reason?: string;
  danger?: boolean;
  run(): boolean | void;
}

export function AssetObjectMenu({ label, itemId, commands, onTarget, children }: {
  label: string;
  itemId: string;
  commands: readonly AssetObjectCommand[];
  onTarget(): void;
  children: ReactNode;
}): React.JSX.Element {
  const itemRef = useRef<HTMLDivElement>(null);
  const transferredFocus = useRef(false);
  const interactedOutside = useRef(false);
  const handleOpenChange = (open: boolean) => {
    if (!open) return;
    interactedOutside.current = false;
    onTarget();
  };
  const returnFocus = (event: Event) => {
    event.preventDefault();
    if (!transferredFocus.current && !interactedOutside.current) {
      itemRef.current?.querySelector<HTMLElement>('[data-asset-browser-target]')?.focus({ preventScroll: true });
    }
    transferredFocus.current = false;
    interactedOutside.current = false;
  };
  const markOutsideInteraction = () => { interactedOutside.current = true; };
  const renderCommands = (Item: typeof DropdownMenu.Item | typeof ContextMenu.Item) => commands.map(command => (
    <Item key={command.id} data-asset-command={command.id} data-danger={command.danger || undefined}
      aria-label={command.reason ? `${command.label}，${command.reason}` : command.label}
      title={command.reason} disabled={Boolean(command.reason)}
      onSelect={() => { transferredFocus.current = command.run() === true; }}>
      {command.label}
    </Item>
  ));
  return (
    <ContextMenu.Root modal={false} onOpenChange={handleOpenChange}>
      <ContextMenu.Trigger asChild disabled={commands.length === 0}>
        <div className="asset-browser-item" data-asset-browser-item-id={itemId} ref={itemRef}>
          {children}
          {commands.length > 0 && <DropdownMenu.Root modal={false} onOpenChange={handleOpenChange}>
            <DropdownMenu.Trigger asChild>
              <IconButton className="asset-browser-more" variant="secondary" aria-label={`${label}的操作`} title="更多操作"
                icon={<DecorativeIcon icon={Ellipsis} size={15} />} />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="workbench-menu asset-object-menu" align="end"
                collisionPadding={8} sideOffset={4} onCloseAutoFocus={returnFocus} onInteractOutside={markOutsideInteraction}>
                {renderCommands(DropdownMenu.Item)}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>}
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content aria-label={label} className="workbench-menu asset-object-menu" collisionPadding={8} onCloseAutoFocus={returnFocus}
          onInteractOutside={markOutsideInteraction}>
          {renderCommands(ContextMenu.Item)}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
