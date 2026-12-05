import { useRef, useState, type ReactElement } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';

interface InspectorPropertyMenuProps {
  children: ReactElement;
  scope: string;
  clipboardKey: string;
  min?: number;
  max?: number;
  resetValue?: number;
  isCurrent: () => boolean;
  read: () => number | undefined;
  commit: (value: number) => void;
}

let propertyClipboard: { key: string; value: number } | undefined;

export function InspectorPropertyMenu({
  children, scope, clipboardKey, min, max, resetValue, isCurrent, read, commit,
}: InspectorPropertyMenuProps): React.JSX.Element {
  const openedScope = useRef<string | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const interactedOutside = useRef(false);
  const [canPaste, setCanPaste] = useState(false);
  const pasteValue = () => {
    const value = propertyClipboard?.key === clipboardKey ? propertyClipboard.value : undefined;
    return value !== undefined && value >= (min ?? -Infinity) && value <= (max ?? Infinity) ? value : undefined;
  };
  const run = (action: () => void) => {
    if (openedScope.current === scope && isCurrent()) action();
  };
  return (
    <ContextMenu.Root modal={false} onOpenChange={open => {
      if (!open) return;
      openedScope.current = scope;
      interactedOutside.current = false;
      setCanPaste(pasteValue() !== undefined);
    }}>
      <ContextMenu.Trigger asChild ref={node => { trigger.current = node; }}>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="workbench-menu" collisionPadding={8}
          onInteractOutside={() => { interactedOutside.current = true; }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (!interactedOutside.current && openedScope.current === scope) trigger.current?.focus();
          }} aria-label="属性操作">
          <ContextMenu.Item disabled={read() === undefined} onSelect={() => run(() => {
            const value = read();
            if (value !== undefined && Number.isFinite(value)) propertyClipboard = { key: clipboardKey, value };
          })}>复制属性值</ContextMenu.Item>
          <ContextMenu.Item disabled={!canPaste} onSelect={() => run(() => {
            const value = pasteValue();
            if (value !== undefined && value !== read()) commit(value);
          })}>粘贴属性值</ContextMenu.Item>
          {resetValue !== undefined && <ContextMenu.Item disabled={read() === resetValue} onSelect={() => run(() => {
            if (read() !== resetValue) commit(resetValue);
          })}>重置属性值</ContextMenu.Item>}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
