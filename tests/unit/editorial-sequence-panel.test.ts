// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialOccurrenceKeyRework } from '../../src/renderer/features/shots/EditorialOccurrenceKeyRework';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema, type DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { RehearsalDraftSchema, type RehearsalDraft } from '../../src/shared/desktop-automation-rehearsal-api';
import { ProjectSchema } from '../../src/domain';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { EditorialSequencePanel } from '../../src/renderer/features/shots/EditorialSequencePanel';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { saveEditorialSequence, switchEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { buildProject, IDS } from './domain/testProject';

vi.mock('../../src/domain/services/EditorialVoiceGuard', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/domain/services/EditorialVoiceGuard')>(),
  crosscutVoiceTrimImpact: () => ({ canAccept: true, message: '此剪法会裁切原声。' }),
}));

it('restores the saved transition duration after keeping the original cut, with no second prompt on unchanged blur', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const seq = crypto.randomUUID();
  const span = () => ({ id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 700 });
  const project = switchEditorialSequence(saveEditorialSequence(buildProject(), { id: seq, name: '叠化复位',
    occurrences: [span(), { ...span(), transitionIn: { kind: 'dissolve', durationMs: 20 } }] }), seq);
  const Harness = () => createElement(EditorialSequencePanel, {
    snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, disabled: false,
  });
  const button = () => [...document.querySelectorAll('button')].find(item => item.textContent === '保留原剪法');
  try {
    editor.open('transition-cancel.pandastage', project);
    const before = editor.getSnapshot();
    await act(async () => root.render(createElement(Harness)));
    const input = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('过渡时长'))!.querySelector('input')!;
    await act(async () => { input.value = '100'; input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(document.querySelector('[data-testid="confirm-dialog-confirm"]')?.getAttribute('data-ui-variant')).toBe('danger');
    expect(button()).toBeDefined();
    await act(async () => button()!.click());
    expect(input.value).toBe('20');
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(button()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    editor.clear(); host.remove(); vi.unstubAllGlobals();
  }
});

it('opens exactly the marked repeated occurrence, selects its native key without editing the source, and withdraws stale locations', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const project = switchEditorialSequence(saveEditorialSequence({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{
      target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
      keys: [0, 83, 125, 167].map((timeMs, index) => ({ timeMs, value: index * 2, interpolationToNext: 'linear' as const })),
    }] } } : layer) })) }, { id: sequenceId, name: '两次出场', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }), sequenceId);
  try {
    editor.open('review-jump.pandastage', project);
    const before = editor.getSnapshot()!;
    const picture = { jobId: crypto.randomUUID(), projectId: project.id, shotId: IDS.shot, sequenceId, occurrenceId: second,
      candidateId: crypto.randomUUID(), candidateVersion: 1, revision: before.revision, frame: 27, timeMs: 1125, sourceTimeMs: 125,
      subjectLayerId: IDS.layerBg, occluderLayerId: IDS.layerAsset, region: { x: 100, y: 100, width: 4, height: 4 },
      pngSha256: 'a'.repeat(64), coveredPixels: 16, exposedPixels: 0, unknownPixels: 0 };
    const reviewRequest = { picture, instanceId: editor.getProjectInstanceId()! };
    const Harness = () => createElement(EditorialSequencePanel, {
      snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, disabled: false, reviewRequest,
    });
    await act(async () => root.render(createElement(Harness)));
    const buttons = () => [...host.querySelectorAll('button')].filter(button => button.textContent === '选中此出场横移键');
    expect(buttons()).toHaveLength(1);
    expect(buttons()[0]!.closest('li')?.querySelector('label')?.textContent).toContain('第 2 次引用');
    expect(host.textContent).not.toContain('定位源镜对象及时间');
    await act(async () => buttons()[0]!.click());
    expect(buttons()[0]!.closest('details')?.textContent).toContain('仅授权此出场 · 83–167ms');
    const keyEvidence = host.querySelector('[aria-label="实际相邻源键"]');
    expect(keyEvidence?.textContent).toContain('前一源键：83ms（2） · 作品 F26 · 1083ms');
    expect(keyEvidence?.textContent).toContain('所选源键：125ms（4） · 作品 F27 · 1125ms');
    expect(keyEvidence?.textContent).toContain('后一源键：167ms（6） · 作品 F28 · 1166ms（实际取样源 166ms）');
    expect(host.textContent).toContain('授权影响窗口：作品 F26–28（含）');
    expect(editor.getSnapshot()).toBe(before);
    await act(async () => { editor.editProject(p => ({ ...p, name: '新版本' }), '改名'); });
    expect(buttons()).toHaveLength(0);
    expect(host.textContent).not.toContain('仅授权此出场 · 83–167ms');
    expect(host.querySelector('[aria-label="实际相邻源键"]')).toBeNull();
  } finally { await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});

