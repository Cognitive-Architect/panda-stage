import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';

export type GraphicChoices = {
  list: Extract<FlaLibraryResult, { kind: 'occurrences' | 'pick-occurrence' }>;
  pngBase64: string;
  pick(selection: string | { x: number; y: number }): void;
  motion?(unitId: string): void;
};

export function FlaOccurrenceDialog({ list, pngBase64, pick, motion, close }: GraphicChoices & { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const choices = list.kind === 'occurrences' ? list.items : undefined;
  const showStage = Boolean(pngBase64) && (!choices || choices.length > 1);
  const items = showStage && choices ? [...choices].sort((a, b) => a.x - b.x || a.y - b.y) : choices;
  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal(); else node.open = true;
    return () => node.close?.();
  }, []);
  return <dialog ref={dialog} className="fla-occurrences" data-pick={showStage} aria-label="选择出场入镜" onCancel={close}
    onKeyDown={event => event.stopPropagation()}>
    <header>
      <strong>{list.kind === 'pick-occurrence' ? '点选舞台上的元件' : '选择出场入镜'} · 第 {list.frameIndex + 1} 帧</strong>
      {motion && choices?.length === 1 && <Button variant="secondary" aria-label="选取此出场的动作段"
        onClick={() => motion(choices[0]!.unitId)}>取动作段</Button>}
      <IconButton aria-label="取消选择出场" variant="secondary" icon={<X size={16} />} onClick={close} />
    </header>
    {showStage &&
      <img className="fla-pick-stage" src={'data:image/png;base64,' + pngBase64} alt="点选舞台出场" draggable={false}
        onClick={event => {
          const img = event.currentTarget, bounds = img.getBoundingClientRect();
          if (!img.naturalWidth || !img.naturalHeight || !bounds.width || !bounds.height) return;
          pick({ x: Math.floor((event.clientX - bounds.left) * img.naturalWidth / bounds.width),
            y: Math.floor((event.clientY - bounds.top) * img.naturalHeight / bounds.height) });
        }} />}
    {items &&
    <div>{items.map((item, index) => {
      const xy = Math.round(item.x) + '，' + Math.round(item.y);
      return <button key={item.unitId} type="button" title={item.address}
        aria-label={`出场 ${index + 1} · ${item.name} · ${xy}`} onClick={() => pick(item.unitId)}>
        {item.pngBase64 && <img alt="" src={'data:image/png;base64,' + item.pngBase64} />}
        <strong>{item.name}</strong>
        <span>{item.layer} · ({xy})</span>
        {item.firstFrame > 0 && <span>元件第 {item.firstFrame + 1} 帧起</span>}
      </button>;
    })}</div>}
  </dialog>;
}
