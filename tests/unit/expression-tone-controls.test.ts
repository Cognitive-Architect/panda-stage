// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, ProjectSchema } from '../../src/domain';
import { ExpressionToneControl } from '../../src/renderer/features/properties/ExpressionToneControl';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('previews only selected expression art with opt-in linked poses, invalidates changed choices and confirms the current token', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject();
  const facePlacement = { offsetX: 0, offsetY: 0, scale: 1, flipX: false, rotationDeg: 0 };
  const project = new CharacterService().createComposite(ProjectSchema.parse({
    ...base, assets: base.assets.map(a => ({ ...a, sha256: 'a'.repeat(64) })),
    characters: [{ ...base.characters[0], mode: 'composite', bodyAssetId: IDS.assetBg,
      bodyPlacement: { offsetX: 0, offsetY: 0, scale: 1 }, facePlacement }],
  }), { name: '坐姿', bodyAssetId: IDS.assetBg, facePlacement, expressions: [{ name: '笑', assetId: IDS.assetChar2 }] });
  editorProjectStore.open('/fixture', project);
  const live = editorProjectStore.getSnapshot()!.project;
  const layer = live.shots[0]!.layers.find(l => l.id === IDS.layerChar)!;
  const preview = vi.fn<GenesisScriptActions['preview']>(() => true);
  const commitVisual = vi.fn<NonNullable<GenesisScriptActions['commitVisual']>>(async () => ({ ok: false, message: 'fixture' }));
  let serial = 0;
  const planVisual = vi.fn<NonNullable<GenesisScriptActions['planVisual']>>(async request => ({
    ok: true, token: 'plan-' + ++serial, note: '更新 1 个角色的 1 个表情', shotId: IDS.shot, layerId: layer.id, project: request.project,
  }));
  const actions: GenesisScriptActions = { plan: vi.fn(), commit: vi.fn(), preview, planVisual, commitVisual };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name);
  const click = (name: string) => act(async () => button(name)!.click());
  try {
    const renderAt = (timeMs: number) => act(async () => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(ExpressionToneControl, { project: live, layer, shotId: IDS.shot, timeMs, activeId: IDS.expressionNormal }))));
    await renderAt(400);
    await click('表情底色');
    await click('试色');
    expect(planVisual.mock.calls[0]![0].edit).toMatchObject({ kind: 'expression-tone', alsoCharacterIds: [] });
    expect(button('保存并应用')).toBeDefined();
    await act(async () => {
      const select = host.querySelector('select')!;
      select.value = IDS.expressionAngry;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button('保存并应用')).toBeUndefined();
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await click('试色');
    expect(commitVisual).not.toHaveBeenCalled();
    expect(planVisual.mock.calls[1]![0].edit).toMatchObject({
      expressionIds: [IDS.expressionAngry], alsoCharacterIds: [live.characters[1]!.id],
    });
    const trial = preview.mock.calls.at(-1)![0];
    expect(trial.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ expressionId: IDS.expressionAngry }));
    expect(live.shots[0]!.timelineEvents).toHaveLength(0);
    expect(preview).toHaveBeenLastCalledWith(trial, IDS.shot, 'shot', expect.objectContaining({ startTimeMs: 400, startPaused: true }));
    expect(host.textContent).toContain('更新 1 个角色的 1 个表情');
    await renderAt(500);
    await renderAt(400);
    expect(button('保存并应用')).toBeUndefined();
    await click('试色');
    await click('保存并应用');
    expect(commitVisual).toHaveBeenCalledWith(expect.objectContaining({ token: 'plan-3', project: live }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
