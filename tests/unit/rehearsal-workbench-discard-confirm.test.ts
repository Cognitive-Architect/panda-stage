import { EditorialSequencePanel, type OccurrenceReviewRequest } from '../../src/renderer/features/shots/EditorialSequencePanel';
import { ProjectSchema } from '../../src/domain/models/project';
import type { ObserveRehearsalAction } from '../../src/shared/desktop-automation-rehearsal-api';
// @vitest-environment happy-dom
import { act, createElement, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { DesktopDirectorCommandSchema } from '../../src/shared/desktop-automation-director-api';
import type { DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { RehearsalWorkbench, type ActorStanceDraft, type SequenceRun } from '../../src/renderer/shell/RehearsalWorkbench';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { comicDialogueDigest } from '../../src/shared/rehearsal-comic-history';
import { ComicChoiceHistorySchema } from '../../src/shared/desktop-automation-rehearsal-api';

type DirectorCommand = z.infer<typeof DesktopDirectorCommandSchema>;

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
});

it('only the visible retained rehearsal group follows the latest timeline drag and revokes the old group player', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!;
  editorProjectStore.open('workbench-target-groups.pandastage', project);
  shotStore.select(shot.id);
  const basis = editorProjectStore.getSnapshot()!;
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
  const drafts: ActorStanceDraft[] = ['A', 'B'].map(label => ({ shotId: shot.id, basis, instanceId: session.instanceId,
    setId: crypto.randomUUID(), candidate: { id: crypto.randomUUID(), version: 1, label, changed: 1 }, previewed: false }));
  const submissions: ObserveRehearsalAction[] = [];
  const controls = vi.fn(async (control: { operation: string; jobId: string }) => {
    const action = submissions.find(row => row.jobId === control.jobId)!;
    if (control.operation !== 'status') return { ok: true, data: {} };
    return { ok: true, data: { jobId: action.jobId, revision: basis.revision, status: 'running', playbackAvailable: false,
      priorityFrames: action.continuous?.priorityFrames, priorityFramesReady: true, prefixPlaybackFrames: [0, 1, 2],
      candidates: action.candidateIds.map(id => ({ id, label: id, version: 1, totalFrames: 3, completedFrames: 3, missing: [] })) } };
  });
  const rehearsal = vi.fn(async (command: { name: string; action?: ObserveRehearsalAction }) => {
    if (command.name === 'query') return { ok: true, data: { session } };
    if (command.action?.kind === 'observe') {
      submissions.push(command.action);
      return { ok: true, data: { admitted: true, queued: false } };
    }
    return { ok: true, data: { summaries: [], total: 0 } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal, rehearsalObservationControl: controls } });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  const visibleButton = (label: string) => [...container!.querySelectorAll('button')]
    .find(row => !row.closest('[hidden]') && row.textContent === label)!;
  const click = (label: string) => act(async () => visibleButton(label).click());
  try {
    await act(async () => {
      timelineUiStore.seek(0, shot.durationMs);
      root!.render(createElement(RehearsalWorkbench, { projectId: project.id, shot, characters: project.characters, assets: project.assets,
        shots: project.shots, revision: basis.revision, visible: true, onClose: vi.fn(), receiptChecks: createDirectorReceiptChecks(session.instanceId), stanceDrafts: drafts }));
    });
    await click('先看当前拍附近');
    expect(submissions.map(row => row.setId)).toEqual([drafts[0]!.setId]);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    await click('播放目标附近');
    const oldJobId = submissions[0]!.jobId;
    expect(controls).toHaveBeenCalledWith(expect.objectContaining({ operation: 'open-target-preview', jobId: oldJobId }));
    const tab = [...container.querySelectorAll('button')].filter(row => row.textContent === '观察双人候选')[1]!;
    await act(async () => tab.click());
    expect(controls).toHaveBeenCalledWith(expect.objectContaining({ operation: 'invalidate-target-preview', jobId: oldJobId }));
    await click('先看当前拍附近');
    await act(async () => { timelineUiStore.seek(125, shot.durationMs); await new Promise(resolve => setTimeout(resolve, 50)); });
    // Flush one actual native RAF after the timeline change and its React commit.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(submissions.map(row => row.setId)).toEqual([drafts[0]!.setId, drafts[1]!.setId, drafts[1]!.setId]);
    expect(submissions.at(-1)?.continuous?.priorityFrames).toEqual([3]);
    expect(controls.mock.calls.some(([control]) => control.operation === 'cancel' && control.jobId === oldJobId)).toBe(false);
    expect(editorProjectStore.getSnapshot()).toBe(basis);
  } finally {
    await act(async () => root!.unmount()); root = undefined;
    editorProjectStore.clear();
    timelineUiStore.seek(0, shot.durationMs);
  }
});