it('E2 GUI selects a continuous range and independent expression, compares three versions, adopts safe item once', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const expressionId = crypto.randomUUID(), restoreId = crypto.randomUUID();
  const [neutral, reaction] = base.characters[0]!.expressions!;
  const source = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{
      target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
      keys: [0, 83, 125, 167, 250].map(timeMs => ({ timeMs, value: 4, interpolationToNext: 'linear' as const })),
    }] } } : layer), timelineEvents: [...shot.timelineEvents, { id: expressionId, layerId: IDS.layerChar,
      type: 'expression', startMs: 83, endMs: 83, expressionId: neutral!.id }, { id: restoreId, layerId: IDS.layerChar,
      type: 'expression', startMs: 250, endMs: 250, expressionId: neutral!.id }],
  })), activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '两次出场',
    occurrences: [first,second].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }] });
  try {
    editor.open('e2-rework.pandastage', source);
    const session = { projectId: source.id, sessionId: crypto.randomUUID(), instanceId: editor.getProjectInstanceId()! };
    const send = vi.fn(async (command: object) => {
      if ('name' in command && command.name === 'query') return { ok: true, data: { session } };
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId,
        requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
      }), () => true);
    });
    vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
    const Harness = () => createElement(EditorialOccurrenceKeyRework, {
      snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, sequenceId, occurrenceId: second,
    });
    await act(async () => root.render(createElement(Harness)));
    const field = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!;
    const change = async (label: string, value: string) => act(async () => {
      const node = field(label).querySelector('select,input') as HTMLInputElement | HTMLSelectElement;
      if (node instanceof HTMLInputElement) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
      else node.value = value;
      node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
    await act(async () => field('短段／独立表情').querySelector('input')!.click());
    await change('横移对象', IDS.layerAsset); await change('首个中间键', '83'); await change('最后中间键','125');
    await change('83ms 横移','10'); await change('125ms 横移','12');
    await change('独立表情事件',expressionId); await change('改用表情',reaction!.id); await change('额外保护','none');
    const before = editor.getSnapshot()!;
    await click('建立只读选段候选');
    expect(editor.getSnapshot()).toBe(before);
    // A real author edit on one key conflicts with the entire continuous span.
    await act(async () => { editor.editProject(project => {
      const next = structuredClone(project);
      next.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[1]!.value = 99;
      return next;
    }, '导演手调'); });
    const live = editor.getSnapshot()!;
    await click('原版'); await click('当前版'); await click('按最新版本试看候选');
    expect(host.querySelector('[aria-label="逐项三方差异"]')?.textContent).toContain('保留当前');
    expect(host.querySelector('[aria-label="逐项三方差异"]')?.textContent).toContain('可采纳');
    expect(editor.getSnapshot()).toBe(live);
    await click('采纳可用项，保留冲突项');
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    const after = editorialClock(editor.getSnapshot()!.project).spans;
    expect(after[0]!.shot).toEqual(live.project.shots[0]);
    expect(after[1]!.shot.layers.find(layer => layer.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[1]!.value).toBe(99);
    expect(after[1]!.shot.timelineEvents.find(event => event.id === expressionId)).toMatchObject({ expressionId: reaction!.id });
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(live.project);
  } finally { await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});

it('switches the exact frozen original and candidate neighboring output frame through the native GUI preview without editing the source', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const project = switchEditorialSequence(saveEditorialSequence(ProjectSchema.parse({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{
      target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
      keys: [0, 500, 708, 917].map(timeMs => ({ timeMs, value: 440, interpolationToNext: 'linear' })),
    }] } } : layer),
  })) }), { id: sequenceId, name: '两次出场', occurrences: [first, second].map(id =>
    ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }), sequenceId);
  try {
    editor.open('same-frame-neighbors.pandastage', project);
    const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editor.getProjectInstanceId()! };
    const seen: { time?: number; value?: number; firstValue?: number; paused?: boolean }[] = [];
    const send = vi.fn(async (command: object) => {
      if ('name' in command && command.name === 'query') return { ok: true, data: { session } };
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId,
        requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
      }), (draft, _shotId, range, geometry) => {
        expect(range).toBe('project');
        const spans = editorialClock(draft).spans;
        const keyValue = (span: typeof spans[number]) => span.shot.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys[2]?.value;
        seen.push({ time: geometry?.startTimeMs, paused: geometry?.startPaused, value: keyValue(spans[1]!), firstValue: keyValue(spans[0]!) });
        return true;
      });
    });
    vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
    const Harness = () => createElement(EditorialOccurrenceKeyRework, {
      snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, sequenceId, occurrenceId: second,
    });
    await act(async () => root.render(createElement(Harness)));
    const field = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!;
    const change = async (label: string, value: string) => act(async () => {
      const node = field(label).querySelector('select,input') as HTMLInputElement | HTMLSelectElement;
      if (node instanceof HTMLInputElement) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
      else node.value = value;
      node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
    const click = (label: string) => act(async () => button(label).click());
    const before = editor.getSnapshot()!;
    await change('横移关键帧', IDS.layerAsset + ':708');
    expect(host.textContent).toContain('前一源键：500ms');
    expect(host.textContent).toContain('所选源键：708ms');
    expect(host.textContent).toContain('后一源键：917ms');
    await change('横移新值', '460'); await change('额外保护', 'none');
    await click('建立只读返工候选'); await click('原版');
    expect(seen).toEqual([{ time: 1708, paused: true, value: 440, firstValue: 440 }]);
    await change('比较画格', '40'); // F41 contains the selected key; F40 is its previous output sample.
    await click('原版'); await click('按最新版本试看候选');
    expect(seen.slice(1)).toEqual([{ time: 1666, paused: true, value: 440, firstValue: 440 },
      { time: 1666, paused: true, value: 460, firstValue: 440 }]);
    expect(button('采纳此出场').disabled).toBe(true); // peripheral frame alone is not key review
    await change('比较画格', '41'); await click('按最新版本试看候选');
    expect(seen.at(-1)).toEqual({ time: 1708, paused: true, value: 460, firstValue: 440 });
    expect(button('采纳此出场').disabled).toBe(false);
    expect(editor.getSnapshot()).toBe(before);
    await click('采纳此出场');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(before.project);
  } finally { await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});

