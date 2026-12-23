// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { GenesisScriptUpdatePanel } from '../../src/renderer/features/shots/GenesisScriptUpdatePanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

it('previews, cancels and explicitly converts a legacy shot without changing the ongoing script draft or picture', async () => {
  const base = buildProject(), shot = base.shots[0]!;
  const sourceId = crypto.randomUUID(), at = { chapter: '第六场', start: 1, end: 1 };
  const project = ProjectSchema.parse({ ...base, genesisScriptSources: [{
    id: sourceId, name: '旧剧本', shots: [{ shotId: shot.id, scriptName: shot.name, name: shot.name,
      durationMs: shot.durationMs, stagingIntent: '旧走位', layerIds: shot.layers.map(row => row.id),
      dialogues: [], performances: [], snapshot: stableReceiptJson(shot) }],
    adaptation: { workId: crypto.randomUUID(), version: '原稿', title: '第六场', readThrough: at,
      excerpts: [{ key: 'miss', at, text: '踢空。' }], links: [{ block: 1, sourceKeys: ['miss'],
        action: 'keep', reason: '原文结果', actionOutcome: { label: '踢击', original: 'miss', candidate: 'miss' } }] },
    adaptationBindings: [{ index: 0, shotId: shot.id }],
  }] });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('C:/test/rule-upgrade.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const actions = { plan: vi.fn(), commit: vi.fn(), preview: vi.fn() };
  function Workspace() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
    return createElement(GenesisScriptUpdatePanel, { snapshot, actions, disabled: false, initialScript: '不丢失的返工草稿',
      back: () => undefined, done: () => undefined });
  }
  const button = (text: string) => [...host.querySelectorAll('button')].find(row => row.textContent === text)!;
  const select = (label: string, value: string) => act(() => {
    const node = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const draft = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="更新后的剧本"]')!.value;
  try {
    await act(async () => root.render(createElement(Workspace)));
    select('选择已有剧本来源', sourceId);
    select('转换规则的目标镜头', shot.id);
    expect(button('比较规则').disabled).toBe(true);
    select('拟采用剧本规则', 'faithful');
    act(() => button('比较规则').click());
    expect(host.textContent).toContain('旧规则未记录 → 忠实复拍');
    expect(host.textContent).toContain('原结果 未中，候选 未中');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    act(() => button('取消转换').click());
    expect(button('确认转换此镜头')).toBeUndefined();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(draft()).toBe('不丢失的返工草稿');

    act(() => button('比较规则').click());
    expect(button('确认转换此镜头').disabled).toBe(false);
    act(() => button('确认转换此镜头').click());
    const next = editorProjectStore.getSnapshot()!;
    expect(next.project.genesisScriptSources![0]!.shots[0]!.adaptationMode).toBe('faithful');
    expect(next.project.shots).toEqual(before.project.shots);
    expect(draft()).toBe('不丢失的返工草稿');
    expect(actions.commit).not.toHaveBeenCalled();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    act(() => { expect(editorProjectStore.undo()).toBe(true); });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally {
    act(() => root.unmount()); editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals();
  }
});