it('uses shared confirmation and removes only the originally reviewed retention and revision', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  const draft = { id: crypto.randomUUID(), label: '原始步态', shotIds: [project.shots[0]!.id],
    source: { candidateId: crypto.randomUUID(), candidateVersion: 2 },
    retainedForConfirmation: false, pinnedImageCount: 1, pinnedAudioCount: 1 };
  const discard = vi.fn();
  vi.stubGlobal('pandaStage', { desktopAutomation: {
    rehearsal: async (command: { name: string; action?: Record<string, unknown> }) => {
      if (command.name === 'query') return { ok: true, data: { session } };
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [draft], total: 1 } };
      if (command.action?.kind === 'discard-draft') discard(command);
      return { ok: true, data: { status: 'discarded' } };
    },
  } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const render = (revision: number) => act(async () => root!.render(createElement(RehearsalWorkbench, {
    receiptChecks, projectId: project.id, characters: project.characters, assets: project.assets, shots: project.shots, shot: project.shots[0]!,
    revision, visible: true, onClose: vi.fn(),
  })));
  const opener = () => [...container!.querySelectorAll('button')].find(button => button.textContent === '移除')!;
  const open = () => act(async () => { opener().focus(); opener().click(); });
  const clickConfirm = (action: 'confirm' | 'cancel') => act(async () =>
    document.querySelector<HTMLButtonElement>(`[data-testid="confirm-dialog-${action}"]`)!.click());

  await render(5);
  await open();
  expect(container.querySelector('dialog')?.open).toBe(false);
  expect(document.querySelector('[data-testid="confirm-dialog"]')?.textContent).toContain(draft.label);
  await clickConfirm('cancel');
  expect(container.querySelector('dialog')?.open).toBe(true);
  expect(document.activeElement).toBe(opener());
  expect(discard).not.toHaveBeenCalled();

  await open();
  await render(6);
  await clickConfirm('confirm');
  expect(discard).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('版本已变更');

  await open();
  await clickConfirm('confirm');
  expect(discard).toHaveBeenCalledExactlyOnceWith({ name: 'rehearsal', session,
    action: { kind: 'discard-draft', draftId: draft.id, expectedRevision: 6, expectedSource: draft.source },
  });
});

it('distinguishes a restored adoption blocker from a written edit without an individual reversal receipt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const model = buildProject();
  const line = { id: crypto.randomUUID(), speakerType: 'narrator' as const, text: '留步', startMs: 0, endMs: 100,
    subtitleStyleId: model.shots[0]!.defaultSubtitleStyleId };
  const shot = { ...model.shots[0]!, dialogues: [line] };
  const project = { ...model, shots: [shot] };
  editorProjectStore.open('workbench-adoption.pandastage', project);
  try {
    const snapshot = editorProjectStore.getSnapshot()!;
    const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
    const candidate = { id: crypto.randomUUID(), label: '交片前', changed: 1, version: 2 };
    const draft = { id: crypto.randomUUID(), label: candidate.label, shotIds: [shot.id],
      source: { candidateId: candidate.id, candidateVersion: 1 }, retainedForConfirmation: true };
    let ready = false;
    let exact = true;
    const rehearsal = vi.fn(async (command: { name: string; action?: Record<string, unknown> }) => {
      if (command.name === 'query') return { ok: true, data: { session } };
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [draft], total: 1 } };
      if (command.action?.kind === 'resume') return { ok: true, data: { status: 'resumed', setId: crypto.randomUUID(), candidate } };
      if (command.action?.kind === 'confirm') {
        if (!ready) return { ok: true, data: { status: 'adoption-blocked', requirements: [{
          required: { kind: 'dialogue', shotId: shot.id, id: line.id }, error: '必要对白没有可核验的同期录音。',
          ...(exact && { target: { shotName: '确切候选镜头', occurrence: 2, takeName: '旧演法', cueName: '快走' } }),
        }] } };
        editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(item => ({ ...item, name: candidate.label })) }), '采纳');
        return { ok: true, data: { status: 'confirmed', changed: true, directorReviewStatus: 'unavailable',
          missingAudioIds: [crypto.randomUUID()] } };
      }
      throw new Error('Unexpected rehearsal request.');
    });
    vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(RehearsalWorkbench, { projectId: project.id, shot,
      characters: project.characters, assets: project.assets, shots: project.shots, revision: snapshot.revision, visible: true,
      onClose: vi.fn(), receiptChecks: createDirectorReceiptChecks(session.instanceId) })));
    const click = (label: string) => act(async () =>
      [...container!.querySelectorAll('button')].find(button => button.textContent === label)!.click());
    await click('找回');
    await click('采纳');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('「确切候选镜头」 · 第 2 次出镜 · 「旧演法」演法 对白「快走」');
    expect(container.querySelector('[role="alert"]')?.textContent).not.toContain('留步');
    expect(container.textContent).not.toContain('这版没有需要修改的内容');
    exact = false;
    await click('采纳');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('对白：必要对白没有可核验的同期录音。');
    expect(container.querySelector('[role="alert"]')?.textContent).not.toContain('留步');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    ready = true;
    await click('采纳');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('已采纳，但未生成可单独撤回的记录。');
    expect(container.textContent).toContain('1 项历史音频不可用');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe(candidate.label);
  } finally {
    editorProjectStore.clear();
  }
});

