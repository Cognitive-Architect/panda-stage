// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime, LayerService, ProjectSchema, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { RehearsalWorkbench } from '../../src/renderer/shell/RehearsalWorkbench';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

it.each([false, true])('stages a separate real two-actor candidate in the workbench, with explicit controlled reuse (%s)', async reuse => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fixture = buildBoneFixture();
  const sourceActor = fixture.project.characters.find(row => row.id === fixture.characterId)!;
  if (sourceActor.mode !== 'adaptive-parts') throw new Error('Expected native adaptive actor fixture.');
  const actionId = randomUUID(), sequenceId = randomUUID();
  const authored = ProjectSchema.parse({ ...fixture.project, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '试排作品', occurrences: [{ id: randomUUID(), shotId: fixture.shotId, sourceInMs: 0, sourceOutMs: 1000 }],
  }], characters: fixture.project.characters.map(row => row.id === sourceActor.id ? { ...row, actions: [{
    id: actionId, name: '已保存的摆臂', kind: 'layered', tracks: [{ partId: sourceActor.parts[0]!.partId, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 18, interpolationToNext: 'linear' }] }],
  }] } : row) });
  const existing = reuse ? new LayerService().createControllerAndBindLayers(authored, fixture.shotId, [IDS.layerChar], 0) : undefined;
  const project = existing?.project ?? authored;
  editor.open('workbench-stance.pandastage', project);
  const initial = editor.getSnapshot()!;
  const instanceId = editor.getProjectInstanceId()!;
  const sessionId = randomUUID();
  const previews: Project[] = [];
  const previewBases: Array<Project | undefined> = [];
  let holdPreview: Promise<void> | undefined;
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal('pandaStage', { desktopAutomation: {
    rehearsal: async (command: { name: string; action?: Record<string, unknown> }) => {
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
      if (command.action) requests.push(command.action);
      if (command.action?.kind === 'preview' && holdPreview) await holdPreview;
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
      }), (preview, _shot, _range, geometry) => {
        previews.push(preview); previewBases.push(geometry?.readOnlySource); return true;
      });
    },
  } });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const receiptChecks = createDirectorReceiptChecks(instanceId);
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const { project } = snapshot;
    return createElement(RehearsalWorkbench, { projectId: project.id, characters: project.characters, shots: project.shots,
      assets: project.assets, shot: project.shots[0]!, revision: snapshot.revision, visible: true, onClose: () => undefined, receiptChecks });
  };
  const button = (name: string) => [...node.querySelectorAll('button')].find(row => row.textContent?.trim() === name)!;
  const click = (name: string) => act(async () => button(name).click());
  const field = (label: string) => [...node.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!;
  const select = (label: string, value: string) => act(async () => {
    // Selectors with the same actor number also have longer motion/action labels.
    const input = [...node.querySelectorAll('label')].find(row => [...row.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join('') === label)!.querySelector('select')!;
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const number = (label: string, value: string) => act(async () => {
    const input = field(label).querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const xAt = (current: Project, layerId: string) => {
    const layer = evaluateShotAtTime(current.shots[0]!, 500, current).layers.find(row => row.id === layerId)!;
    const matrix = layer.parentSpace;
    return matrix ? matrix.a * layer.x + matrix.c * layer.y + matrix.tx : layer.x;
  };
  try {
    await act(async () => root.render(createElement(Harness)));
    const disclosure = [...node.querySelectorAll('summary')].find(row => row.textContent === '双人站位试排')!.parentElement as HTMLDetailsElement;
    await act(async () => { disclosure.open = true; disclosure.dispatchEvent(new Event('toggle', { bubbles: true })); });
    await select('演员 1', fixture.layerId);
    await select('演员 2', IDS.layerChar);
    await select('演员 1 动作', actionId);
    await number('起始帧', '0');
    await number('结束帧', '12');
    await number('演员 1 横移（像素）', '40');
    await number('演员 2 横移（像素）', '-30');
    expect(disclosure.textContent).toContain(reuse ? '沿用已绑定控制层' : '在候选中创建并绑定控制层');

    await click('生成双人候选');
    expect(button('采纳').disabled).toBe(true);
    await click('预览');
    const staged = previews[0]!;
    expect(previewBases).toHaveLength(1);
    expect(previewBases[0]).toBe(initial.project);
    const [firstActor, secondActor] = [fixture.layerId, IDS.layerChar].map(id => staged.shots[0]!.layers.find(row => row.id === id)!);
    expect(firstActor!.parentLayerId).toBeTruthy();
    expect(firstActor!.parentLayerId).not.toBe(secondActor!.parentLayerId);
    if (reuse) expect(secondActor!.parentLayerId).toBe(existing!.layer.id);
    expect(staged.shots[0]!.layers.filter(row => row.source.kind === 'control')).toHaveLength(2);
    expect(staged.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ type: 'character-action',
      layerId: firstActor!.id, actionId, startMs: 0, endMs: 500 }));
    expect(xAt(staged, fixture.layerId) - xAt(project, fixture.layerId)).toBeCloseTo(40);
    expect(xAt(staged, IDS.layerChar) - xAt(project, IDS.layerChar)).toBeCloseTo(-30);
    expect(editor.getSnapshot()).toBe(initial);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await click('取消双人试排');
    expect(requests.at(-1)?.kind).toBe('release');
    expect(editor.getSnapshot()).toBe(initial);

    await click('生成双人候选');
    if (reuse) {
      // Hold the authorized exact candidate preview between the workbench
      // and synchronous native renderer dispatch; it must not reach the player.
      let releasePreview!: () => void;
      holdPreview = new Promise<void>(resolve => { releasePreview = resolve; });
      await click('预览');
      expect(requests.at(-1)).toMatchObject({ kind: 'preview', currentCandidate: { revision: initial.revision, version: 1 } });
      await act(async () => { editor.editProject(model => ({ ...model, name: '后来手改' }), '手动编辑'); });
      await act(async () => releasePreview());
      expect(previews).toHaveLength(1);
      expect(node.querySelector('[role="alert"]')?.textContent).toContain('候选或工程版本已变化');
      expect(button('采纳').disabled).toBe(true);
      expect(node.textContent).toContain('工程或剪法已变化');
      expect(editor.getSnapshot()!.project.shots[0]!.layers.filter(row => row.source.kind === 'control')).toHaveLength(1);
      expect(editor.history.getSnapshot().undoCount).toBe(1);
    } else {
      await click('预览');
      await click('采纳');
      expect(editor.getSnapshot()!.revision).toBe(initial.revision + 1);
      expect(editor.history.getSnapshot().undoCount).toBe(1);
      expect(editor.getSnapshot()!.project.shots[0]!.layers.filter(row => row.source.kind === 'control')).toHaveLength(2);
      await act(async () => { expect(editor.undo()).toBe(true); });
      expect(editor.getSnapshot()!.project).toEqual(initial.project);
    }
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    node.remove();
    vi.unstubAllGlobals();
  }
});
