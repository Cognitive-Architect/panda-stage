// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { EffectCueControls } from '../../src/renderer/features/tools/EffectCueControls';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

it('drafts a per-sound decision without editing, then previews and commits the same native move', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const assetId = randomUUID(), markerId = randomUUID(), cueId = randomUUID();
  const follow = randomUUID(), fixed = randomUUID(), detached = randomUUID();
  const base = buildProject(), original = base.shots[0]!;
  const parsed = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: assetId, name: '音效', kind: 'audio',
    durationMs: 300, relativePath: 'fixture.wav', mimeType: 'audio/wav' }], shots: [{ ...original,
    timelineMarkers: [{ id: markerId, name: '接戏', timeMs: 500 }],
    effectCues: [{ id: cueId, name: '五湖缩脖子', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
      layerIds: [], eventIds: [], audioClipIds: [follow, fixed, detached] }],
    audioClips: [follow, fixed, detached].map((id, i) => ({ id, assetId, name: '声音' + (i + 1), role: 'sfx',
      startMs: 474, endMs: 574, offsetMs: 27, volume: 1 })),
  }] });
  try {
    editorProjectStore.open('retime-audio-draft.pandastage', parsed);
    const snapshot = editorProjectStore.getSnapshot()!;
    const preview = vi.fn();
    timelineUiStore.seek(750, parsed.shots[0]!.durationMs);
    await act(async () => root.render(createElement(EffectCueControls, { shot: parsed.shots[0]!, onPreview: preview })));
    const options = [...container.querySelectorAll('label')].filter(node => node.textContent?.startsWith('本次移动时怎样处理'))
      .map(node => node.querySelector('select')!);
    const change = async (index: number, value: string) => act(async () => {
      options[index]!.value = value;
      options[index]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await change(1, 'lock');
    await change(2, 'detach');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    const click = async (title: string) => act(async () =>
      [...container.querySelectorAll('button')].find(node => node.textContent?.trim() === title)!.click());
    await click('查看移到播放头的影响');
    expect(container.textContent).toContain('保留固定关系');
    expect(container.textContent).toContain('只断开此声音');
    await click('试播');
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ shots: [expect.objectContaining({
      audioClips: [{ id: follow, startMs: 724 }, { id: fixed, startMs: 474 }, { id: detached, startMs: 474 }]
        .map(row => expect.objectContaining(row)),
    })] }), 750);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await click('采用此移动');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(preview.mock.calls[0]![0].shots);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