it.each(['pending', 'no-record', 'late-recorded'] as const)(
  'retains the original receipt check across workbench remounts (%s)', async outcome => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  const otherSession = { ...session, sessionId: crypto.randomUUID(), instanceId: 2 };
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const otherReceipts = createDirectorReceiptChecks(otherSession.instanceId);
  const firstShot = project.shots[0]!;
  const secondShot = { ...firstShot, id: crypto.randomUUID() };
  const reviewId = crypto.randomUUID();
  const otherReviewId = crypto.randomUUID();
  let receiptRecorded = false;
  let finish!: (result: DesktopAutomationResult) => void;
  const confirmation = new Promise<DesktopAutomationResult>(resolve => { finish = resolve; });
  let checkAttempts = 0;
  let activeSession = session;
  const commands: DirectorCommand[] = [];
  const send = async (command: DirectorCommand | { name: 'query' | 'rehearsal' }): Promise<DesktopAutomationResult> => {
    if (command.name === 'query') return { ok: true, data: { session: activeSession } };
    if (command.name === 'rehearsal') return { ok: true, data: { summaries: [], total: 0 } };
    if (command.name !== 'director.review') throw new Error('Unexpected command');
    commands.push(command);
    const { action } = command;
    if (action.kind === 'list') return { ok: true, data: {
      reviews: [
        { reviewId, title: '采纳记录', status: 'recorded', shotIds: [firstShot.id, secondShot.id] },
        { reviewId: otherReviewId, title: '另一条', status: 'recorded', shotIds: [secondShot.id] },
        ...(receiptRecorded ? [{ reviewId: crypto.randomUUID(), title: '撤回记录已入档', status: 'recorded',
          revisionOf: { kind: 'reverse' }, shotIds: [firstShot.id] }] : []),
      ],
    } };
    if (action.kind !== 'reverse') throw new Error('Unexpected action');
    if (action.preview) return { ok: true, data: {
      status: 'preview', reviewId: action.reviewId, revision: command.expectedRevision, selections: [], conflicts: [], wouldChange: true,
    } };
    if (action.reviewId === otherReviewId) return { ok: true, data: { status: 'reversed', changed: false } };
    if (!action.receiptOnly) return confirmation;
    checkAttempts += 1;
    if (checkAttempts === 1) return { ok: false, code: 'UNAVAILABLE', message: '暂时无法查回执' };
    return outcome === 'pending'
      ? { ok: true, data: { status: 'reversed', changed: false, directorReviewStatus: 'recorded' } }
      : { ok: false, code: 'NOT_FOUND', message: 'No recorded operation.' };
  };
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const render = (shot: typeof firstShot | null, revision = 4, other = false) => act(async () => {
    activeSession = other ? otherSession : session;
    root!.render(shot ? createElement(RehearsalWorkbench, {
      key: `${activeSession.instanceId}:${shot.id}`, receiptChecks: other ? otherReceipts : receiptChecks,
      projectId: project.id, characters: project.characters, assets: project.assets, shots: [firstShot, secondShot], shot,
      revision, visible: true, onClose: () => root!.render(null),
    }) : null);
  });
  const button = (text: string) => [...container!.querySelectorAll('button')].find(value => value.textContent === text);
  const click = (text: string) => act(async () => button(text)!.click());

  await render(firstShot);
  await click('采纳历史');
  await click('预览撤回');
  await click('确认撤回');
  const original = commands.at(-1)!;
  expect(original).toMatchObject({ expectedRevision: 4, action: { operationId: expect.any(String), preview: false } });
  await click('关闭');

  const newRevision = outcome === 'no-record' ? 4 : 5;
  await render(secondShot, newRevision);
  await click('采纳历史');
  expect(button('补查本次回执')).toBeUndefined();
  if (outcome === 'late-recorded') {
    await click('预览撤回');
    await click('确认撤回');
    expect(container.textContent).toContain('请回原镜头补查回执');
    const other = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .filter(item => item.textContent === '预览撤回')[1]!;
    await act(async () => other.click());
    await click('确认撤回');
    expect(commands.filter(({ action }) => action.kind === 'reverse' && !action.preview)).toEqual([
      original, expect.objectContaining({ action: expect.objectContaining({ reviewId: otherReviewId }) }),
    ]);
  }
  // Even reopening the same Project UUID as a different instance cannot see the old check.
  await render(firstShot, newRevision, true);
  await click('采纳历史');
  expect(button('补查本次回执')).toBeUndefined();
  await render(firstShot, newRevision);
  await click('采纳历史');
  expect(button('补查本次回执')?.disabled).toBe(true);
  if (outcome === 'late-recorded') {
    expect(container.textContent).not.toContain('撤回记录已入档');
    await act(async () => {
      receiptRecorded = true;
      finish({ ok: true, data: { status: 'reversed', changed: true, directorReviewStatus: 'recorded' } });
    });
    expect(button('补查本次回执')).toBeUndefined();
    expect(container.textContent).toContain('撤回记录已入档');
    expect(button('预览恢复')).toBeDefined();
    return;
  }
  await act(async () => finish(outcome === 'pending'
    ? { ok: true, data: { status: 'reversed', changed: true, directorReviewStatus: 'pending' } }
    : { ok: false, code: 'UNAVAILABLE', message: 'First write did not reach Main.' }));
  expect(button('补查本次回执')?.disabled).toBe(false);
  await click('关闭');
  await render(firstShot, newRevision + 1);
  await click('采纳历史');
  await click('补查本次回执');
  expect(container.textContent).toContain('暂时无法查回执');
  expect(button('补查本次回执')?.disabled).toBe(false);
  await click('补查本次回执');
  const check = { ...original, action: { ...original.action, receiptOnly: true } };
  expect(commands.filter(({ action }) => action.kind === 'reverse' && !action.preview)).toEqual([
    original, check, check,
  ]);
  expect(container.textContent).toContain(outcome === 'pending' ? '已找到本次操作的回执' : '请重新预览');
  await click('关闭');
  await render(firstShot, newRevision + 1);
  await click('采纳历史');
  expect(button('补查本次回执')).toBeUndefined();
});