it('GUI continues a returned archive by +2 frames, preserves independent expressions, accepts with single undo, and reports same-property conflicts (#2247)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const exprEventId = crypto.randomUUID();
  const angryExpr = base.characters[0]!.expressions![1]!;
  const project = switchEditorialSequence(saveEditorialSequence(ProjectSchema.parse({
    ...base,
    shots: base.shots.map(shot => ({
      ...shot,
      durationMs: 2500,
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? {
        ...layer,
        name: '麻袋',
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: layer.id },
            property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 240, interpolationToNext: 'linear' as const },
              { timeMs: 375, value: 280, interpolationToNext: 'linear' as const },
              { timeMs: 708, value: 341, interpolationToNext: 'linear' as const },
              { timeMs: 958, value: 372, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      } : layer),
      timelineEvents: [{ id: exprEventId, type: 'expression' as const, layerId: IDS.layerChar, startMs: 542, endMs: 542, expressionId: angryExpr.id }],
    })),
  }), { id: sequenceId, name: '两次出场', occurrences: [first, second].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })) }), sequenceId);

  try {
    editor.open('gui-return-retime.pandastage', project);
    const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editor.getProjectInstanceId()! };
    const storedDrafts = new Map<string, RehearsalDraft>();
    const send = vi.fn(async (command: { name: string; session?: typeof session; action?: Record<string, unknown> }): Promise<DesktopAutomationResult> => {
      if (command.name === 'query') return { ok: true, data: { session } };
      const action = command.action;
      if (action?.kind === 'list-drafts') {
        const summaries = [...storedDrafts.values()].map(draft => ({ id: draft.id, occurrenceKeyArchive: draft.occurrenceKeyArchive }));
        return { ok: true, data: { status: 'retained-drafts', summaries, total: summaries.length } };
      }
      const rehearsalDraft = action?.kind === 'resume' && typeof action.draftId === 'string' ? storedDrafts.get(action.draftId) : undefined;
      const reply = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        sessionId: session.sessionId, requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        rehearsalDraft, command,
      }), () => true);
      if (reply.ok && action?.kind === 'retain' && reply.data.status === 'draft-ready') {
        const parsed = RehearsalDraftSchema.parse(reply.data.retainedDraft);
        storedDrafts.set(parsed.id, parsed);
        return { ok: true, data: { status: 'retained', draftId: parsed.id, revision: reply.data.revision, reused: false } };
      }
      if (reply.ok && action?.kind === 'occurrence-key-accept' && reply.data.status === 'occurrence-key-accepted' && reply.data.retainedDraft) {
        const parsed = RehearsalDraftSchema.parse(reply.data.retainedDraft);
        storedDrafts.set(parsed.id, parsed);
        return { ok: true, data: { ...reply.data, archiveStatus: 'retained', draftId: parsed.id } };
      }
      return reply;
    });
    vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });

    // Seed a returned archive through the real command path.
    const startRes = await send({ name: 'rehearsal', session, action: {
      kind: 'occurrence-key-start', expectedRevision: editor.getSnapshot()!.revision,
      input: { projectId: project.id, sequenceId, occurrenceId: second, shotId: IDS.shot, layerId: IDS.layerAsset,
        property: 'transform.offsetX', keyTimeMs: 708, startMs: 375, endMs: 959, value: 460,
        protectedRanges: [{ startMs: 0, endMs: 330 }] },
    } });
    if (!startRes.ok) throw Error(startRes.message);
    const setId = startRes.data.setId as string;
    const revRes = await send({ name: 'rehearsal', session, action: {
      kind: 'occurrence-key-review', setId, expectedRevision: editor.getSnapshot()!.revision, preview: 'candidate',
    } });
    if (!revRes.ok) throw Error(revRes.message);
    const retRes = await send({ name: 'rehearsal', session, action: {
      kind: 'retain', setId, candidateId: setId, expectedRevision: editor.getSnapshot()!.revision,
      returnReview: { candidateTakeId: revRes.data.candidateTakeId as string, reason: '保留落点，只试晚两帧' },
    } });
    if (!retRes.ok) throw Error(retRes.message);
    await send({ name: 'rehearsal', session, action: { kind: 'release', setId } });

    // Move independent expression 542 -> 458ms.
    editor.editProject(current => ProjectSchema.parse({
      ...current,
      shots: current.shots.map(shot => shot.id !== IDS.shot ? shot : {
        ...shot,
        timelineEvents: shot.timelineEvents.map(event => event.id === exprEventId ? { ...event, startMs: 458, endMs: 458 } : event),
      }),
    }), '怒吼提前两帧');
    const liveBefore = editor.getSnapshot()!;

    const Harness = () => createElement(EditorialOccurrenceKeyRework, {
      snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, sequenceId, occurrenceId: second,
    });
    await act(async () => root.render(createElement(Harness)));
    const button = (label: string) => [...host.querySelectorAll('button')].find(btn => btn.textContent === label);
    const click = (label: string) => act(async () => button(label)!.click());

    await click('查看留档');
    const returnedButton = [...host.querySelectorAll('button')].find(btn => btn.textContent?.startsWith('已退回 · 麻袋'));
    expect(returnedButton).toBeDefined();
    await act(async () => returnedButton!.click());
    expect(host.textContent).toContain('保留落点，只试晚两帧');
    expect(button('按当前版本晚 2 帧')).toBeDefined();

    await click('按当前版本晚 2 帧');
    expect(host.textContent).toContain('708ms → 792ms');
    expect(editor.getSnapshot()).toBe(liveBefore);

    await click('按最新版本试看候选');
    await click('采纳此出场');
    const adopted = editor.getSnapshot()!.project;
    expect(editorialClock(adopted).spans[0]!.shot.layers.find(l => l.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => k.timeMs))
      .toEqual([0, 375, 708, 958]);
    expect(editorialClock(adopted).spans[1]!.shot.layers.find(l => l.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => [k.timeMs, k.value]))
      .toEqual([[0, 240], [375, 280], [792, 341], [958, 372]]);
    expect(editorialClock(adopted).spans[1]!.shot.timelineEvents.find(e => e.id === exprEventId)).toMatchObject({ startMs: 458 });

    // Single undo restores pre-accept project; re-opening returned archive after same-property edit shows conflict.
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(liveBefore.project);
    await click('取消／释放');
    await act(async () => {
      editor.editProject(current => {
        const next = structuredClone(current);
        next.shots[0]!.layers.find(l => l.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[2]!.value = 400;
        return next;
      }, '导演手调同属性');
    });
    const afterConflictEdit = editor.getSnapshot()!;
    await click('查看留档');
    const returnedAgain = [...host.querySelectorAll('button')].find(btn => btn.textContent?.startsWith('已退回 · 麻袋'));
    await act(async () => returnedAgain!.click());
    await click('按当前版本晚 2 帧');
    expect(host.textContent).toContain('保留当前手调');
    expect(editor.getSnapshot()).toBe(afterConflictEdit);
  } finally { await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});
