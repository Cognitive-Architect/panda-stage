import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { FlaLibraryResult } from '../../../shared/fla-library-api';
import { IconButton } from '../../ui';

export type GraphicChoices = {
  list: Extract<FlaLibraryResult, { kind: 'occurrences' }>;
  pick(unitId: string): void;
};

export function FlaOccurrenceDialog({ list, pick, close }: GraphicChoices & { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal(); else node.open = true;
    return () => node.close?.();
  }, []);
  return <dialog ref={dialog} className="fla-occurrences" aria-label="选择出场入镜" onCancel={close}
    onKeyDown={event => event.stopPropagation()}>
    <header>
      <strong>选择出场入镜 · 第 {list.frameIndex + 1} 帧</strong>
      <IconButton aria-label="取消选择出场" variant="secondary" icon={<X size={16} />} onClick={close} />
    </header>
    <div>{list.items.map((item, index) => {
      const xy = Math.round(item.x) + '，' + Math.round(item.y);
      return <button key={item.unitId} type="button" title={item.address}
        aria-label={`出场 ${index + 1} · ${item.name} · ${xy}`} onClick={() => pick(item.unitId)}>
        {item.pngBase64 && <img alt="" src={'data:image/png;base64,' + item.pngBase64} />}
        <strong>{item.name}</strong>
        <span>{item.layer} · ({xy})</span>
        {item.firstFrame > 0 && <span>元件第 {item.firstFrame + 1} 帧起</span>}
      </button>;
    })}</div>
  </dialog>;
}