it('hands the exact repeated occurrence to the current Player without writing, then refuses the same Project UUID from another directory', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const shot = base.shots[0]!;
  const project = { ...base, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '直播定位', occurrences: [first, second].map(id =>
      ({ id, shotId: shot.id, sourceInMs: 0, sourceOutMs: 2000 })),
  }] };
  editorProjectStore.open('same-id-original.pandastage', project);
  try {
    const original = editorProjectStore.getSnapshot()!;
    const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
    const onEditorialPreview = vi.fn(() => true);
    const rehearsal = vi.fn(async (command: { name: string; action?: { kind: string } }) => {
      if (command.name === 'query') return { ok: true, data: { session } };
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
      if (command.action?.kind === 'start') return { ok: true, data: { setId: crypto.randomUUID(),
        candidates: [{ id: crypto.randomUUID(), version: 1, label: '更近', changed: 1 }] } };
      throw new Error('Live preview must not send another command');
    });
    vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(RehearsalWorkbench, {
      receiptChecks: createDirectorReceiptChecks(session.instanceId), projectId: project.id,
      characters: project.characters, assets: project.assets, shots: project.shots, shot,
      revision: original.revision, visible: true, onClose: vi.fn(), onEditorialPreview,
    })));
    const button = (text: string) => [...container!.querySelectorAll('button')].find(row => row.textContent === text)!;
    await act(async () => button('试演新版本').click());
    const section = [...container.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '指定出镜疑点')!;
    const appear = section.querySelector('select')!;
    const [, expectation, note] = section.querySelectorAll('input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      appear.value = second;
      appear.dispatchEvent(new Event('change', { bubbles: true }));
      for (const input of [expectation, note]) {
        setValue.call(input, '只核第二次出镜');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    const sent = rehearsal.mock.calls.length;
    await act(async () => button('在当前序列定位疑点').click());
    expect(onEditorialPreview).toHaveBeenCalledExactlyOnceWith(original.project, shot.id, 2000);
    expect(rehearsal).toHaveBeenCalledTimes(sent);
    expect(editorProjectStore.getSnapshot()).toBe(original);

    editorProjectStore.open('same-id-copy.pandastage', project);
    await act(async () => button('在当前序列定位疑点').click());
    expect(onEditorialPreview).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('工程或镜头已变更，请重新定位');
  } finally {
    editorProjectStore.clear();
  }
});

