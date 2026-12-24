// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { useImpactTrim } from '../../src/renderer/features/timeline/useImpactTrim';
import { AudioClipService, ImpactTrimConflict } from '../../src/domain/services/AudioClipService';
import { setEffectCueAudioTiming } from '../../src/domain/services/EffectCueService';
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
  const parsed = ProjectSchema.parse({ ...base, editorialSequences:[{id:randomUUID(),name:'重复片段',occurrences:[1,.5].map(rate=>({id:randomUUID(),shotId:original.id,sourceInMs:0,sourceOutMs:1000,rate}))}], assets: [...base.assets, { id: assetId, name: '音效', kind: 'audio',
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
    expect(container.textContent).toContain('重复片段');
    expect(container.textContent).toContain('源镜解绑');
    await click('取消源镜改时预览');
    expect(container.querySelector('[aria-label="接点移动预览"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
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

it('keeps a surviving sound draft usable after one sound is detached and another is removed from the cue', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const assetId = randomUUID(), markerId = randomUUID(), cueId = randomUUID();
  const [removed, survivor, externallyRemoved] = [randomUUID(), randomUUID(), randomUUID()] as const;
  const base = buildProject(), original = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: assetId, name: '音效', kind: 'audio',
    durationMs: 300, relativePath: 'fixture.wav', mimeType: 'audio/wav' }], shots: [{ ...original,
    timelineMarkers: [{ id: markerId, name: '接戏', timeMs: 500 }],
    effectCues: [{ id: cueId, name: '特效', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
      layerIds: [], eventIds: [], audioClipIds: [removed, survivor, externallyRemoved], lockedAudioClipIds: [survivor] }],
    audioClips: [removed, survivor, externallyRemoved].map((id, index) => ({ id, assetId, name: `声音 ${index}`, role: 'sfx',
      startMs: 474, endMs: 574, offsetMs: 27, volume: 1 })),
  }] });
  try {
    editorProjectStore.open('retime-after-detach.pandastage', project);
    const preview = vi.fn();
    const render = () => root.render(createElement(EffectCueControls, {
      shot: editorProjectStore.getSnapshot()!.project.shots[0]!, onPreview: preview,
    }));
    await act(async () => {
      timelineUiStore.seek(750, original.durationMs);
      render();
    });
    const options = [...container.querySelectorAll('label')].filter(node => node.textContent?.startsWith('本次移动时怎样处理'))
      .map(node => node.querySelector('select')!);
    await act(async () => {
      for (const [index, mode] of ['lock', 'follow', 'lock'].entries()) {
        options[index]!.value = mode;
        options[index]!.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    const press = (title: string) =>
      [...container.querySelectorAll('button')].find(node => node.textContent?.trim() === title)!.click();
    await act(async () => {
      press('仅断开此声音');
      render();
    });
    const evidence = () => container.querySelector('[aria-label="本次声音决定"]')?.textContent ?? '';
    await act(async () => press('查看移到播放头的影响'));
    expect(evidence()).toContain('声音 1');
    expect(evidence()).toContain('声音 2');
    expect(evidence()).not.toContain('声音 0');
    await act(async () => {
      // Another native entry may unbind a different clip before preview.
      editorProjectStore.editProject(p => setEffectCueAudioTiming(p, original.id, cueId, externallyRemoved, 'detach'));
      editorProjectStore.editProject(p => new AudioClipService().move(p, { shotId: original.id, clipId: removed, startMs: 601 }));
      render();
    });
    const preflight = editorProjectStore.getSnapshot();
    await act(async () => press('查看移到播放头的影响'));
    expect(evidence()).toContain('声音 1');
    expect(evidence()).not.toContain('声音 0');
    expect(evidence()).not.toContain('声音 2');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => press('试播'));
    expect(editorProjectStore.getSnapshot()).toBe(preflight);
    await act(async () => press('采用此移动'));
    const after = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(after.effectCues?.[0]).toMatchObject({ audioClipIds: [survivor], lastDriverMs: 750 });
    expect(after.audioClips.map(clip => [clip.id, clip.startMs])).toEqual([
      [removed, 601], [survivor, 724], [externallyRemoved, 474],
    ]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
    expect(after).toEqual(preview.mock.calls[0]![0].shots[0]);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('retains a draft across gain edits but invalidates it when the clip timing changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const base = buildProject(), markerId = randomUUID(), clipId = randomUUID(), assetId = randomUUID();
  const project = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { id: assetId, name: '砰', kind: 'audio', durationMs: 500, relativePath: 'hit.wav', mimeType: 'audio/wav' }],
    shots: [{ ...base.shots[0]!, timelineMarkers: [{ id: markerId, name: '着地', timeMs: 500 }],
      effectCues: [{ id: randomUUID(), name: '撞击', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
        layerIds: [], eventIds: [], audioClipIds: [clipId] }],
      audioClips: [{ id: clipId, assetId, name: '砰', role: 'sfx', startMs: 380, endMs: 780, offsetMs: 0, volume: 1 }],
    }] });
  const field = () => container.querySelector<HTMLInputElement>('details input[type=number]')!;
  const shot = project.shots[0]!;
  const render = async () => act(async () => root.render(createElement(EffectCueControls, { shot, onPreview: vi.fn() })));
  try {
    editorProjectStore.open('impact-draft.pandastage', structuredClone(project));
    await render();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), '120');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(field().value).toBe('120');
    shot.audioClips[0]!.volume = 0.5;
    await render();
    expect(field().value).toBe('120');
    shot.audioClips[0]!.offsetMs = 20;
    await render();
    expect(field().value).toBe('20');
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])('rechecks only the trim target when confirming a new impact, timing edit: %s', async timingEdit => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const base = buildProject(), assetId = randomUUID(), clipId = randomUUID();
  const project = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { id: assetId, name: '音效', kind: 'audio', durationMs: 500, relativePath: 'hit.wav', mimeType: 'audio/wav' }],
    shots: [{ ...base.shots[0]!, audioClips: [{ id: clipId, assetId, name: '砰', role: 'sfx',
      startMs: 380, endMs: 780, offsetMs: 0, volume: 1, syncPointSourceMs: 120 }] }] });
  const shot = project.shots[0]!;
  const target = { shotId: shot.id, clipId };
  const error = vi.fn();
  function Host() {
    const { resolveTrim, confirmDialog } = useImpactTrim(shot.id, shot.audioClips[0]!, error);
    return createElement('div', null, createElement('button', {
      onClick: () => void resolveTrim(new ImpactTrimConflict(150, 250, '重选')),
    }, '裁切'), confirmDialog);
  }
  try {
    editorProjectStore.open('trim-draft.pandastage', project);
    await act(async () => root.render(createElement(Host)));
    await act(async () => container.querySelector('button')!.click());
    const replacement = document.querySelector<HTMLInputElement>('input[type=number]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(replacement, '180');
      replacement.dispatchEvent(new Event('input', { bubbles: true }));
      const audio = new AudioClipService();
      editorProjectStore.editProject(p => timingEdit
        ? audio.trimEnd(p, { ...target, endMs: 760 })
        : audio.setVolume(p, { ...target, volume: 0.5 }), '调整音效');
    });
    await act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === '重选并裁切')!.click());
    const clip = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!;
    if (timingEdit) {
      expect(error).toHaveBeenCalledOnce();
      expect(clip).toMatchObject({ endMs: 760, offsetMs: 0, syncPointSourceMs: 120 });
    } else {
      expect(error).not.toHaveBeenCalled();
      expect(clip).toMatchObject({ volume: 0.5, offsetMs: 150, syncPointSourceMs: 180 });
    }
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
