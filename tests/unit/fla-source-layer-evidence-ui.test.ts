// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { FlaGraphicSourceEvidencePanel } from '../../src/renderer/features/timeline/FlaGraphicSourceEvidencePanel';

it('labels authored hiding separately from the known fallback and jumps to its exact original source frame', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el), onJump = vi.fn();
  try {
    await act(async () => root.render(createElement(FlaGraphicSourceEvidencePanel, {
      evidence: { rows: [
        { kind: 'authored-hidden', layerIndex: 0, layerName: '作者隐藏', startFrame: 0, endFrameExclusive: 5, reason: 'layer-flag' },
        { kind: 'shape-tween-held-start', layerIndex: 1, layerName: '补间异常', startFrame: 1, endFrameExclusive: 4,
          sourceSpanStart: 0, sourceSpanEndExclusive: 4, fallbackFrame: 0 },
      ], omitted: 1 }, currentSourceFrame: 1, canJump: frame => frame !== 0, onJump,
    })));
    expect(el.textContent).toContain('不是导入丢失');
    expect(el.textContent).toContain('局部保留第 1 帧起始画稿');
    expect(el.textContent).toContain('另有 1 条');
    const buttons = el.querySelectorAll('button');
    expect(buttons[0]?.disabled).toBe(true);
    expect(buttons[1]?.textContent).toContain('原件第 2–4 帧');
    expect(buttons[1]?.getAttribute('aria-current')).toBe('true');
    await act(async () => buttons[1]!.click());
    expect(onJump).toHaveBeenCalledWith(1);
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});