it('shows an accepted comic comparison as read-only history and jumps only to the unchanged native trigger', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const model = buildProject();
  const line = { id: crypto.randomUUID(), speakerType: 'narrator' as const, text: '这顿我请', startMs: 500, endMs: 1000,
    subtitleStyleId: model.shots[0]!.defaultSubtitleStyleId };
  const source = { id: IDS.assetChar, sha256: 'a'.repeat(64) }, alternative = { id: IDS.assetChar2, sha256: 'b'.repeat(64) };
  const shot = { ...model.shots[0]!, dialogues: [line], layers: model.shots[0]!.layers.map(layer => layer.id === IDS.layerAsset
    ? { ...layer, source: { kind: 'asset' as const, assetId: source.id } } : layer) };
  const project = { ...model, assets: model.assets.map(asset => asset.id === source.id ? { ...asset, sha256: source.sha256 }
    : asset.id === alternative.id ? { ...asset, sha256: alternative.sha256 } : asset), shots: [shot] };
  editorProjectStore.open('workbench-comic-history.pandastage', project);
  shotStore.select(shot.id);
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
  const candidateId = crypto.randomUUID();
  const history = ComicChoiceHistorySchema.parse({
    setId: crypto.randomUUID(), shotId: shot.id, layerId: IDS.layerAsset, fps: project.fps,
    choice: { purpose: '反差笑点', cue: { dialogueId: line.id, token: '我请', offsetFrames: 2, durationFrames: 4 } },
    dialogueDigest: comicDialogueDigest(line), triggerMs: 583, restoreMs: 750,
    artwork: { shotId: shot.id, before: source, after: alternative },
    variants: ['original', 'replacement', 'no-gag'].map((kind, i) => ({ kind, version: 1,
      candidateId: i === 2 ? candidateId : crypto.randomUUID(), label: ['原版', '替代图', '无梗'][i], deltaDigest: 'c'.repeat(64) })),
  });
  const draft = { id: candidateId, label: '无梗', shotIds: [shot.id], retainedForConfirmation: true, liveComicCue: true,
    source: { candidateId, candidateVersion: 1 }, comicChoiceHistory: history, comicChoiceConfirmed: {
      candidateId, candidateVersion: 1, sessionId: session.sessionId, instanceId: session.instanceId, beforeRevision: 0, afterRevision: 1,
    } };
  const rehearsal = vi.fn(async (command: { name: string; action?: Record<string, unknown> }) => command.name === 'query'
    ? { ok: true, data: { session } } : { ok: true, data: { summaries: [draft], total: 1 } });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
  const close = vi.fn(), seek = vi.spyOn(timelineUiStore, 'seek');
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  const render = () => {
    const current = editorProjectStore.getSnapshot()!;
    return act(async () => root!.render(createElement(RehearsalWorkbench, {
      projectId: current.project.id, shot: current.project.shots[0]!, characters: current.project.characters, assets: current.project.assets,
      shots: current.project.shots, revision: current.revision, visible: true, onClose: close, receiptChecks: createDirectorReceiptChecks(session.instanceId),
    })));
  };
  const button = (label: string) => [...container!.querySelectorAll('button')].find(item => item.textContent === label);
  try {
    await render();
    const section = container.querySelector('[aria-label="已留存候选"]')!;
    expect(section.textContent).toContain('反差笑点');
    expect(section.textContent).toContain('无梗（当时采纳）');
    expect(button('找回')).toBeUndefined();
    await act(async () => button('定位原触发')!.click());
    expect(seek).toHaveBeenCalledExactlyOnceWith(583, shot.durationMs);
    expect(close).toHaveBeenCalledTimes(1);
    editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(s => ({
      ...s, dialogues: [{ ...line, text: '不同的我请' }],
    })) }), '改对白');
    await render();
    await act(async () => button('定位原触发')!.click());
    expect(seek).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('旧记录仅供查阅');
    expect(rehearsal.mock.calls.some(([command]) => command.action?.kind === 'resume')).toBe(false);
  } finally { seek.mockRestore(); editorProjectStore.clear(); }
});

