import { createContext, memo, useCallback, useContext, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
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

// A revision can update the card or available actions without rebuilding
// two Radix menus for every visible asset. Open menus still read live actions.
const AssetContent = createContext<{ children: ReactNode; commands: readonly AssetObjectCommand[] }>({
  children: null, commands: [],
});

function CardContent() {
  return useContext(AssetContent).children;
}

function Actions({ Item, transferredFocus }: {
  Item: typeof DropdownMenu.Item | typeof ContextMenu.Item;
  transferredFocus: RefObject<boolean>;
}) {
  return useContext(AssetContent).commands.map(command => (
    <Item key={command.id} data-asset-command={command.id} data-danger={command.danger || undefined}
      aria-label={command.reason ? `${command.label}，${command.reason}` : command.label}
      title={command.reason} disabled={Boolean(command.reason)}
      onSelect={() => { transferredFocus.current = command.run() === true; }}>
      {command.label}
    </Item>
  ));
}

export function AssetObjectMenu({ label, itemId, commands, onTarget, children }: {
  label: string;
  itemId: string;
  commands: readonly AssetObjectCommand[];
  onTarget(): void;
  children: ReactNode;
}): React.JSX.Element {
  const target = useRef(onTarget);
  useLayoutEffect(() => { target.current = onTarget; }, [onTarget]);
  const selectTarget = useCallback(() => target.current(), []);
  return <AssetContent.Provider value={{ children, commands }}>
    <MenuFrame itemId={itemId} label={label} enabled={commands.length > 0} onTarget={selectTarget} />
  </AssetContent.Provider>;
}

const MenuFrame = memo(function MenuFrame({ label, itemId, enabled, onTarget }: {
  label: string; itemId: string; enabled: boolean; onTarget(): void;
}) {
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
  return (
    <ContextMenu.Root modal={false} onOpenChange={handleOpenChange}>
      <ContextMenu.Trigger asChild disabled={!enabled}>
        <div className="asset-browser-item" data-asset-browser-item-id={itemId} ref={itemRef}>
          <CardContent />
          {enabled && <DropdownMenu.Root modal={false} onOpenChange={handleOpenChange}>
            <DropdownMenu.Trigger asChild>
              <IconButton className="asset-browser-more" variant="secondary" aria-label={`${label}的操作`} title="更多操作"
                icon={<DecorativeIcon icon={Ellipsis} size={15} />} />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="workbench-menu asset-object-menu" align="end"
                collisionPadding={8} sideOffset={4} onCloseAutoFocus={returnFocus} onInteractOutside={markOutsideInteraction}>
                <Actions Item={DropdownMenu.Item} transferredFocus={transferredFocus} />
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>}
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content aria-label={label} className="workbench-menu asset-object-menu" collisionPadding={8} onCloseAutoFocus={returnFocus}
          onInteractOutside={markOutsideInteraction}>
          <Actions Item={ContextMenu.Item} transferredFocus={transferredFocus} />
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});