it('continues an exact retained sequence with a new plan ID, queries uncertain admission without replay and opens only a complete candidate', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  editorProjectStore.open('workbench-sequence.pandastage', project);
  try {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = project.shots[0]!;
    shotStore.select(shot.id);
    const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
    const sequence = { setId: crypto.randomUUID(), receiptId: crypto.randomUUID(), label: '留存原生图', goal: '测试',
      shotIds: [shot.id], completed: 2, total: 3, paused: true, reusablePrefix: 0, reusableSteps: 2, continuable: true };
    const blocked = { ...sequence, setId: crypto.randomUUID(), receiptId: crypto.randomUUID(), label: '冲突图', requiresNewPlan: true, continuable: false };
    const unproved = { ...sequence, setId: crypto.randomUUID(), receiptId: crypto.randomUUID(), label: '无核对证明', reusableSteps: 0, continuable: false };
    const candidate = { id: crypto.randomUUID(), label: '完整续排候选', version: 1, changed: 2 };
    let planId = '', ready = false, knownRejected = false, waitForConflict = false;
    let deliverConflict: (() => void) | undefined;
    const rehearsal = vi.fn(async (command: { name: string; action?: Record<string, unknown> }) => {
      const action = command.action;
      if (command.name === 'query') return { ok: true, data: { session } };
      if (action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
      if (action?.kind === 'sequence-list') return { ok: true, data: { status: 'sequence-list', revision: action.expectedRevision, rows: [sequence, blocked, unproved], unreadable: 0 } };
      if (action?.kind === 'sequence-continue') {
        planId = String(action.planId);
        if (waitForConflict) {
          await new Promise<void>(resolve => { deliverConflict = resolve; });
          return { ok: true, data: { status: 'sequence-suffix-conflict', revision: action.expectedRevision, step: 1 } };
        }
        return knownRejected ? { ok: false, code: 'UNAVAILABLE', message: '无可信前缀',
          sequenceAdmission: { planId, status: 'not-admitted' } } : { ok: false, code: 'UNAVAILABLE', message: '回执未知' };
      }
      if (action?.kind === 'sequence-status') return { ok: true, data: { status: ready ? 'ready' : 'running',
        setId: planId, revision: snapshot.revision, completed: ready ? 3 : 2, total: 3, ...(ready && { candidate }) } };
      return { ok: true, data: {} };
    });
    vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const receiptChecks = createDirectorReceiptChecks(session.instanceId);
    function Owner({ open, revision }: { open: boolean; revision: number }) {
      const [sequenceRun, setSequenceRun] = useState<SequenceRun>();
      return open ? createElement(RehearsalWorkbench, {
        receiptChecks, projectId: project.id, characters: project.characters, assets: project.assets, shots: project.shots,
        shot, revision, visible: true, onClose: vi.fn(), sequenceRun, setSequenceRun,
      }) : null;
    }
    const render = (open: boolean, revision = snapshot.revision) =>
      act(async () => root!.render(createElement(Owner, { open, revision })));
    await render(true);
    const button = (label: string) => [...container!.querySelectorAll('button')].find(row => row.textContent === label)!;
    await act(async () => button('查询留存整段排练').click());
    const continueButtons = [...container.querySelectorAll('button')].filter(row => row.textContent === '继续原生排练');
    expect(continueButtons[1]!.disabled).toBe(true);
    expect(continueButtons[2]!.disabled).toBe(true);
    await act(async () => continueButtons[0]!.click());
    expect(planId).toBeTruthy(); expect(planId).not.toBe(sequence.setId);
    expect(rehearsal.mock.calls.map(([request]) => request).filter(request => request.action?.kind === 'sequence-continue'))
      .toEqual([{ name: 'rehearsal', session, action: { kind: 'sequence-continue', setId: sequence.setId,
        expectedReceiptId: sequence.receiptId, planId, expectedRevision: snapshot.revision } }]);
    expect(button('继续原生排练').disabled).toBe(true);
    expect(container.textContent).toContain(planId);
    // Workbench unmounts on close, but the editor owner keeps the admitted ID.
    const firstPlan = planId;
    await render(false);
    await render(true);
    await act(async () => button('查询留存整段排练').click());
    expect(container.textContent).toContain(firstPlan);
    expect(button('继续原生排练').disabled).toBe(true);
    await act(async () => button('核对续排进度').click());
    expect(button('查看完整续排候选')).toBeUndefined();
    ready = true;
    await act(async () => button('核对续排进度').click());
    await act(async () => button('查看完整续排候选').click());
    expect(container.textContent).toContain(candidate.label);
    expect(rehearsal.mock.calls.filter(([request]) => request.action?.kind === 'sequence-continue')).toHaveLength(1);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    // Change the native revision: the same plan stays queryable, but historical
    // candidates cannot be opened and the original receipt cannot be replayed.
    editorProjectStore.editProject(current => ({ ...current, name: '后来手修' }), '手修');
    const current = editorProjectStore.getSnapshot()!;
    await render(false, current.revision);
    await render(true, current.revision);
    await act(async () => button('查询留存整段排练').click());
    expect(button('继续原生排练').disabled).toBe(true);
    expect(button('查看完整续排候选')).toBeUndefined();
    expect(container.textContent).toContain(firstPlan);
    await act(async () => button('核对续排进度').click());
    expect(container.textContent).toContain('旧正式版本');
    await act(async () => button('关闭本次续排记录').click());
    knownRejected = true;
    await act(async () => button('继续原生排练').click());
    expect(planId).not.toBe(firstPlan);
    expect(button('继续原生排练').disabled).toBe(false);
    expect(button('核对续排进度')).toBeUndefined();
    waitForConflict = true;
    knownRejected = false;
    await act(async () => button('继续原生排练').click());
    expect(deliverConflict).toBeDefined();
    await render(false, current.revision);
    await act(async () => deliverConflict!());
    await render(true, current.revision);
    await act(async () => button('查询留存整段排练').click());
    expect(button('继续原生排练').disabled).toBe(false);
    expect(button('核对续排进度')).toBeUndefined();
    expect(editorProjectStore.getSnapshot()).toBe(current);
  } finally { editorProjectStore.clear(); }
});


it('marks the actual problem and immediately opens the exact repeated occurrence in the new mark-only revision', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => asset.kind === 'image'
    ? { ...asset, sha256: 'b'.repeat(64), width: 4, height: 4 } : asset),
    shots: [{ ...base.shots[0]!, backgroundLayerId: null, timelineEvents: [], dialogues: [], layers: base.shots[0]!.layers.slice(0, 2)
      .map(layer => ({ ...layer, x: 102, y: 102, ...(layer.id === IDS.layerAsset && { shotMotion: { tracks: [{
        target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
        keys: [0, 83, 125, 167].map(timeMs => ({ timeMs, value: 0, interpolationToNext: 'linear' as const })),
      }] } }) })) }], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '两次出场', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }],
  });
  editorProjectStore.open('review-mark-jump.pandastage', project);
  shotStore.select(IDS.shot);
  const before = editorProjectStore.getSnapshot()!;
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: editorProjectStore.getProjectInstanceId()! };
  const setId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const draft = { id: crypto.randomUUID(), label: '另一版', shotIds: [IDS.shot], source: { candidateId, candidateVersion: 1 },
    retainedForConfirmation: false, pinnedImageCount: 2, pinnedAudioCount: 0 };
  let observed: ObserveRehearsalAction | undefined;
  const jump = vi.fn();
  let holdRead = false, finishRead: (() => void) | undefined;
  const rehearsal = vi.fn(async (command: { name: string; action?: Record<string, unknown> }) => {
    if (command.name === 'query') return { ok: true, data: { session } };
    if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [draft], total: 1 } };
    if (command.action?.kind === 'resume') return { ok: true, data: { status: 'resumed', setId, candidate: { id: candidateId, version: 1, label: '另一版', changed: 1 } } };
    if (command.action?.kind === 'observe') { observed = command.action as unknown as ObserveRehearsalAction; return { ok: true, data: {} }; }
    throw Error('Unexpected command');
  });
  const control = vi.fn(async (request: { operation: string; jobId: string; frameIndex?: number; expectedRevision: number; problem?: true }) => {
    const eyeRule = observed!.continuous!.audit!.eyeOcclusion!;
    if (request.operation === 'read-occlusion-picture') {
      if (holdRead) await new Promise<void>(resolve => { finishRead = resolve; });
      return { ok: true, data: { jobId: request.jobId, projectId: project.id,
      shotId: IDS.shot, sequenceId, occurrenceId: second, candidateId: setId, candidateVersion: 1, revision: request.expectedRevision,
      frame: 27, timeMs: 1125, sourceTimeMs: 125, subjectLayerId: IDS.layerBg, occluderLayerId: IDS.layerAsset,
      region: eyeRule.eyeRegion, pngSha256: 'a'.repeat(64), coveredPixels: 16, exposedPixels: 0, unknownPixels: 0 } };
    }
    if (request.operation !== 'status') throw Error('Unexpected control');
    const audit = { shotId: IDS.shot, requested: { startFrame: 26, endFrame: 28 }, retainedFrames: [{ startFrame: 26, endFrame: 28 }],
      outsideSelection: [], missingFrames: [], geometryLayerIds: [IDS.layerBg, IDS.layerAsset], geometryIncomplete: false,
      supportUnchecked: [], pictureReview: 'not-inspected', soundReview: 'not-captured', soundClock: 'not-requested', findings: [], omittedFindings: 0, authoredNotes: [],
      performanceReview: { eye: { input: eyeRule, firstFrame: 26, lastFrame: 28, status: 'occluded', evidence: 'geometric-suspicion',
        outputScope: { sequenceId, occurrenceId: second, candidateId: setId, candidateVersion: 1, exclusiveFrames: [27] },
        suspiciousRanges: [{ firstFrame: 27, lastFrame: 27, peakFrame: 27, peakTimeMs: 1125, peakOverlapRatio: 1 }],
        peak: { frame: 27, timeMs: 1125, overlapRatio: 1, adjacentFrames: [26, 28] }, peakPictureFrames: [{ frame: 27, timeMs: 1125 }],
        checkedRanges: [{ firstFrame: 27, lastFrame: 27 }], ignoredFrames: [], unverifiedRanges: [],
        contourSamples: [{ frame: 27, timeMs: 1125, region: eyeRule.eyeRegion, pngSha256: 'a'.repeat(64), coveredPixels: 16,
          exposedPixels: 0, unknownPixels: 0, nativeMarkClock: 'exact' }] } } };
    return { ok: true, data: { jobId: request.jobId, revision: request.expectedRevision, status: 'completed', playbackAvailable: false,
      priorityFrames: [27], priorityFramesReady: true, candidates: [{ id: setId, version: 1, label: '原版', completedFrames: 3, totalFrames: 3, missing: [], audit },
        { id: candidateId, version: 1, label: '另一版', completedFrames: 3, totalFrames: 3, missing: [] }] } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal, rehearsalObservationControl: control } });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  function Harness() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
    const [request, setRequest] = useState<OccurrenceReviewRequest>();
    const [closed, close] = useState(false);
    return closed ? createElement(EditorialSequencePanel, { snapshot, disabled: false, reviewRequest: request }) :
      createElement(RehearsalWorkbench, { projectId: project.id, shot: snapshot.project.shots[0]!, characters: snapshot.project.characters,
        assets: snapshot.project.assets, shots: snapshot.project.shots, revision: snapshot.revision, visible: true, receiptChecks,
        onClose: () => close(true), onOccurrenceReview: (picture, instanceId, revision) => {
          jump(picture, revision); setRequest({ picture, instanceId, revision }); return true;
        } });
  }
  const button = (label: string) => [...container!.querySelectorAll('button')].find(row => row.textContent === label)!;
  const click = (label: string) => act(async () => button(label).click());
  const labeled = (label: string, selector: string) => [...container!.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector(selector)!;
  const select = async (node: HTMLSelectElement, value: string) => act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
  const fill = async (node: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const observe = async () => {
    await click('找回');
    await select(container!.querySelector('select[aria-label="序列出镜"]')!, second);
    await fill(labeled('目标序列帧', 'input') as HTMLInputElement, '27');
    await select(labeled('遮挡物', 'select') as HTMLSelectElement, IDS.layerAsset);
    await select(labeled('眼部角色', 'select') as HTMLSelectElement, IDS.layerBg);
    await fill(labeled('眼框舞台', 'input') as HTMLInputElement, '100,100,4,4');
    await click('查所选出镜眼框与真实画格');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 380)); });
    expect(observed?.continuous?.editorialOccurrenceId).toBe(second);
  };
  try {
    await act(async () => root!.render(createElement(Harness)));
    await observe();
    await click('记下返修框并定位');
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision + 1);
    expect(jump).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: before.revision, occurrenceId: second, frame: 27 }), after.revision);
    expect(after.project.shots[0]!.reviewMarks?.[0]?.retainedProblem?.retainedPicture.revision).toBe(before.revision);
    expect(after.project.shots[0]!.layers).toEqual(before.project.shots[0]!.layers);
    expect(after.project.editorialSequences).toEqual(before.project.editorialSequences);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const key = button('选中此出场横移键');
    expect(key.closest('li')?.querySelector('label')?.textContent).toContain('第 2 次引用');
    await click('选中此出场横移键');
    expect(key.closest('details')?.textContent).toContain('仅授权此出场 · 83–167ms');
    expect(editorProjectStore.getSnapshot()).toBe(after);
    await act(async () => { editorProjectStore.editProject(p => ({ ...p, name: '其他改动' }), '改名'); });
    expect(button('选中此出场横移键')).toBeUndefined();
    // A delayed original-picture read must neither write another mark nor
    // navigate after an unrelated project edit during the request.
    await act(async () => root!.render(createElement(Harness, { key: 'retry' })));
    await observe();
    holdRead = true;
    await click('记下返修框并定位');
    expect(finishRead).toBeDefined();
    await act(async () => { editorProjectStore.editProject(p => ({ ...p, name: '读取中编辑' }), '改名'); });
    const changed = editorProjectStore.getSnapshot();
    await act(async () => finishRead!());
    expect(editorProjectStore.getSnapshot()).toBe(changed);
    expect(jump).toHaveBeenCalledTimes(1);
  } finally { editorProjectStore.clear(); }
});
