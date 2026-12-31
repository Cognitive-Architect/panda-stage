// @vitest-environment happy-dom
import { ProjectSchema, upsertCharacterActionEvent, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RehearsalDraftSchema } from '../../src/shared/desktop-automation-rehearsal-api';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ComicBeatControls, type ComicListenerObservationGroup } from '../../src/renderer/shell/ComicBeatControls';
import { RehearsalObservationControls } from '../../src/renderer/shell/RehearsalObservationControls';
import type { Shot } from '../../src/domain/models/shot';
import { ComicPerfCueSchema, type ComicPerfCue } from '../../src/domain/models/comicPerfCue';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';
import { randomUUID } from 'node:crypto';
import { listenerEndLeadFixture } from '../helpers/listenerEndLeadFixture';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { resolveCompositionAudioClips } from '../../src/domain/composition-playback';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { upsertTargetKeyValues } from '../../src/domain/animation-track-ops';
import { comicListenerEnsembleObservation, rehearseComicPerfCue } from "../../src/domain/services/ComicPerfCueService";
import { RehearsalWorkbench, type ActorStanceDraft } from '../../src/renderer/shell/RehearsalWorkbench';

function expectRejectedEnsemble(project: Project, shotId: string, alternatives: unknown[], reason: RegExp) {
  editorProjectStore.open('protected-ensemble.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const sessionId = randomUUID(), session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const preview = vi.fn(() => true);
  try {
    const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'rehearsal', session, action: { kind: 'start', goal: '未选粒子留存', shotIds: [shotId],
        expectedRevision: snapshot.revision, variants: alternatives.map((listenerEnsemble, index) => ({
          label: String(index), operations: [{ name: 'shot.comic-cue', shotId, input: { listenerEnsemble } }],
        })) } },
    }), preview);
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.message).toMatch(reason);
    expect(preview).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { editorProjectStore.clear(); }
}

function fixture() {
  const base = buildProject().shots[0]!;
  const visual = randomUUID(), inner = randomUUID(), reactionId = randomUUID(), sfx = randomUUID(), innerClip = randomUUID();
  const shot: Shot = { ...base, dialogues: [
    { id: visual, text: '先露线索', startMs: 500, endMs: 800, characterId: IDS.character,
      voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle },
    { id: inner, text: '心声', startMs: 850, endMs: 1000, speakerType: 'narrator', subtitleStyleId: IDS.subtitle,
      audioClipId: innerClip },
  ], timelineEvents: [{ id: reactionId, type: 'character-action', layerId: IDS.layerChar,
    actionId: randomUUID(), startMs: 750, endMs: 900 }],
  audioClips: [{ id: sfx, role: 'sfx', assetId: randomUUID(), startMs: 800, endMs: 950, name: '掌声', offsetMs: 0, volume: 1 },
    { id: innerClip, role: 'dialogue', assetId: randomUUID(), startMs: 850, endMs: 1000, name: '心声', offsetMs: 0, volume: 1 }] };
  return { shot, visual, inner, reactionId, sfx };
}

it('uses distinct visual and inner-voice lines and releases even when the pending start resolves after closing', async () => {
  const { shot, visual, inner, reactionId } = fixture();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const release = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
  let settle!: (data: Record<string, unknown>) => void;
  const pending = new Promise<Record<string, unknown>>(resolve => { settle = resolve; });
  const run = vi.fn<(action: unknown) => Promise<Record<string, unknown>>>().mockReturnValue(pending);
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(ComicBeatControls, { shot, revision: 5, blocked: false, dispatch, release })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('略去一次反应', reactionId);
    select('静默版字幕／心声', inner);
    act(() => [...host.querySelectorAll('label')].find(row => row.textContent?.includes('静默版关闭此句'))!.querySelector('input')!.click());
    select('少一拍版画面参照', visual);
    select('少一拍版画面线索', IDS.layerAsset);
    const text = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('对白触发字'))!.querySelector('input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(text, '线索');
      text.dispatchEvent(new Event('input', { bubbles: true })); });
    const start = [...host.querySelectorAll('button')].find(row => row.textContent === '试播三版及仅反应')!;
    expect(start.disabled).toBe(false);
    act(() => start.click());
    const request = run.mock.calls[0]?.[0] as { variants: { operations: { input: ComicPerfCue }[] }[] } | undefined;
    expect(request?.variants[0]?.operations[0]?.input.cue?.dialogueId).toBe(visual);
    expect(request?.variants[1]?.operations[0]?.input.linePresentation?.dialogueId).toBe(inner);
    expect(request?.variants[2]?.operations).toHaveLength(1);
    expect(request?.variants[2]?.operations[0]?.input).toEqual({ omitReactionEventId: reactionId });
    act(() => root.unmount());
    await act(async () => { settle({ setId: 'late-set', candidates: [] }); await task; });
    expect(release).toHaveBeenCalledExactlyOnceWith('late-set');
  } finally { host.remove(); vi.unstubAllGlobals(); }
});

it('asks before accepting a retention-incomplete candidate and never sends acceptance on the first confirmation', async () => {
  const { shot, reactionId } = fixture();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const calls: unknown[] = [];
  const release = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => {
    task = work(async action => {
      calls.push(action);
      if (action.kind === 'start') return { setId: 'group', candidates: [{ id: 'B', label: 'B · 少一拍', version: 1, changed: 1 }] };
      if (action.kind === 'preview') return { status: 'previewed' };
      if (action.kind === 'confirm') return action.acceptPartialMedia
        ? { status: 'confirmed', changed: true } : { status: 'retention-incomplete', mediaScopeIncomplete: true, omittedImageCount: 27 };
      return {};
    });
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(ComicBeatControls, { shot, revision: 5, blocked: false, dispatch, release })));
    const pick = host.querySelector('select')!;
    act(() => { pick.value = reactionId; pick.dispatchEvent(new Event('change', { bubbles: true })); });
    act(() => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    const click = async (name: string) => {
      const button = [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
      expect(button.disabled).toBe(false);
      await act(async () => { button.click(); await task; });
    };
    await click('试播三版');
    await click('原速带声回看');
    await click('采纳此版');
    expect(calls.at(-1)).toMatchObject({ kind: 'confirm', candidateId: 'B' });
    expect(calls.at(-1)).not.toHaveProperty('acceptPartialMedia');
    expect(host.textContent).toContain('尚未采纳');
    expect(host.textContent).toContain('素材覆盖清单不完整');
    expect(host.textContent).toContain('27 张图片未列入');
    await click('接受缺件并采纳');
    expect(calls.at(-2)).toMatchObject({ kind: 'confirm', candidateId: 'B', acceptPartialMedia: true });
    expect(calls.at(-1)).toMatchObject({ kind: 'release', setId: 'group' });
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('starts a real soundless comparison with original, visual change and reaction-only; adopts just the reaction in one Undo', async () => {
  const animation = buildProjectWithAnimation();
  const actionId = randomUUID(), dialogueId = randomUUID(), ordinaryAudio = randomUUID(), ordinaryClip = randomUUID();
  const base = ProjectSchema.parse({ ...animation, characters: animation.characters.map(row => row.id !== IDS.character ? row : {
    ...row, actions: [{ id: actionId, name: '反应一拍', animationId: IDS.animation, placement: { offsetX: 0, offsetY: 0, scale: 1 } }],
  }), assets: [...animation.assets, { id: ordinaryAudio, kind: 'audio', name: '普通对白', relativePath: 'assets/ordinary.wav', mimeType: 'audio/wav', durationMs: 1000 }],
  shots: animation.shots.map(shot => ({ ...shot,
    dialogues: [{ id: dialogueId, text: '先露线索', startMs: 500, endMs: 800, speakerLayerId: IDS.layerChar, characterId: IDS.character,
      voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: ordinaryClip }],
    audioClips: [{ id: ordinaryClip, role: 'dialogue', assetId: ordinaryAudio, startMs: 500, endMs: 800, name: '普通对白', offsetMs: 0, volume: 1 }],
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, visible: false } : layer),
  })) });
  const project = upsertCharacterActionEvent(base, IDS.shot, IDS.layerChar, { actionId, startMs: 750, endMs: 900 });
  const reactionId = project.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!.id;
  editorProjectStore.open('soundless-comic.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const sessionId = randomUUID(), session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const calls: unknown[] = [], seen: Project[] = [];
  let task: Promise<void> | undefined;
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    calls.push(action);
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { seen.push(model); return true; });
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(ComicBeatControls, { shot: before.project.shots[0]!, revision: before.revision, blocked: false, dispatch,
      release: async setId => { await run({ kind: 'release', setId }); } })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('略去一次反应', reactionId);
    select('静默版字幕／心声', dialogueId);
    expect(host.textContent).not.toContain('静默版关闭此句');
    select('少一拍版画面参照', dialogueId);
    select('少一拍版画面线索', IDS.layerAsset);
    select('画面线索处理', 'show');
    const text = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('对白触发字'))!.querySelector('input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(text, '线索'); text.dispatchEvent(new Event('input', { bubbles: true })); });
    const start = [...host.querySelectorAll('button')].find(row => row.textContent?.startsWith('试播'))!;
    expect(start.disabled).toBe(false);
    await act(async () => { start.click(); await task; });
    expect(calls[0]).toMatchObject({ kind: 'start', variants: [
      { label: 'B · 少一拍', operations: [{ input: expect.objectContaining({ omitReactionEventId: reactionId }) }] },
      { label: 'D · 仅采纳少一拍反应（其他内容不变）', operations: [{ input: { omitReactionEventId: reactionId } }] },
    ] });
    expect(host.textContent).not.toContain('C · 静默');
    const reactionRow = [...host.querySelectorAll('span')].find(row => row.textContent?.startsWith('D · 仅采纳'))!.parentElement!;
    const click = async (name: string) => { const button = [...reactionRow.querySelectorAll('button')].find(row => row.textContent === name)!;
      expect(button.disabled).toBe(false); await act(async () => { button.click(); await task; }); };
    await click('原速带声回看');
    const expected = { ...before.project.shots[0]!, timelineEvents: before.project.shots[0]!.timelineEvents.filter(row => row.id !== reactionId) };
    expect(seen.at(-1)!.shots[0]).toEqual(expected);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await click('采纳此版');
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(expected);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('auditions native cold-face, temporary expression and independent spirit on one unchanged dialogue clock', async () => {
  const base = buildProject(), first = randomUUID(), second = randomUUID(), audio = randomUUID(), clip = randomUUID();
  const mouthCueId = randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: audio, kind: 'audio', relativePath: 'assets/speech.wav', mimeType: 'audio/wav', name: '原声', durationMs: 1000 }],
    shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, visible: false } : layer),
      dialogues: [{ id: first, text: '三千八', startMs: 500, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clip },
      { id: second, text: '请大家各付各的', startMs: 1500, endMs: 2000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle }],
      audioClips: [{ id: clip, assetId: audio, name: '原声', role: 'dialogue', startMs: 500, endMs: 1000, offsetMs: 0, volume: 1 }],
      timelineEvents: [{ id: mouthCueId, layerId: IDS.layerChar, type: 'mouth-cue', startMs: 600, endMs: 600, state: 'rest' }],
    })) });
  editorProjectStore.open('comic-three.pandastage', project);
  const before = editorProjectStore.getSnapshot()!, host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), sessionId = randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const calls: unknown[] = [], seen: Project[] = [];
  let task: Promise<void> | undefined;
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    calls.push(action);
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { seen.push(model); return true; });
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(ComicBeatControls, { shot: before.project.shots[0]!, characters: project.characters,
      revision: before.revision, blocked: false, dispatch, release: async setId => { await run({ kind: 'release', setId }); } })));
    const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
    act(() => label('同场三种演法').querySelector('input')!.click());
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const value = (name: string, text: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, text); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('换脸角色', IDS.layerChar); select('短暂整脸表情', IDS.expressionAngry);
    select('两版共用触发对白', first); select('独立叠层图片', IDS.layerAsset); select('画面线索处理', 'show');
    value('对白触发字', '三千八'); value('相对对白起点', '2'); value('恢复偏移', '6');
    const start = [...host.querySelectorAll('button')].find(row => row.textContent === '同场试播三种演法')!;
    expect(start.disabled).toBe(false);
    await act(async () => { start.click(); await task; });
    expect(calls[0]).toMatchObject({ kind: 'start', variants: [
      { operations: [{ input: { cue: { offsetFrames: 2, durationFrames: 4 }, target: { kind: 'expression', mouth: 'keep' } } }] },
      { operations: [{ input: { cue: { offsetFrames: 2, durationFrames: 4 }, target: { kind: 'visibility', scope: 'spirit' } } }] },
    ] });
    const preview = async (prefix: string) => {
      const row = [...host.querySelectorAll('span')].find(node => node.textContent?.startsWith(prefix))!.parentElement!;
      await act(async () => { [...row.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
      return row;
    };
    const expressionRow = await preview('B ·');
    const spiritRow = await preview('C ·');
    expect(seen).toHaveLength(2);
    expect(seen[0]!.shots[0]!.timelineEvents.filter(row => row.type === 'expression').map(row => row.startMs)).toEqual([583, 750]);
    expect(seen[1]!.shots[0]!.timelineEvents.filter(row => row.type === 'visibility').map(row => row.startMs)).toEqual([583, 750]);
    for (const version of seen) {
      expect(version.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues);
      expect(version.shots[0]!.audioClips).toEqual(project.shots[0]!.audioClips);
      expect(version.shots[0]!.timelineEvents.find(row => row.id === mouthCueId)).toEqual(project.shots[0]!.timelineEvents[0]);
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await act(async () => { [...expressionRow.querySelectorAll('button')].find(node => node.textContent === '采纳此版')!.click(); await task; });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(seen[0]!.shots[0]);
    const accepted = editorProjectStore.getSnapshot()!;
    const begin = accepted.project.shots[0]!.timelineEvents.find(event => event.type === 'expression' && event.comicCue)!;
    expect(begin).toBeDefined();
    await act(() => root.render(createElement(ComicBeatControls, { shot: accepted.project.shots[0]!, characters: project.characters,
      revision: accepted.revision, blocked: false, dispatch, release: async id => { await run({ kind: 'release', setId: id }); } })));
    select('已采纳的视觉触发', begin.id);
    value('相对对白起点', '3'); value('恢复偏移', '5');
    const edit = [...host.querySelectorAll('button')].find(node => node.textContent === '比较新触发与原版')!;
    expect(edit.disabled).toBe(false);
    await act(async () => { edit.click(); await task; });
    expect(calls.at(-1)).toMatchObject({ kind: 'start', variants: [{ operations: [{ input: { reeditCueId: begin.id,
      cue: { offsetFrames: 3, durationFrames: 2 } } }] }] });
    await preview('B ·');
    expect(seen.at(-1)!.shots[0]!.timelineEvents.filter(event => event.type === 'expression').map(event => event.startMs)).toEqual([625, 708]);
    expect(editorProjectStore.getSnapshot()).toBe(accepted);

    expect(spiritRow.textContent).toContain('灵魂出窍');
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('delays or omits an explicit independent listener reaction on the same recorded dialogue without altering other objects', async () => {
  const fixture = buildLegPairFixture();
  const animation = fixture.project, listener = fixture.layerId, head = fixture.partIds[0]!, body = fixture.partIds[1]!;
  const actionId = randomUUID(), dialogueId = randomUUID(), audio = randomUUID(), clip = randomUUID();
  const track = { partId: head, property: 'transform.rotationDeg', keys: [
    { timeMs: 0, value: 0, interpolationToNext: 'linear' },
    { timeMs: 125, value: 10, interpolationToNext: 'linear' },
    { timeMs: 250, value: 0, interpolationToNext: 'linear' },
  ] };
  const project = ProjectSchema.parse({ ...animation, characters: animation.characters.map(row => row.id !== fixture.characterId ? row : {
    ...row, headMotionBinding: { partIds: [head] },
    actions: [{ id: actionId, name: '听者偏头', kind: 'layered', tracks: [track], headAnchorPartId: head }],
  }), assets: [...animation.assets, { id: audio, kind: 'audio', name: '原声', relativePath: 'assets/speech.wav', mimeType: 'audio/wav', durationMs: 1000 }],
  shots: animation.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === listener ? { ...layer, endEffectorLocks: [{ id: randomUUID(),
      boneId: LEG_PAIR_BONE_IDS.leftFoot, space: 'character', target: { x: 50, y: 60 }, activeRange: { startMs: 1500, endMs: 1750 } }],
      contactPasses: [{ kind: 'seat', shotId: shot.id, layerId: listener, startMs: 2000, endMs: 2200, parents: [], positions: [], locks: [], createdMotion: false }] } : layer),
    dialogues: [{ id: dialogueId, text: '先露线索', startMs: 500, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
      voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clip }],
    audioClips: [{ id: clip, role: 'dialogue', assetId: audio, startMs: 500, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 }],
  })) });
  const base = upsertCharacterActionEvent(project, IDS.shot, listener, { actionId, startMs: 500, endMs: 750 });
  const shot = base.shots[0]!, event = shot.timelineEvents.find(row => row.type === 'character-action' && row.layerId === listener)!;
  const reaction = { dialogueId, listenerLayerId: listener, eventId: event.id };
  const plan = (mode: 'delay-two' | 'omit') => rehearseComicPerfCue(base, IDS.shot, ComicPerfCueSchema.parse({ listenerReaction: { ...reaction, mode } }));
  expect(plan('delay-two').shots[0]).toEqual({ ...shot, timelineEvents: shot.timelineEvents.map(row => row.id === event.id ? { ...row, startMs: 583, endMs: 833 } : row) });
  expect(plan('omit').shots[0]).toEqual({ ...shot, timelineEvents: shot.timelineEvents.filter(row => row.id !== event.id) });
  const triggerId = randomUUID();
  const actionTrigger = ProjectSchema.parse({ ...base, shots: [{ ...shot, timelineEvents: [...shot.timelineEvents,
    { id: triggerId, type: 'move', layerId: IDS.layerAsset, startMs: 500, endMs: 625, from: { x: 0, y: 0 }, to: { x: 20, y: 0 } }] }, ...base.shots.slice(1)] });
  const actionTrial = rehearseComicPerfCue(actionTrigger, IDS.shot, { listenerReaction: { listenerLayerId: listener, eventId: event.id,
    eventTrigger: { kind: 'action', eventId: triggerId }, knowledge: 'saw', mode: 'delay-two' } });
  expect(actionTrial.shots[0]).toEqual({ ...actionTrigger.shots[0], timelineEvents: actionTrigger.shots[0]!.timelineEvents.map(row =>
    row.id === event.id ? { ...row, startMs: 583, endMs: 833 } : row) });
  const otherListener = randomUUID();
  const secondLayer = { ...shot.layers.find(row => row.id === listener)!, id: otherListener, shotMotion: undefined, endEffectorLocks: undefined, contactPasses: undefined };
  const ensembleSource = upsertCharacterActionEvent(ProjectSchema.parse({ ...base, shots: [{ ...shot, layers: [...shot.layers, secondLayer] }] }),
    shot.id, otherListener, { actionId, startMs: 500, endMs: 750 });
  const secondEvent = ensembleSource.shots[0]!.timelineEvents.find(row => row.layerId === otherListener && row.type === 'character-action')!;
  const ensembleReaction = rehearseComicPerfCue(ensembleSource, shot.id, ComicPerfCueSchema.parse({
    listenerEnsemble: { dialogueId, scope: { sequenceId: null, occurrenceId: null, takeId: null, sourceFps: 24 }, members: [
      { channel: 'reaction', listenerLayerId: listener, eventId: event.id, knowledge: 'heard', offsetFrames: 1 },
      { channel: 'reaction', listenerLayerId: otherListener, eventId: secondEvent.id, knowledge: 'misread', offsetFrames: 4 },
    ] },
  }));
  expect(ensembleReaction.shots[0]!.timelineEvents).toEqual(ensembleSource.shots[0]!.timelineEvents.map(row =>
    row.id === event.id ? { ...row, startMs: 542, endMs: 792 } : row.id === secondEvent.id ? { ...row, startMs: 667, endMs: 917 } : row));
  expect(ensembleReaction.shots[0]!.layers).toEqual(ensembleSource.shots[0]!.layers);
  const ensemblePlan = (model: Project) => rehearseComicPerfCue(model, shot.id, ComicPerfCueSchema.parse({
    listenerEnsemble: { dialogueId, scope: { sequenceId: null, occurrenceId: null, takeId: null, sourceFps: 24 }, members: [
      { channel: 'reaction', listenerLayerId: listener, eventId: event.id, knowledge: 'heard', offsetFrames: 1 },
      { channel: 'reaction', listenerLayerId: otherListener, eventId: secondEvent.id, knowledge: 'misread', offsetFrames: 4 },
    ] },
  }));
  const particle = (partId: string, driver?: { kind: 'event'; id: string; edge: 'start' | 'end' }) =>
    setParticleEmitter(ensembleSource, shot.id, { emitter: {
      ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ff0000' }, space: 'world',
      startMs: 625, lifetimeMs: 1000, anchor: { layerId: listener, target: { kind: 'part', partId } }, driver,
    } }).project;
  const anchoredHead = particle(head);
  const anchoredBefore = structuredClone(anchoredHead);
  expect(() => ensemblePlan(anchoredHead)).toThrow(/粒子.*部件/);
  expect(anchoredHead).toEqual(anchoredBefore);
  const unrelated = particle(body);
  expect(ensemblePlan(unrelated).shots[0]!.layers).toEqual(unrelated.shots[0]!.layers);
  const driven = particle(body, { kind: 'event', id: event.id, edge: 'start' });
  expect(() => ensemblePlan(driven)).toThrow(/粒子.*时间驱动/);
  expect(driven.shots[0]!.timelineEvents).toEqual(ensembleSource.shots[0]!.timelineEvents);
  const reactionVariants = [1, 4].map(offset => ({ dialogueId, scope: { sequenceId: null, occurrenceId: null, takeId: null, sourceFps: 24 }, members: [
    { channel: 'reaction', listenerLayerId: listener, eventId: event.id, knowledge: 'heard', offsetFrames: offset },
    { channel: 'reaction', listenerLayerId: otherListener, eventId: secondEvent.id, knowledge: 'misread', offsetFrames: 5 - offset },
  ].sort((a,b) => a.offsetFrames - b.offsetFrames) }));
  expectRejectedEnsemble(anchoredHead, shot.id, reactionVariants, /粒子.*部件/);
  expectRejectedEnsemble(driven, shot.id, reactionVariants, /粒子.*时间驱动/);
  const apply = (candidate: Project) => rehearseComicPerfCue(candidate, IDS.shot, ComicPerfCueSchema.parse({ listenerReaction: { ...reaction, mode: 'omit' } }));
  const fullBody = ProjectSchema.parse({ ...base, characters: base.characters.map(character => character.id !== fixture.characterId ? character : {
    ...character, actions: [{ id: actionId, name: '仍叫偏头', kind: 'layered', headAnchorPartId: head, tracks: [track, { ...track, partId: body }] }],
  }) });
  expect(() => apply(fullBody)).toThrow(/头部通道/u);
  const lockedRange = ProjectSchema.parse({ ...base, shots: base.shots.map(row => ({ ...row, layers: row.layers.map(layer =>
    layer.id !== listener ? layer : { ...layer, endEffectorLocks: layer.endEffectorLocks!.map(lock => ({ ...lock, activeRange: { startMs: 700, endMs: 900 } })) }) })) });
  expect(() => apply(lockedRange)).toThrow(/保护/u);
  const passRange = ProjectSchema.parse({ ...base, shots: base.shots.map(row => ({ ...row, layers: row.layers.map(layer =>
    layer.id !== listener ? layer : { ...layer, contactPasses: layer.contactPasses!.map(pass => ({ ...pass, startMs: 800, endMs: 900 })) }) })) });
  expect(() => apply(passRange)).toThrow(/保护/u);
  const wholeShotLock = ProjectSchema.parse({ ...base, shots: base.shots.map(row => ({ ...row, layers: row.layers.map(layer =>
    layer.id !== listener ? layer : { ...layer, endEffectorLocks: layer.endEffectorLocks!.map(lock => ({ ...lock, activeRange: undefined })) }) })) });
  expect(() => apply(wholeShotLock)).toThrow(/保护/u);


  expect(() => rehearseComicPerfCue(base, IDS.shot, ComicPerfCueSchema.parse({ listenerReaction: { ...reaction, listenerLayerId: IDS.layerChar, mode: 'omit' } }))).toThrow();
  expect(() => rehearseComicPerfCue(ProjectSchema.parse({ ...base, shots: base.shots.map(row => ({ ...row, layers: row.layers.map(layer => layer.id === listener ? { ...layer, locked: true } : layer) })) }), IDS.shot,
    ComicPerfCueSchema.parse({ listenerReaction: { ...reaction, mode: 'omit' } }))).toThrow();

  editorProjectStore.open('listener-trial.pandastage', base);
  const before = editorProjectStore.getSnapshot()!, host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), sessionId = randomUUID();
  const session = { sessionId, projectId: base.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const seen: Project[] = [];
  const receipts: Record<string, unknown>[] = [];
  let task: Promise<void> | undefined;
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { seen.push(model); return true; });
    if (!result.ok) throw Error(result.message);
    receipts.push(result.data);
    return result.data;
  };
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    for (const changed of [{ knowledge: 'saw' as const }, { eventId: randomUUID() }, { dialogueId: randomUUID() }, { listenerLayerId: IDS.layerChar }]) {
      await expect(run({ kind: 'start', goal: '不同授权', shotIds: [shot.id], expectedRevision: before.revision,
        variants: (['delay-two', 'omit'] as const).map((mode, index) => ({ label: String(index), operations: [{
          name: 'shot.comic-cue', shotId: shot.id, input: { listenerReaction: { ...reaction, knowledge: 'heard', mode, ...(index ? changed : {}) } },
        }] })) })).rejects.toThrow('同组听者试演');
    }
    await expect(run({ kind: 'start', goal: '双方省略知情标记', shotIds: [shot.id], expectedRevision: before.revision,
      variants: (['delay-two', 'omit'] as const).map(mode => ({ label: mode, operations: [{
        name: 'shot.comic-cue', shotId: shot.id, input: { listenerReaction: { ...reaction, mode } },
      }] })) })).rejects.toThrow('同组听者试演');
    const legacy = await run({ kind: 'start', goal: '独立旧反应试演', shotIds: [shot.id], expectedRevision: before.revision,
      variants: [{ label: '略去', operations: [{ name: 'shot.comic-cue', shotId: shot.id,
        input: { listenerReaction: { ...reaction, mode: 'omit' } } }] }],
    });
    expect(legacy.comicListenerTrial).toMatchObject({ channel: 'reaction', selection: reaction });
    expect((legacy.comicListenerTrial as { selection: Record<string, unknown> }).selection).not.toHaveProperty('knowledge');
    expect(legacy.candidates).toHaveLength(2);
    const legacyCandidate = (legacy.candidates as { id: string; version: number; changed: number }[]).find(row => row.changed > 0)!;
    const legacyPreview = await run({ kind: 'preview', setId: String(legacy.setId), candidateId: legacyCandidate.id, shotId: shot.id,
      currentCandidate: { revision: before.revision, version: legacyCandidate.version } });
    expect(legacyPreview.status).toBe('previewed');
    expect(seen.at(-1)!.shots[0]).toEqual(plan('omit').shots[0]);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await run({ kind: 'release', setId: String(legacy.setId) });
    receipts.length = 0;
    await act(() => root.render(createElement(ComicBeatControls, { shot: before.project.shots[0]!, characters: base.characters,
      revision: before.revision, blocked: false, dispatch, release: async id => { await run({ kind: 'release', setId: id }); } })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('触发对白原声', dialogueId); select('作者知情标记', 'heard'); select('独立听者动作', event.id);
    const button = [...host.querySelectorAll('button')].find(node => node.textContent === '匿名比较三版')!;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); await task; });
    const rows = [...host.querySelectorAll('span')].filter(node => /^方案 [123]$/u.test(node.textContent ?? '')).map(node => node.parentElement!);
    expect(rows).toHaveLength(3);
    expect(host.querySelector('[data-testid="comic-listener-authorization"]')?.textContent).toContain('已听见');
    expect(receipts.at(-1)?.comicListenerTrial).toMatchObject({ channel: 'reaction',
      selection: { ...reaction, knowledge: 'heard' } });
    expect(receipts.at(-1)?.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ comicListenerTrial: expect.objectContaining({ mode: 'original' }) })]));
    let delayedRow: HTMLElement | undefined;
    for (const row of rows) {
      await act(async () => { [...row.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
      if (seen.at(-1)?.shots[0]?.timelineEvents.some(item => item.id === event.id && item.startMs === 583)) delayedRow = row;
    }
    expect(seen.map(model => model.shots[0])).toEqual(expect.arrayContaining([shot, plan('delay-two').shots[0], plan('omit').shots[0]]));
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(delayedRow).toBeDefined();
    const groupReceipt = receipts.find(row => Array.isArray(row.candidates))!;
    const delayedPreview = receipts.find(row => row.status === 'previewed' &&
      (row.comicListenerTrial as { mode: string } | undefined)?.mode === 'delay-two')!;
    const prepared = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(),
      appVersion: 'test', deadlineMs: Date.now() + 5000, prepareRehearsalConfirmation: true,
      command: { name: 'rehearsal', session, action: { kind: 'confirm', setId: groupReceipt.setId,
        candidateId: delayedPreview.candidateId, expectedRevision: before.revision } },
    }), () => false);
    if (!prepared.ok) throw Error(prepared.message);
    expect(prepared.data.status).toBe('confirmation-draft-ready');
    expect(RehearsalDraftSchema.parse(prepared.data.retainedDraft).comicListenerTrial).toMatchObject({
      mode: 'delay-two', authorization: { channel: 'reaction', selection: { ...reaction, knowledge: 'heard' } },
    });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await act(async () => { [...delayedRow!.querySelectorAll('button')].find(node => node.textContent === '采纳此版')!.click(); await task; });
    const adopted = editorProjectStore.getSnapshot()!.project;
    expect(receipts.find(row => row.status === 'confirmed')?.comicListenerTrial).toMatchObject({
      mode: 'delay-two', authorization: { channel: 'reaction', selection: { ...reaction, knowledge: 'heard' } },
    });
    expect(adopted.shots[0]).toEqual(plan('delay-two').shots[0]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(base.shots);
    editorProjectStore.open('listener-trial.pandastage', ProjectSchema.parse(JSON.parse(JSON.stringify(adopted))));
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toEqual(plan('delay-two').shots[0]);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('auditions only a listener’s owned temporary composite expression pair, protecting the original face and other channels', () => {
  const base = buildProject(), listener = randomUUID(), dialogueId = randomUUID(), audio = randomUUID(), clip = randomUUID();
  const source = ProjectSchema.parse({ ...base, characters: base.characters.map(row => ({ ...row, mode: 'composite',
    bodyAssetId: IDS.assetBg, facePlacement: { offsetX: 0, offsetY: 0, scale: 1 } })),
  assets: [...base.assets, { id: audio, kind: 'audio', name: '原声', relativePath: 'assets/speech.wav', mimeType: 'audio/wav', durationMs: 1000 }],
  shots: base.shots.map(shot => ({ ...shot, layers: [...shot.layers, { ...shot.layers.find(layer => layer.id === IDS.layerChar)!, id: listener, name: '听者' }],
    dialogues: [{ id: dialogueId, text: '先露线索', startMs: 500, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
      voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clip }],
    audioClips: [{ id: clip, role: 'dialogue', assetId: audio, startMs: 500, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 }] })) });
  const authored = rehearseComicPerfCue(source, IDS.shot, { cue: { dialogueId, token: '线索', offsetFrames: 0, durationFrames: 6 },
    target: { kind: 'expression', layerId: listener, expressionId: IDS.expressionAngry, mouth: 'keep' } });
  const pair = authored.shots[0]!.timelineEvents;
  const begin = pair.find(event => event.type === 'expression' && event.comicCue)!;
  const plan = (candidate: Project, mode: 'delay-two' | 'omit') => rehearseComicPerfCue(candidate, IDS.shot, ComicPerfCueSchema.parse({
    listenerReaction: { dialogueId, listenerLayerId: listener, eventId: begin.id, mode },
  }));
  const omitted = plan(authored, 'omit');
  expect(omitted.shots[0]).toEqual(source.shots[0]);
  const delayed = plan(authored, 'delay-two').shots[0]!;
  expect(delayed.timelineEvents.map(event => [event.id, event.startMs])).toEqual(pair.map((event, index) => [event.id, index === 0 ? 583 : 833]));
  expect({ ...delayed, timelineEvents: [] }).toEqual(source.shots[0]);
  const stale = ProjectSchema.parse({ ...authored, shots: authored.shots.map(shot => ({ ...shot,
    timelineEvents: shot.timelineEvents.map(event => event.id === begin.id && event.type === 'expression' ? { ...event, expressionId: IDS.expressionNormal } : event) })) });
  expect(() => plan(stale, 'omit')).toThrow(/改变/u);
  const occurrenceId = randomUUID();
  const bound = ProjectSchema.parse({ ...authored, editorialSequences: [{ id: randomUUID(), name: '成片',
    occurrences: [{ id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 3000 }],
    reveals: [{ id: randomUUID(), name: '明确知情', audienceTargetMs: 500,
      happens: { kind: 'frame', occurrenceId, shotId: IDS.shot, sourceTimeMs: 500 },
      knowledge: [{ kind: 'character', characterId: IDS.character, state: 'heard',
        at: { kind: 'driver', occurrenceId, shotId: IDS.shot, driver: { kind: 'event', id: begin.id, edge: 'start' } } }],
      evidence: [], reactions: [] }],
  }] });
  expect(() => plan(bound, 'delay-two')).toThrow(/知情/u);
  expect(() => plan(bound, 'omit')).toThrow(/知情/u);

});

it('tries exactly the native authored impact offset without changing any picture or other audio', async () => {
  const base = buildProject();
  const cueId = randomUUID(), marker = randomUUID(), clipId = randomUUID(), other = randomUUID(), asset = randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: asset, name: 'Existing impact fixture', kind: 'audio',
    mimeType: 'audio/wav', durationMs: 400, relativePath: 'sound.wav', sha256: 'b'.repeat(64) }],
    shots: base.shots.map(shot => ({ ...shot, timelineMarkers: [{ id: marker, name: '撞击', timeMs: 800 }],
      audioClips: [{ id: clipId, name: '拳声', assetId: asset, startMs: 700, endMs: 950, offsetMs: 50, syncPointSourceMs: 150, volume: .8, role: 'sfx' },
        { id: other, name: '另一声', assetId: asset, startMs: 1000, endMs: 1150, offsetMs: 0, volume: .5, role: 'sfx' }],
      effectCues: [{ id: cueId, name: '撞击响点', driver: { kind: 'marker', id: marker }, lastDriverMs: 800, layerIds: [], eventIds: [], audioClipIds: [clipId], audioSyncOffsets: [{ clipId, offsetMs: 0 }] }] })),
  });
  const shot = project.shots[0]!;
  const build = (mode: 'early-three' | 'on-beat' | 'mute') => rehearseComicPerfCue(project, shot.id,
    ComicPerfCueSchema.parse({ soundTrial: { cueId, clipId, mode, takeId: null } })).shots[0]!;
  const early = build('early-three'), beat = build('on-beat'), muted = build('mute');
  expect(early.audioClips[0]).toMatchObject({ startMs: 575, endMs: 825, offsetMs: 50, syncPointSourceMs: 150, volume: .8 });
  expect(early.effectCues?.[0]?.audioSyncOffsets).toEqual([{ clipId, offsetMs: -125 }]);
  expect(beat.audioClips[0]).toEqual(shot.audioClips[0]);
  expect(muted.audioClips[0]).toEqual({ ...shot.audioClips[0], muted: true });
  for (const row of [early, beat, muted]) {
    expect(row.audioClips[1]).toEqual(shot.audioClips[1]);
    expect(row.timelineEvents).toEqual(shot.timelineEvents);
    expect(row.layers).toEqual(shot.layers);
    expect(row.dialogues).toEqual(shot.dialogues);
  }
  const clock = (row: Shot) => resolveCompositionAudioClips(project, row);
  expect(clock(early).find(row => row.id === clipId)).toMatchObject({ startMs: 575, endMs: 825, offsetMs: 50, volume: .8 });
  expect(clock(muted).find(row => row.id === clipId)).toMatchObject({ volume: 0 });
  expect(clock(muted).find(row => row.id === other)).toMatchObject({ startMs: 1000, endMs: 1150, volume: .5 });
  expect(project.shots[0]).toEqual(shot);
  const locked = ProjectSchema.parse({ ...project, shots: [{ ...shot, effectCues: [{ ...shot.effectCues![0], lockedAudioClipIds: [clipId] }] }] });
  expect(() => rehearseComicPerfCue(locked, shot.id, ComicPerfCueSchema.parse({ soundTrial: { cueId, clipId, mode: 'mute', takeId: null } }))).toThrow();
  const missing = ProjectSchema.parse({ ...project, shots: [{ ...shot, audioClips: shot.audioClips.map(row => row.id === clipId ? { ...row, syncPointSourceMs: undefined } : row) }] });
  expect(() => rehearseComicPerfCue(missing, shot.id, ComicPerfCueSchema.parse({ soundTrial: { cueId, clipId, mode: 'on-beat', takeId: null } }))).toThrow(/响点/u);

  const tooEarly = ProjectSchema.parse({ ...project, shots: [{ ...shot, timelineMarkers: [{ id: marker, name: '撞击', timeMs: 180 }],
    effectCues: [{ ...shot.effectCues![0], lastDriverMs: 180 }] }] });
  expect(() => rehearseComicPerfCue(tooEarly, shot.id, ComicPerfCueSchema.parse({ soundTrial: { cueId, clipId, mode: 'early-three', takeId: null } }))).toThrow(/前奏/u);

  const beatOutside = ProjectSchema.parse({ ...project, shots: [{ ...shot,
    timelineMarkers: [{ id: marker, name: '撞击', timeMs: 50 }],
    effectCues: [{ ...shot.effectCues![0], lastDriverMs: 50 }] }] });
  const outside = (mode: 'on-beat' | 'mute') => rehearseComicPerfCue(beatOutside, shot.id,
    ComicPerfCueSchema.parse({ soundTrial: { cueId, clipId, mode, takeId: null } })).shots[0]!;
  expect(() => outside('on-beat')).toThrow();
  expect(outside('mute')).toEqual({ ...beatOutside.shots[0],
    audioClips: [{ ...beatOutside.shots[0]!.audioClips[0], muted: true }, beatOutside.shots[0]!.audioClips[1]] });

  editorProjectStore.open('sound-trial.pandastage', project);
  const before = editorProjectStore.getSnapshot()!, host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), sessionId = randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const seen: Project[] = []; let latestSet = ''; let latestCandidate = ''; let task: Promise<void> | undefined;
  let previewGeneration: number | undefined; let generation = 0;
  let previewReceipt: number | undefined;
  const readPreviewGeneration = () => previewGeneration;
  const preview = (model: Project) => {
    if (previewGeneration !== undefined) return false;
    previewGeneration = ++generation; seen.push(model); return true;
  };
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), preview, undefined, undefined, undefined, undefined, undefined, readPreviewGeneration,
    () => { previewGeneration = undefined; });
    if (!result.ok) throw Error(result.message);
    if (action.kind === 'start') latestSet = String(result.data.setId);
    if (action.kind === 'preview') {
      latestCandidate = action.candidateId;
      previewReceipt = Number(result.data.previewGeneration);
    }
    return result.data;
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(ComicBeatControls, { shot, project, revision: before.revision,
      blocked: false, dispatch: work => { task = work(run); }, release: async id => { await run({ kind: 'release', setId: id }); } })));
    const select = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('已绑定的动作音效'))!.querySelector('select')!;
    act(() => { select.value = cueId + ':' + clipId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const start = [...host.querySelectorAll('button')].find(node => node.textContent === '试听三个响点方案')!;
    expect(start.disabled).toBe(false);
    await act(async () => { start.click(); await task; });
    for (const label of ['提前三帧', '正拍', '仅该音效静音']) {
      const row = [...host.querySelectorAll('span')].find(node => node.textContent === label)!.parentElement!;
      expect(row.textContent).not.toContain('采纳');
      // The product player must be closed before switching audition versions.
      previewGeneration = undefined;
      await act(async () => { row.querySelector('button')!.click(); await task; });
    }
    expect(seen.map(model => model.shots[0])).toEqual([early, beat, muted]);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    // Even a direct Agent request cannot write a 07A audition.
    const attempt = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action: { kind: 'confirm', setId: latestSet,
        candidateId: latestCandidate, expectedRevision: before.revision } } }), () => false);
    expect(attempt.ok).toBe(false);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await expect(run({ kind: 'release', setId: latestSet })).rejects.toThrow(/关闭本组/u);
    expect(previewGeneration).toBe(3);
    await expect(run({ kind: 'preview', setId: latestSet, candidateId: latestCandidate, shotId: shot.id,
      currentCandidate: { revision: before.revision, version: 1 } })).rejects.toThrow(/关闭当前/u);
    expect(seen).toHaveLength(3);
    expect(previewReceipt).toBe(3);
    const close = { kind: 'close-preview' as const, setId: latestSet, previewGeneration: 3, expectedRevision: before.revision };
    await expect(run({ ...close, previewGeneration: 2 })).rejects.toThrow();
    expect(previewGeneration).toBe(3);
    expect(await run(close)).toMatchObject({ status: 'preview-closed' });
    expect(previewGeneration).toBeUndefined();
    expect(await run(close)).toMatchObject({ status: 'preview-closed' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    // Explicitly closing this player permits release even if a different player opened subsequently.
    previewGeneration = ++generation;
    await expect(run(close)).rejects.toThrow();
    expect(previewGeneration).toBe(4);
    await act(async () => { [...host.querySelectorAll('button')].find(node => node.textContent === '保留原版／结束试演')!.click(); await task; });
    expect(previewGeneration).toBe(4);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }

});

it('compares author-marked independent pupil gaze and neutral two-frame pause on the same native recording and camera', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const fixture = buildBoneFixture(), [eye, head, other] = fixture.partIds;
  const dialogueId = randomUUID(), assetId = randomUUID(), clipId = randomUUID();
  const project = ProjectSchema.parse({ ...fixture.project,
    characters: fixture.project.characters.map(row => row.id === fixture.characterId ? { ...row, headMotionBinding: { partIds: [head] } } : row),
    assets: [...fixture.project.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: fixture.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
      dialogues: [{ id: dialogueId, text: '先看这边', startMs: 500, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clipId }],
      audioClips: [{ id: clipId, role: 'dialogue', assetId, startMs: 500, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 }],
    })),
  });
  const shot = project.shots[0]!, input = { dialogueId, listenerLayerId: fixture.layerId, targetLayerId: IDS.layerAsset,
    originPartId: head!, eyePartId: eye!, knowledge: 'heard' as const, holdFrames: 4, travel: 6 };
  expect(ComicPerfCueSchema.safeParse({ listenerGaze: { ...input, knowledge: undefined, mode: 'immediate' } }).success).toBe(false);
  const trial = (mode: 'immediate' | 'pause-two') => rehearseComicPerfCue(project, shot.id, { listenerGaze: { ...input, mode } });
  const immediate = trial('immediate'), paused = trial('pause-two');
  expect(() => rehearseComicPerfCue(project, shot.id, { listenerGaze: { ...input, holdFrames: 24, mode: 'pause-two' } })).toThrow(/保护范围/u);
  const locked = ProjectSchema.parse({ ...project, shots: project.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === fixture.layerId ? { ...layer, locked: true } : layer),
  })) });
  expect(() => rehearseComicPerfCue(locked, shot.id, { listenerGaze: { ...input, mode: 'immediate' } })).toThrow();
  const tracks = (value: Project) => value.shots[0]!.layers.find(row => row.id === fixture.layerId)?.shotMotion?.tracks ?? [];
  const keys = (value: Project) => tracks(value).find(row => row.target.kind === 'character-part' &&
    row.target.partId === eye && row.property === 'transform.offsetX')!.keys;
  expect(keys(immediate).find(key => key.timeMs === 500)?.value).toBeGreaterThan(0);
  expect(keys(paused).find(key => key.timeMs === 542)?.value).toBe(0);
  expect(keys(paused).find(key => key.timeMs === 583)?.value).toBeGreaterThan(0);
  for (const model of [immediate, paused]) {
    expect(model.shots[0]!.camera).toEqual(shot.camera);
    expect(model.shots[0]!.dialogues).toEqual(shot.dialogues);
    expect(model.shots[0]!.audioClips).toEqual(shot.audioClips);
    expect(model.shots[0]!.layers.filter(row => row.id !== fixture.layerId)).toEqual(shot.layers.filter(row => row.id !== fixture.layerId));
    expect(tracks(model).some(row => row.target.kind === 'character-part' && [head, other].includes(row.target.partId))).toBe(false);
  }
  const fallback = rehearseComicPerfCue(project, shot.id, { listenerGaze: { ...input, eyePartId: undefined, mode: 'immediate' } });
  expect(tracks(fallback).some(row => row.target.kind === 'character-part' && row.target.partId === head)).toBe(true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), sessionId = randomUUID();
  editorProjectStore.open('listener-gaze-trial.pandastage', project);
  const before = editorProjectStore.getSnapshot()!;
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const seen: Project[] = [];
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { seen.push(model); return true; });
    if (!response.ok) throw Error(response.message);
    return response.data;
  };
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await expect(run({ kind: 'start', goal: '授权错配', shotIds: [shot.id], expectedRevision: before.revision,
      variants: (['immediate', 'pause-two'] as const).map((mode, i) => ({ label: String(i), operations: [{
        name: 'shot.comic-cue', shotId: shot.id, input: { listenerGaze: { ...input, mode, knowledge: i ? 'saw' : 'heard' } },
      }] })) })).rejects.toThrow('同组听者试演');
    await act(() => root.render(createElement(ComicBeatControls, { shot, project, characters: project.characters, revision: before.revision,
      blocked: false, dispatch, release: async id => { await run({ kind: 'release', setId: id }); } })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('触发对白原声', dialogueId); select('听者', fixture.layerId); select('目光目标', IDS.layerAsset);
    select('头部参考', head!); select('独立眼睛', eye!);
    const button = [...host.querySelectorAll('button')].find(node => node.textContent === '匿名比较三版')!;
    expect(button.disabled).toBe(true);
    select('作者知情标记', 'heard');
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); await task; });
    const rows = [...host.querySelectorAll('span')].filter(node => /^方案 [123]$/u.test(node.textContent ?? '')).map(node => node.parentElement!);
    expect(rows).toHaveLength(3);
    expect(host.querySelector('[data-testid="comic-listener-authorization"]')?.textContent).toContain('已听见');
    let pauseRow: HTMLElement | undefined;
    for (const row of rows) {
      await act(async () => { [...row.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
      const model = seen.at(-1)!;
      if (tracks(model).length && keys(model).some(key => key.timeMs === 583 && key.value > 0) && !keys(model).some(key => key.timeMs === 500 && key.value > 0)) pauseRow = row;
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(pauseRow).toBeDefined();
    await act(async () => { [...pauseRow!.querySelectorAll('button')].find(node => node.textContent === '采纳此版')!.click(); await task; });
    const adopted = editorProjectStore.getSnapshot()!.project;
    expect(adopted.shots[0]!.audioClips).toEqual(shot.audioClips);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(adopted))).shots[0]).toEqual(adopted.shots[0]);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('uses explicitly authored action and SFX anchors for independent listener channels without changing speech, camera or sound', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const fixture = buildBoneFixture(), [eye, head] = fixture.partIds;
  const triggerId = randomUUID(), dialogueId = randomUUID(), assetId = randomUUID(), clipId = randomUUID(), sfxId = randomUUID();
  const occurrenceId = randomUUID(), sequenceId = randomUUID();
  const project = ProjectSchema.parse({ ...fixture.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '实际完整出场', occurrences: [{
      id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: fixture.project.shots[0]!.durationMs,
    }] }],
    characters: fixture.project.characters.map(row => row.id === fixture.characterId ? { ...row, headMotionBinding: { partIds: [head] } } : row),
    assets: [...fixture.project.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: fixture.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
      timelineEvents: [{ id: triggerId, layerId: IDS.layerAsset, type: 'move', startMs: 500, endMs: 625, from: { x: 1300, y: 450 }, to: { x: 1250, y: 450 } }],
      dialogues: [{ id: dialogueId, text: '原对白', startMs: 400, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clipId }],
      audioClips: [{ id: clipId, role: 'dialogue', assetId, startMs: 400, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 },
        { id: sfxId, role: 'sfx', assetId, startMs: 450, endMs: 700, name: '拟音', offsetMs: 0, volume: 1, syncPointSourceMs: 100 }],
    })),
  });
  const shot = project.shots[0]!;
  const selection = { listenerLayerId: fixture.layerId, targetLayerId: IDS.layerAsset,
    originPartId: head!, eyePartId: eye!, knowledge: 'heard', holdFrames: 4, travel: 6 };
  const trial = (trigger: Record<string, unknown>, mode: string, model = project) => rehearseComicPerfCue(model, shot.id,
    ComicPerfCueSchema.parse({ listenerGaze: { ...selection, eventTrigger: trigger, mode } }));
  const immediate = trial({ kind: 'action', eventId: triggerId }, 'immediate');
  const delayed = trial({ kind: 'sfx', clipId: sfxId, anchor: 'sync-point' }, 'pause-two');
  const x = (value: Project) => value.shots[0]!.layers.find(row => row.id === fixture.layerId)?.shotMotion?.tracks.find(row =>
    row.target.kind === 'character-part' && row.target.partId === eye && row.property === 'transform.offsetX')!.keys;
  expect(x(immediate)?.find(row => row.timeMs === 500)?.value).toBeGreaterThan(0);
  expect(x(delayed)?.find(row => row.timeMs === 625)?.value).toBe(0); // 550 ms snaps to F14 (583 ms), two-frame delay begins F16 (667 ms)
  expect(x(delayed)?.find(row => row.timeMs === 667)?.value).toBeGreaterThan(0);
  const withRate = (patch: Partial<NonNullable<Project['editorialSequences']>[number]['occurrences'][number]>) =>
    ProjectSchema.parse({ ...project, editorialSequences: project.editorialSequences!.map(sequence => ({
      ...sequence, occurrences: sequence.occurrences.map(row => ({ ...row, ...patch })),
    })) });
  const explicit = withRate({ rate: 1 });
  expect(project.editorialSequences![0]!.occurrences[0]!.rate).toBeUndefined();
  expect(x(trial({ kind: 'action', eventId: triggerId }, 'immediate', explicit))).toEqual(x(immediate));
  expect(x(trial({ kind: 'sfx', clipId: sfxId, anchor: 'sync-point' }, 'pause-two', explicit))).toEqual(x(delayed));
  const sequence = project.editorialSequences![0]!, occurrence = sequence.occurrences[0]!;
  const anotherTake = randomUUID(), activeTake = randomUUID();
  const blocked = [
    withRate({ rate: 2 }), withRate({ reverse: true }), withRate({ sourceInMs: 42 }),
    withRate({ sourceOutMs: shot.durationMs - 42 }),
    ProjectSchema.parse({ ...project, editorialSequences: [{ ...sequence, occurrences: [occurrence, { ...occurrence, id: randomUUID() }] }] }),
    ProjectSchema.parse({ ...project, editorialSequences: [sequence, { ...sequence, id: randomUUID(), name: '另一部成片', occurrences: [{ ...occurrence, id: randomUUID() }] }] }),
    ProjectSchema.parse({ ...project, shotTakes: [{ shotId: shot.id, activeId: activeTake, takes: [
      { id: activeTake, name: '当前', overrides: [] }, { id: anotherTake, name: '另版', overrides: [] },
    ] }] }),
  ];
  for (const unsafe of blocked) {
    const before = JSON.stringify(unsafe);
    expect(() => trial({ kind: 'action', eventId: triggerId }, 'immediate', unsafe)).toThrow(/共用或变速裁切/u);
    expect(() => trial({ kind: 'sfx', clipId: sfxId, anchor: 'sync-point' }, 'pause-two', unsafe)).toThrow(/共用或变速裁切/u);
    expect(JSON.stringify(unsafe)).toBe(before);
  }
  for (const value of [immediate, delayed]) {
    expect(value.shots[0]!.audioClips).toEqual(shot.audioClips);
    expect(value.shots[0]!.dialogues).toEqual(shot.dialogues);
    expect(value.shots[0]!.camera).toEqual(shot.camera);
    expect(value.shots[0]!.timelineEvents).toEqual(shot.timelineEvents);
    expect(value.shots[0]!.layers.filter(layer => layer.id !== fixture.layerId)).toEqual(shot.layers.filter(layer => layer.id !== fixture.layerId));
  }
  const handEdited = ProjectSchema.parse({ ...project, shots: project.shots.map(row => ({ ...row, timelineEvents: [
    ...row.timelineEvents, { id: randomUUID(), layerId: fixture.layerId, type: 'move',
      startMs: 500, endMs: 750, from: { x: 650, y: 450 }, to: { x: 660, y: 450 } },
  ] })) });
  const untouched = JSON.stringify(handEdited);
  expect(() => trial({ kind: 'action', eventId: triggerId }, 'immediate', handEdited)).toThrow(/保护范围/u);
  expect(JSON.stringify(handEdited)).toBe(untouched);
  expect(() => trial({ kind: 'sfx', clipId, anchor: 'clip-start' }, 'immediate')).toThrow();
  expect(() => trial({ kind: 'action', eventId: randomUUID() }, 'immediate')).toThrow();
  expect(ComicPerfCueSchema.safeParse({ listenerGaze: { ...selection, dialogueId, eventTrigger: { kind: 'action', eventId: triggerId }, mode: 'immediate' } }).success).toBe(false);
});

it('compares an explicit lead before the selected dialogue end for only the named occurrence, previews and adopts native expression keys', async () => {
  const { source, listener, dialogueId, authored } = listenerEndLeadFixture();
  const shot = source.shots[0]!;
  editorProjectStore.open('listener-before-end.pandastage', source);
  const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
  const session = { sessionId, projectId: source.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host), seen: Project[] = [];
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { seen.push(model); return true; });
    if (!response.ok) throw Error(response.message);
    return response.data;
  };
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(ComicBeatControls, { shot, project: source, characters: source.characters, revision: before.revision,
      blocked: false, dispatch, release: async id => { await run({ kind: 'release', setId: id }); } })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('触发对白原声', dialogueId); select('作者知情标记', 'heard');
    select('表情听者', listener); select('听者表情', IDS.expressionAngry);
    const lead = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('句尾提前帧数'))!.querySelector('input')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(lead, '8');
      lead.dispatchEvent(new Event('input', { bubbles: true })); });
    const start = [...host.querySelectorAll('button')].find(node => node.textContent === '匿名比较三版')!;
    expect(start.disabled).toBe(false);
    await act(async () => { start.click(); await task; });
    const rows = [...host.querySelectorAll('span')].filter(node => /^方案 [123]$/u.test(node.textContent ?? '')).map(node => node.parentElement!);
    expect(rows).toHaveLength(3);
    let chosen: HTMLElement | undefined;
    for (const row of rows) {
      await act(async () => { [...row.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
      if (seen.at(-1)?.shots[0]!.timelineEvents.some(event => event.layerId === listener && event.startMs === 667)) chosen = row;
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(chosen).toBeDefined();
    await act(async () => { [...chosen!.querySelectorAll('button')].find(node => node.textContent === '采纳此版')!.click(); await task; });
    const accepted = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(accepted.timelineEvents.filter(row => row.layerId === listener)).toEqual([expect.objectContaining({ startMs: 667, type: 'expression', expressionId: IDS.expressionAngry }),
      expect.objectContaining({ startMs: 833, type: 'expression', expressionId: IDS.expressionNormal })]);
    expect({ ...accepted, timelineEvents: [authored] }).toEqual(shot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(source.shots);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('creates immediate and delayed expression candidates from a named SFX anchor, previews and adopts only the selected listener channel', async () => {
  const base = buildProject(), listener = randomUUID(), dialogueId = randomUUID(), assetId = randomUUID(), clipId = randomUUID(), sfxId = randomUUID();
  const occurrenceId = randomUUID(), sequenceId = randomUUID();
  const source = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '实际完整出场', occurrences: [{
      id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: base.shots[0]!.durationMs,
    }],
  }], characters: base.characters.map(row => ({ ...row, mode: 'composite',
    bodyAssetId: IDS.assetBg, facePlacement: { offsetX: 0, offsetY: 0, scale: 1 } })),
    assets: [...base.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/speech.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: base.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] }, layers: [...shot.layers, { ...shot.layers.find(layer => layer.id === IDS.layerChar)!, id: listener, name: '听者' }],
      dialogues: [{ id: dialogueId, text: '原对白', startMs: 400, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clipId }],
      audioClips: [{ id: clipId, role: 'dialogue', assetId, startMs: 400, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 },
        { id: sfxId, role: 'sfx', assetId, startMs: 400, endMs: 700, syncPointSourceMs: 100, offsetMs: 0, volume: 1, name: '指定声' }]
    })) });
  const shot = source.shots[0]!, selection = { eventTrigger: { kind: 'sfx' as const, clipId: sfxId, anchor: 'sync-point' as const },
    listenerLayerId: listener, expressionId: IDS.expressionAngry, knowledge: 'heard' as const, holdFrames: 4 };
  const trial = (mode: 'immediate' | 'pause-two', model = source) => rehearseComicPerfCue(model, shot.id, { listenerExpression: { ...selection, mode } });
  expect(trial('immediate').shots[0]!.timelineEvents.map(row => row.startMs)).toEqual([500, 667]);
  expect(trial('pause-two').shots[0]!.timelineEvents.map(row => row.startMs)).toEqual([583, 750]);
  const occurrence = source.editorialSequences![0]!.occurrences[0]!;
  const explicit = ProjectSchema.parse({ ...source, editorialSequences: [{ ...source.editorialSequences![0]!, occurrences: [{ ...occurrence, rate: 1 }] }] });
  expect(occurrence.rate).toBeUndefined();
  expect(trial('pause-two', explicit).shots[0]!.timelineEvents.map(row => row.startMs)).toEqual(trial('pause-two').shots[0]!.timelineEvents.map(row => row.startMs));
  expect(() => rehearseComicPerfCue(source, shot.id, { listenerExpression: { ...selection, listenerLayerId: IDS.layerChar, mode: 'immediate' } })).toThrow(/口型|表演/u);
  expect(() => rehearseComicPerfCue(source, shot.id, { listenerExpression: { ...selection, expressionId: IDS.expressionNormal, mode: 'immediate' } })).toThrow(/不同/u);
  editorProjectStore.open('event-expression.pandastage', source);
  const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
  const session = { sessionId, projectId: source.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host), seen: Project[] = [];
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { seen.push(model); return true; });
    if (!response.ok) throw Error(response.message);
    return response.data;
  };
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await expect(run({ kind: 'start', goal: '触发错配', shotIds: [shot.id], expectedRevision: before.revision,
      variants: (['immediate', 'pause-two'] as const).map((mode, index) => ({ label: mode, operations: [{ name: 'shot.comic-cue', shotId: shot.id,
        input: { listenerExpression: { ...selection, eventTrigger: { ...selection.eventTrigger, anchor: index ? 'clip-start' : 'sync-point' }, mode } } }] })) })).rejects.toThrow(/同组听者试演/u);
    await act(() => root.render(createElement(ComicBeatControls, { shot, project: source, characters: source.characters, revision: before.revision,
      blocked: false, dispatch, release: async id => { await run({ kind: 'release', setId: id }); } })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    select('触发对白原声', 'sfx-sync:' + sfxId); select('作者知情标记', 'heard');
    select('表情听者', listener); select('听者表情', IDS.expressionAngry);
    const start = [...host.querySelectorAll('button')].find(node => node.textContent === '匿名比较三版')!;
    expect(start.disabled).toBe(false);
    await act(async () => { start.click(); await task; });
    const rows = [...host.querySelectorAll('span')].filter(node => /^方案 [123]$/u.test(node.textContent ?? '')).map(node => node.parentElement!);
    expect(rows).toHaveLength(3);
    let delayed: HTMLElement | undefined;
    for (const row of rows) {
      await act(async () => { [...row.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
      if (seen.at(-1)?.shots[0]!.timelineEvents.some(event => event.layerId === listener && event.startMs === 583)) delayed = row;
    }
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(delayed).toBeDefined();
    await act(async () => { [...delayed!.querySelectorAll('button')].find(node => node.textContent === '采纳此版')!.click(); await task; });
    const accepted = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(accepted.timelineEvents).toEqual([expect.objectContaining({ layerId: listener, startMs: 583, type: 'expression', expressionId: IDS.expressionAngry }),
      expect.objectContaining({ layerId: listener, startMs: 750, type: 'expression', expressionId: IDS.expressionNormal })]);
    expect({ ...accepted, timelineEvents: [] }).toEqual(shot);
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(source.editorialSequences);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(source.shots);
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(source.editorialSequences);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('does not manufacture a visible adaptive expression from an intentionally hidden or transparent native face Part', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const { CharacterMotionService } = await import('../../src/domain/services/CharacterMotionService');
  const fixture = buildBoneFixture(), facePart = fixture.partIds.at(-1)!;
  const normal = randomUUID(), angry = randomUUID(), trigger = randomUUID();
  const source = ProjectSchema.parse({ ...fixture.project,
    characters: fixture.project.characters.map(row => row.id === fixture.characterId ? { ...row,
      expressions: [{ id: normal, name: '平静', assetId: IDS.assetChar }, { id: angry, name: '皱脸', assetId: IDS.assetChar2 }],
      defaultExpressionId: normal,
      faceBinding: { targetPartId: facePart, replacePartIds: [], anchorRect: { x: 0, y: 0, width: 640, height: 640 },
        placement: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0, flipX: false } },
    } : row),
    shots: fixture.project.shots.map(shot => ({ ...shot, timelineEvents: [{ id: trigger, type: 'move', layerId: IDS.layerAsset,
      startMs: 500, endMs: 625, from: { x: 0, y: 0 }, to: { x: 10, y: 0 } }],
      layers: shot.layers.map(layer => layer.id === fixture.layerId ? { ...layer, source: { kind: 'character', characterId: fixture.characterId, expressionId: normal } } : layer),
    })) });
  const apply = (candidate: Project) => rehearseComicPerfCue(candidate, IDS.shot, { listenerExpression: {
    eventTrigger: { kind: 'action', eventId: trigger }, listenerLayerId: fixture.layerId, expressionId: angry,
    knowledge: 'saw', holdFrames: 4, mode: 'immediate',
  } });
  expect(apply(source).shots[0]!.timelineEvents).toEqual(expect.arrayContaining([expect.objectContaining({ layerId: fixture.layerId, type: 'expression', expressionId: angry })]));
  const motion = new CharacterMotionService(), target = { shotId: IDS.shot, layerId: fixture.layerId, partId: facePart, editScope: 'instance' as const };
  // Old authored appearance can predate the formal face binding. New edits
  // are correctly blocked for a bound face, so author in the original model.
  const unbound = ProjectSchema.parse({ ...source, characters: source.characters.map(row => row.id === fixture.characterId ? { ...row, faceBinding: undefined } : row) });
  const bind = (model: Project) => ProjectSchema.parse({ ...model, characters: source.characters });
  const hidden = bind(motion.editPartAppearance(unbound, { ...target, timeMs: 0, autoKey: false, appearance: { visible: false } }));
  expect(() => apply(hidden)).toThrow(/脸部|表情/u);
  const transparent = bind(motion.editPartAppearance(unbound, { ...target, timeMs: 0, autoKey: false, appearance: { opacity: 0 } }));
  expect(() => apply(transparent)).toThrow(/脸部|表情/u);
  // The native opacity can disappear in the middle of an otherwise visible hold.
  const held = bind(motion.editPartAppearance(unbound, { ...target, timeMs: 583, autoKey: true, appearance: { opacity: 0 } }));
  expect(() => apply(held)).toThrow(/脸部|表情/u);
  expect(hidden.shots[0]!.timelineEvents).toEqual(source.shots[0]!.timelineEvents);
  expect(transparent.shots[0]!.timelineEvents).toEqual(source.shots[0]!.timelineEvents);
});

it('plans ordered independent listeners at one exact SFX anchor without touching unparticipating actors or source sound', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const fixture = buildBoneFixture(), [eye, head, other] = fixture.partIds;
  const late = randomUUID(), silent = randomUUID(), sfxId = randomUUID(), assetId = randomUUID();
  const occurrenceId = randomUUID(), sequenceId = randomUUID();
  const initialProject = ProjectSchema.parse({ ...fixture.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '独立完整出场', occurrences: [{
      id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: fixture.project.shots[0]!.durationMs,
    }] }],
    characters: fixture.project.characters.map(row => row.id === fixture.characterId ? { ...row, headMotionBinding: { partIds: [head] } } : row),
    assets: [...fixture.project.assets, { id: assetId, kind: 'audio', name: '指定响点', relativePath: 'assets/event.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: fixture.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
      layers: [...shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
        ...[late, silent].map(id => ({ ...shot.layers.find(row => row.id === fixture.layerId)!, id, name: id }))],
      audioClips: [{ id: sfxId, role: 'sfx', assetId, startMs: 400, endMs: 700, name: '碰撞', syncPointSourceMs: 100, offsetMs: 0, volume: 1 }],
      timelineEvents: [{ id: randomUUID(), layerId: IDS.layerAsset, type: 'move', startMs: 500, endMs: 750,
        from: { x: 1300, y: 450 }, to: { x: 1300, y: 550 } }],
    })),
  });
  const authored = createCharacterPartAnimationClip(initialProject, IDS.shot, late);
  const handEditedTarget = { kind: 'character-part' as const, layerId: late, partId: other! };
  const manualTracks = upsertTargetKeyValues(upsertTargetKeyValues(authored.tracks, handEditedTarget, 542,
    { 'transform.rotationDeg': 15 }), handEditedTarget, 625, { 'transform.rotationDeg': 24 });
  const project = ProjectSchema.parse({ ...initialProject, shots: initialProject.shots.map(row => ({ ...row, layers: row.layers.map(layer =>
    layer.id === late ? { ...layer, shotMotion: { ...authored, tracks: manualTracks } } : layer) })) });
  const shot = project.shots[0]!, scope = { sequenceId, occurrenceId, takeId: null, sourceFps: 24 };
  const shared = { channel: 'gaze', targetLayerId: IDS.layerAsset, originPartId: head!, eyePartId: eye!, travel: 6, holdFrames: 4 };
  const first = { ...shared, listenerLayerId: fixture.layerId, knowledge: 'saw', offsetFrames: 0 };
  const second = { ...shared, listenerLayerId: late, knowledge: 'heard', offsetFrames: 3 };
  const third = { channel: 'none', listenerLayerId: silent, knowledge: 'unaware' };
  const plan = (members: unknown[], model = project, selectedScope = scope) => rehearseComicPerfCue(model, shot.id,
    ComicPerfCueSchema.parse({ listenerEnsemble: { scope: selectedScope, eventTrigger: { kind: 'sfx', clipId: sfxId, anchor: 'sync-point' }, members } }));
  const keys = (model: Project, layerId: string) => model.shots[0]!.layers.find(row => row.id === layerId)!.shotMotion?.tracks.find(row =>
    row.target.kind === 'character-part' && row.target.partId === eye && row.property === 'transform.offsetX')!.keys;
  const forward = plan([first, second, third]);
  const withParticle = (partId: string) => setParticleEmitter(project, shot.id, { emitter: {
    ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ff0000' }, space: 'world',
    startMs: 625, lifetimeMs: 1000, anchor: { layerId: late, target: { kind: 'part', partId } },
  } }).project;
  const movingEye = withParticle(eye!);
  const frozenEye = structuredClone(movingEye);
  expect(() => plan([first, second, third], movingEye)).toThrow(/粒子.*部件/);
  expect(movingEye).toEqual(frozenEye);
  expectRejectedEnsemble(movingEye, shot.id, [[first, second, third], [{ ...second, offsetFrames: 0 }, { ...first, offsetFrames: 3 }, third]]
    .map(members => ({ scope, eventTrigger: { kind: 'sfx', clipId: sfxId, anchor: 'sync-point' }, members })), /粒子.*部件/);
  const unrelated = withParticle(other!);
  const unrelatedCandidate = plan([first, second, third], unrelated);
  expect(unrelatedCandidate.shots[0]!.layers.find(row => row.particleEmitter)).toEqual(unrelated.shots[0]!.layers.find(row => row.particleEmitter));
  const reverse = plan([{ ...second, offsetFrames: 0 }, { ...first, offsetFrames: 3 }, third]);
  const declarations = [[first, second, third], [{ ...second, offsetFrames: 0 }, { ...first, offsetFrames: 3 }, third]].map(members =>
    ComicPerfCueSchema.parse({ listenerEnsemble: { scope, eventTrigger: { kind: 'sfx', clipId: sfxId, anchor: 'sync-point' }, members } }).listenerEnsemble!);
  expect(comicListenerEnsembleObservation(project, shot, declarations)).toEqual({ fromMs: 400, toMs: 833, targetMs: 750 });
  // Only an actual registered native cue plus source digest uses the bound
  // beat shortcut. The unbound SFX still plays in native complete context.
  const cueId = randomUUID(), markerId = randomUUID();
  const bound = ProjectSchema.parse({ ...project, assets: project.assets.map(row => row.id === assetId ? { ...row, sha256: 'a'.repeat(64) } : row),
    shots: [{ ...shot, timelineMarkers: [{ id: markerId, name: '碰撞', timeMs: 500 }],
      effectCues: [{ id: cueId, name: '碰撞', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
        layerIds: [], eventIds: [], audioClipIds: [sfxId] }] }] });
  expect(comicListenerEnsembleObservation(bound, bound.shots[0]!, declarations)).toEqual({ fromMs: 400, toMs: 833, targetMs: 750,
    beat: { cueId, clipId: sfxId } });

  expect(keys(forward, fixture.layerId)?.find(row => row.timeMs === 500)?.value).toBeGreaterThan(0);
  expect(keys(forward, late)?.find(row => row.timeMs === 583)?.value).toBe(0);
  expect(keys(forward, late)?.find(row => row.timeMs === 625)?.value).toBeGreaterThan(0);
  expect(keys(reverse, late)?.find(row => row.timeMs === 500)?.value).toBeGreaterThan(0);
  expect(keys(reverse, fixture.layerId)?.find(row => row.timeMs === 625)?.value).toBeGreaterThan(0);
  for (const candidate of [forward, reverse]) {
    expect(candidate.shots[0]!.audioClips).toEqual(shot.audioClips);
    expect(candidate.shots[0]!.timelineEvents).toEqual(shot.timelineEvents);
    expect(candidate.shots[0]!.layers.filter(row => ![fixture.layerId, late].includes(row.id))).toEqual(
      shot.layers.filter(row => ![fixture.layerId, late].includes(row.id)));
    expect(candidate.editorialSequences).toEqual(project.editorialSequences);
  }
  expect(() => plan([first, { ...second, listenerLayerId: fixture.layerId }])).toThrow();
  expect(() => plan([first, second], project, { ...scope, occurrenceId: randomUUID() })).toThrow();
  expect(() => plan([first, { ...second, targetLayerId: randomUUID() }, third])).toThrow();
  const repeated = ProjectSchema.parse({ ...project, editorialSequences: [{ ...project.editorialSequences![0]!,
    occurrences: [project.editorialSequences![0]!.occurrences[0]!, {
      ...project.editorialSequences![0]!.occurrences[0]!, id: randomUUID(),
    }] }] });
  expect(() => plan([first, second, third], repeated)).toThrow(/共用或变速裁切/u);
  const protectedMember = ProjectSchema.parse({ ...project, shots: [{ ...shot, layers: shot.layers.map(row =>
    row.id === late ? { ...row, locked: true } : row) }] });
  const beforeRejected = JSON.stringify(protectedMember);
  expect(() => plan([first, second, third], protectedMember)).toThrow();
  expect(JSON.stringify(protectedMember)).toBe(beforeRejected);
  // Real Command + GUI entry. Neither opening the group nor preview writes the
  // source; one confirmation is one native History transaction.
  editorProjectStore.open('ensemble-release.pandastage', project);
  const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const previews: Project[] = [], receipts: Record<string, unknown>[] = [];
  const run: Parameters<Parameters<Parameters<typeof ComicBeatControls>[0]['dispatch']>[0]>[0] = async action => {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), model => { previews.push(model); return true; });
    if (!result.ok) throw Error(result.message);
    receipts.push(result.data);
    return result.data;
  };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  let task: Promise<void> | undefined;
  const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(run); };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const beat = { scope, eventTrigger: { kind: 'sfx' as const, clipId: sfxId, anchor: 'sync-point' as const } };
    const start = (alternative: unknown[], baseline: unknown[] = [first, second, third]) => run({ kind: 'start', goal: '同一锚点不同反应先后', shotIds: [shot.id], expectedRevision: before.revision,
      variants: [baseline, alternative].map((members, index) => ({ label: String(index + 1), operations: [
        { name: 'shot.comic-cue', shotId: shot.id, input: ComicPerfCueSchema.parse({ listenerEnsemble: { ...beat, members } }) },
      ] })) });
    await expect(start([first, second, third])).rejects.toThrow(/同组/u);
    await expect(start([third, first, second])).rejects.toThrow(/同组/u);
    const simultaneous = { ...second, offsetFrames: 0 };
    await expect(start([simultaneous, first, third], [first, simultaneous, third])).rejects.toThrow(/同组/u);
    await expect(start([{ ...second, offsetFrames: 0, knowledge: 'misread' }, { ...first, offsetFrames: 3 }, third])).rejects.toThrow(/同组/u);
    const orderSet = await start([{ ...second, offsetFrames: 0 }, { ...first, offsetFrames: 3 }, third]);
    expect(orderSet.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ comicListenerEnsemble: expect.objectContaining({ members: expect.arrayContaining([
        expect.objectContaining({ listenerLayerId: late, offsetFrames: 0 }),
      ]) }) }),
    ]));
    const setId = String(orderSet.setId);
    const parents = (orderSet.candidates as Array<{ id: string; version: number; changed: number }>).filter(row => row.changed);
    await run({ kind: 'preview', setId, candidateId: parents[1]!.id, shotId: shot.id, currentCandidate: {
      revision: before.revision, version: parents[1]!.version } });
    const localRequest = { kind: 'comic-listener-local', setId, expectedRevision: before.revision,
      candidateId: parents[1]!.id, candidateVersion: parents[1]!.version, listenerLayerId: late, channel: 'gaze' } as const;
    const requestLocal = (request = localRequest) => run(request as Parameters<typeof run>[0]);
    await expect(requestLocal({ ...localRequest, candidateVersion: 999 })).rejects.toThrow(/版本/u);
    await expect(requestLocal({ ...localRequest, listenerLayerId: silent })).rejects.toThrow(/通道/u);
    const local = (await requestLocal()).candidate as { id: string; version: number; comicListenerLocal: unknown };
    const orphan = (await requestLocal({ ...localRequest, candidateId: parents[0]!.id,
      candidateVersion: parents[0]!.version })).candidate as { id: string; version: number };
    await run({ kind: 'release', setId, candidateId: parents[0]!.id });
    await expect(run({ kind: 'preview', setId, candidateId: orphan.id, shotId: shot.id, currentCandidate: {
      revision: before.revision, version: orphan.version } })).rejects.toThrow(/版本/u);
    expect(local.comicListenerLocal).toMatchObject({ candidateId: parents[1]!.id, candidateVersion: parents[1]!.version,
      listenerLayerId: late, channel: 'gaze' });
    const adopt = () => run({ kind: 'confirm', setId, candidateId: local.id, expectedRevision: before.revision });
    await expect(adopt()).rejects.toThrow(/局部.*试听|局部.*预演/u);
    const observed = await run({ kind: 'observe', setId, shotId: shot.id, jobId: randomUUID(), expectedRevision: before.revision,
      candidateIds: [setId, local.id], candidateVersions: [{ id: setId, version: 1 }, { id: local.id, version: local.version }],
      continuous: { startFrame: 10, endFrame: 20, priorityFrames: [16], previewInitialPlayback: true }, output: { width: 640, height: 360 } });
    expect(observed.status).toBe('observation-ready');
    // Admission of a real render is not evidence of the candidate's actual
    // preview. The exact native preview must be launched before confirmation.
    await expect(adopt()).rejects.toThrow(/局部.*试听|局部.*预演/u);
    await expect(run({ kind: 'preview', setId, candidateId: local.id, shotId: shot.id, currentCandidate: {
      revision: before.revision, version: local.version + 1 } })).rejects.toThrow(/版本/u);
    await run({ kind: 'preview', setId, candidateId: local.id, shotId: shot.id, currentCandidate: {
      revision: before.revision, version: local.version } });
    const localView = previews.at(-1)!;
    expect(keys(localView, late)?.find(row => row.timeMs === 500)?.value).toBeGreaterThan(0);
    expect(localView.shots[0]!.layers.filter(row => row.id !== late)).toEqual(shot.layers.filter(row => row.id !== late));
    expect(localView.shots[0]!.audioClips).toEqual(shot.audioClips);
    const manual = (model: Project) => model.shots[0]!.layers.find(row => row.id === late)!.shotMotion?.tracks.filter(track =>
      track.target.kind === 'character-part' && track.target.partId === other);
    expect(manual(localView)).toEqual(manual(project));
    expect(manual(project)?.[0]?.keys.map(key => key.value)).toEqual([0, 15, 24]);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await expect(run({ kind: 'confirm', setId, candidateId: local.id, expectedRevision: before.revision,
      acceptPartialMedia: true })).rejects.toThrow(/局部/u);
    const prepared = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(),
      appVersion: 'test', deadlineMs: Date.now() + 5000, prepareRehearsalConfirmation: true,
      command: { name: 'rehearsal', session, action: { kind: 'confirm', setId, candidateId: local.id, expectedRevision: before.revision } },
    }), () => true);
    if (!prepared.ok) throw Error(prepared.message);
    expect(prepared.data.status).toBe('confirmation-draft-ready');
    expect(RehearsalDraftSchema.parse(prepared.data.retainedDraft).comicListenerLocal).toEqual(local.comicListenerLocal);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect((await adopt()).status).toBe('confirmed');
    expect(manual(editorProjectStore.getSnapshot()!.project)).toEqual(manual(project));
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.filter(row => row.id !== late)).toEqual(shot.layers.filter(row => row.id !== late));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true); expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
    expect(editorProjectStore.redo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.filter(row => row.id !== late)).toEqual(shot.layers.filter(row => row.id !== late));
    await expect(requestLocal()).rejects.toThrow(/变|版本|改动/u);
    await run({ kind: 'release', setId });
    // A fresh session for the existing GUI test, preserving its original revision.
    editorProjectStore.clear(); editorProjectStore.open('ensemble-release.pandastage', project);
    session.instanceId = editorProjectStore.getProjectInstanceId()!;
    const guiBefore = editorProjectStore.getSnapshot()!;
    const observationGroups: Array<ComicListenerObservationGroup | undefined> = [];
    const onObserveGroup = (group: ComicListenerObservationGroup | undefined) => observationGroups.push(group);
    await act(() => root.render(createElement(ComicBeatControls, { shot, project, revision: guiBefore.revision,
      blocked: false, dispatch, onObserveGroup, release: async id => { await run({ kind: 'release', setId: id }); } })));
    const select = (label: string, value: string) => {
      const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    const click = async (label: string) => {
      const node = [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
      expect(node.disabled).toBe(false);
      await act(async () => { node.click(); await task; });
    };
    select('触发对白原声', 'sfx-sync:' + sfxId);
    for (const [listener, knowledge] of [[fixture.layerId, 'saw'], [late, 'heard']]) {
      select('作者知情标记', knowledge!); select('听者', listener!); select('目光目标', IDS.layerAsset);
      select('头部参考', head!); select('独立眼睛', eye!);
      if (listener === late) {
        const field = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('反应偏移'))!.querySelector('input')!;
        act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '3');
          field.dispatchEvent(new Event('input', { bubbles: true })); });
      }
      await click('加入所选眼神／偏头');
    }
    select('作者知情标记', 'unaware'); select('不参与者', silent); await click('加入不参与者');
    await click('试演多人反应');
    const rows = receipts.at(-1)?.candidates as Array<{ id: string; comicListenerEnsemble?: { members: Record<string, unknown>[] } }>;
    expect(rows).toHaveLength(3);
    expect(rows[1]?.comicListenerEnsemble?.members.map(member => [member.listenerLayerId, member.offsetFrames, member.knowledge]))
      .toEqual([[fixture.layerId, 0, 'saw'], [late, 3, 'heard'], [silent, undefined, 'unaware']]);
    expect(observationGroups.at(-1)?.candidates.map(row => row.id)).toEqual([rows[1]!.id, rows[2]!.id]);
    const candidateRow = [...host.querySelectorAll('span')].find(node => node.textContent === '反向反应候选')!.parentElement!;
    await act(async () => { [...candidateRow.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
    expect(previews.at(-1)!.shots[0]!.audioClips).toEqual(shot.audioClips);
    expect(keys(previews.at(-1)!, late)?.find(key => key.timeMs === 500)?.value).toBeGreaterThan(0);
    await act(async () => { [...candidateRow.querySelectorAll('button')].find(node => node.textContent === '仅试演 ' + late + ' · 眼神 · 晚 0 帧')!.click(); await task; });
    const scoped = observationGroups.at(-1)!;
    expect(scoped.candidates).toHaveLength(1);
    expect(scoped.candidates[0]!.comicListenerLocal).toMatchObject({ candidateId: rows[2]!.id, listenerLayerId: late, channel: 'gaze' });
    const localRow = [...host.querySelectorAll('span')].find(node => node.textContent === late + ' · 局部眼神')!.parentElement!;
    const localAccept = [...localRow.querySelectorAll('button')].find(node => node.textContent === '采纳此版')!;
    expect(localAccept.disabled).toBe(true);
    // Same formal observation control submits the local candidate/version with
    // the shared full context; no unrelated preview is reused as permission.
    const observerHost = document.createElement('div'); document.body.append(observerHost);
    const observer = createRoot(observerHost);
    const submit = vi.fn(async action => {
      expect((await run(action)).status).toBe('observation-ready');
      return { ok: true as const, data: { status: 'completed', revision: guiBefore.revision, candidates: [], playbackAvailable: false } };
    });
    try {
      await act(() => observer.render(createElement(RehearsalObservationControls, {
        setId: scoped.setId, shotId: shot.id, revision: guiBefore.revision, session, candidates: scoped.candidates,
        currentFrame: 18, frameCount: 48, output: { width: 640, height: 360 }, submit,
        comicBeatComparison: { editorialSequenceId: sequenceId, editorialOccurrenceId: occurrenceId,
          startFrame: 9, endFrame: 19, priorityFrames: [18], previewInitialPlayback: true },
        editorialObservation: { id: sequenceId, label: '独立完整出场', frameCount: 48, fps: 24,
          reviewOccurrences: [{ id: occurrenceId, label: '独立', first: 0, last: 47 }] },
      })));
      await act(async () => [...observerHost.querySelectorAll('button')].find(node => node.textContent === '原版与候选共同节拍对照')!.click());
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({
        candidateIds: [scoped.setId, scoped.candidates[0]!.id],
        candidateVersions: [{ id: scoped.setId, version: 1 }, { id: scoped.candidates[0]!.id, version: scoped.candidates[0]!.version }],
        continuous: expect.objectContaining({ editorialOccurrenceId: occurrenceId, startFrame: 9, endFrame: 19 }),
      }));
    } finally { act(() => observer.unmount()); observerHost.remove(); }
    expect(localAccept.disabled).toBe(true);
    await act(async () => { [...localRow.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
    expect(previews.at(-1)!.shots[0]!.layers.filter(row => row.id !== late)).toEqual(shot.layers.filter(row => row.id !== late));
    expect(editorProjectStore.getSnapshot()).toBe(guiBefore);
    await act(async () => { localAccept.click(); await task; });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.filter(row => row.id !== late)).toEqual(shot.layers.filter(row => row.id !== late));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('keeps the native comic, ordinary and actor stance observation owners independently selectable without losing full/local jobs', async () => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const { createDirectorReceiptChecks } = await import('../../src/renderer/shell/directorReceiptChecks');
  const { useState, useSyncExternalStore } = await import('react');
  const fixture = buildBoneFixture(), [eye, head] = fixture.partIds;
  const late = randomUUID(), sfxId = randomUUID(), assetId = randomUUID();
  const project = ProjectSchema.parse({ ...fixture.project,
    characters: fixture.project.characters.map(row => row.id === fixture.characterId ? { ...row, headMotionBinding: { partIds: [head] } } : row),
    assets: [...fixture.project.assets, { id: assetId, kind: 'audio', name: '响点', relativePath: 'assets/event.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: fixture.project.shots.map(row => ({ ...row, camera: { mode: 'static', keys: [] },
      layers: [...row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
        { ...row.layers.find(layer => layer.id === fixture.layerId)!, id: late, name: '第二听者' }],
      audioClips: [{ id: sfxId, role: 'sfx', assetId, startMs: 400, endMs: 700, name: '撞击', syncPointSourceMs: 100, offsetMs: 0, volume: 1 }],
    })),
  });
  editorProjectStore.open('ensemble-workbench.pandastage', project);
  const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID(), instanceId = editorProjectStore.getProjectInstanceId()!;
  const receiptChecks = createDirectorReceiptChecks(instanceId);
  const requests: Record<string, unknown>[] = [], controls: Record<string, unknown>[] = [], cancelled = new Set();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: {
    rehearsal: async (command: { name: string; action?: Record<string, unknown> }) => {
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
      if (command.action) requests.push(command.action);
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        sessionId, requestId: randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000, command,
      }), () => true);
    },
    rehearsalObservationControl: async (control: Record<string, unknown>) => {
      controls.push(control);
      if (control.operation === 'cancel') cancelled.add(control.jobId);
      return { ok: true, data: { jobId: control.jobId, revision: before.revision,
        status: cancelled.has(control.jobId) ? 'cancelled' : 'running', candidates: [], playbackAvailable: false } };
    },
  } });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const Harness = () => {
    const [stanceDrafts, setStanceDrafts] = useState<ActorStanceDraft[]>([]);
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
    const current = snapshot.project;
    return createElement(RehearsalWorkbench, { projectId: current.id, characters: current.characters, assets: current.assets, shots: current.shots,
      shot: current.shots[0]!, revision: snapshot.revision, visible: true, onClose: () => undefined, receiptChecks, stanceDrafts, setStanceDrafts });
  };
  const activeObservation = () => [...host.querySelectorAll('[aria-label="连续对照"]')].find(node => !node.closest('[hidden]'));
  const button = (text: string, owner: ParentNode = host) => [...owner.querySelectorAll('button')].find(row => !row.closest('[hidden]') && row.textContent?.trim() === text)!;
  const click = async (text: string, owner: ParentNode = host) => {
    const target = button(text, owner); expect(target).toBeDefined(); expect(target.disabled).toBe(false);
    await act(async () => target.click());
  };
  const select = async (label: string, value: string, owner: ParentNode = host) => {
    const node = [...owner.querySelectorAll('label')].find(row => [...row.childNodes].filter(child => child.nodeType === Node.TEXT_NODE)
      .map(child => child.textContent).join('').startsWith(label))!.querySelector('select')!;
    await act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  const input = async (label: string, value: string, owner: ParentNode = host) => {
    const node = [...owner.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('input')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
      node.dispatchEvent(new Event('input', { bubbles: true })); });
  };
  try {
    await act(async () => root.render(createElement(Harness)));
    const comic = [...host.querySelectorAll('summary')].find(row => row.textContent?.startsWith('包袱节拍'))!.parentElement!;
    await select('触发对白原声', 'sfx-sync:' + sfxId, comic);
    for (const listener of [fixture.layerId, late]) {
      await select('作者知情标记', 'heard', comic); await select('听者', listener, comic); await select('目光目标', IDS.layerAsset, comic);
      await select('头部参考', head!, comic); await select('独立眼睛', eye!, comic);
      if (listener === late) await input('反应偏移', '3', comic);
      await click('加入所选眼神／偏头', comic);
    }
    await click('试演多人反应', comic);
    expect(activeObservation()?.textContent).toContain('多人反应候选');
    await click('原版与候选共同节拍对照', activeObservation()!);
    const full = requests.filter(row => row.kind === 'observe').at(-1)!;
    expect(full.candidateIds).toHaveLength(3);
    await input('候选标题', '另一普通排练');
    await click('试演新版本');
    expect(activeObservation()?.textContent).not.toContain('多人反应候选');
    expect(activeObservation()?.textContent).toContain('临时试演');
    const stance = [...host.querySelectorAll('summary')].find(row => row.textContent === '双人站位试排')!.parentElement as HTMLDetailsElement;
    await act(async () => { stance.open = true; stance.dispatchEvent(new Event('toggle', { bubbles: true })); });
    await select('演员 1', fixture.layerId, stance); await select('演员 2', late, stance);
    await input('演员 1 横移', '20', stance);
    await click('生成双人候选', stance);
    expect(activeObservation()?.textContent).not.toContain('多人反应候选');
    expect(activeObservation()?.textContent).toContain('双人');
    await click('观察当前候选');
    expect(activeObservation()?.textContent).toContain('临时试演');
    await click('观察双人候选');
    expect(activeObservation()?.textContent).toContain('双人');
    await click('观察多人候选');
    expect(activeObservation()?.textContent).toContain('多人反应候选');
    const reverseRow = [...comic.querySelectorAll('span')].find(node => node.textContent === '反向反应候选')!.parentElement!;
    await click('仅试演 第二听者 · 眼神 · 晚 0 帧', reverseRow);
    expect(activeObservation()?.textContent).toContain('第二听者 · 局部眼神');
    await click('原版与候选共同节拍对照', activeObservation()!);
    const local = requests.filter(row => row.kind === 'observe').at(-1)!;
    expect(local.candidateIds).toHaveLength(2);
    expect(local.jobId).not.toBe(full.jobId);
    await click('返回多人方案对照', comic);
    expect(activeObservation()?.textContent).toContain('多人反应候选');
    await click('停止取帧', activeObservation()!);
    expect(controls.filter(row => row.operation === 'cancel').at(-1)).toMatchObject({ operation: 'cancel', jobId: full.jobId });
    await click('仅试演 第二听者 · 眼神 · 晚 0 帧', reverseRow);
    await click('停止取帧', activeObservation()!);
    expect(controls.filter(row => row.operation === 'cancel').at(-1)).toMatchObject({ operation: 'cancel', jobId: local.jobId });
    expect(requests.filter(row => row.kind === 'observe')).toHaveLength(2);
    // The authored comic preset is an explicit comparison, never a substitute
    // for A3's live timeline position on an independent target-only action.
    await act(async () => timelineUiStore.seek(250, project.shots[0]!.durationMs));
    await click('先看当前拍附近', activeObservation()!);
    expect(requests.filter(row => row.kind === 'observe').at(-1)?.continuous).toMatchObject({ priorityFrames: [6], previewInitialPlayback: 'target' });
    const targetButton = [...host.querySelectorAll('button')].find(node => node.textContent === '观察当前候选')!;
    await act(async () => targetButton.click());
    const countAtSwitch = requests.filter(row => row.kind === 'observe').length;
    await act(async () => timelineUiStore.seek(375, project.shots[0]!.durationMs));
    await act(async () => { await new Promise(resolve => window.requestAnimationFrame(resolve)); });
    expect(requests.filter(row => row.kind === 'observe')).toHaveLength(countAtSwitch);
    expect(requests.filter(row => row.kind === 'release')).toHaveLength(0);
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally { act(() => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('independently compares two old whole-face listeners and adopts exactly the selected parent event pair', async () => {
  const { evaluateShotAtTime } = await import('../../src/domain/evaluate-shot-at-time');
  const { projectShotMouth } = await import('../../src/domain/selectors/temporalRender');
  const { resolveLayerVisualParts } = await import('../../src/domain/selectors/visualParts');
  const base = buildProject();
  const late = randomUUID(), sfxId = randomUUID(), assetId = randomUUID(), triggerId = randomUUID();
  const initialShot = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { id: assetId, kind: 'audio', name: '撞门', relativePath: 'assets/door.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: [{ ...initialShot, layers: [...initialShot.layers, { ...initialShot.layers.find(row => row.id === IDS.layerChar)!, id: late, name: '狗蛋' }],
      timelineEvents: [{ id: triggerId, layerId: IDS.layerAsset, type: 'move', startMs: 500, endMs: 750, from: { x: 500, y: 600 }, to: { x: 520, y: 600 } }],
      audioClips: [{ id: sfxId, role: 'sfx', assetId, startMs: 400, endMs: 800, name: '撞门', syncPointSourceMs: 100, offsetMs: 0, volume: 1 }],
      dialogues: [],
    }] });
  const shot = project.shots[0]!, scope = { sequenceId: null, occurrenceId: null, takeId: null, sourceFps: 24 };
  const trigger = { scope, eventTrigger: { kind: 'sfx' as const, clipId: sfxId, anchor: 'sync-point' as const } };
  const actor = { channel: 'expression' as const, expressionId: IDS.expressionAngry, knowledge: 'heard' as const, holdFrames: 4 };
  const first = { ...actor, listenerLayerId: IDS.layerChar, offsetFrames: 0 };
  const second = { ...actor, listenerLayerId: late, offsetFrames: 3 };
  const alternatives = [{ ...trigger, members: [first, second] }, { ...trigger, members: [{ ...second, offsetFrames: 0 }, { ...first, offsetFrames: 3 }] }];
  const trial = (model: Project, index = 0) => rehearseComicPerfCue(model, shot.id, { listenerEnsemble: alternatives[index]! });
  const events = (model: Project, layerId: string) => model.shots[0]!.timelineEvents.filter(event => event.layerId === layerId);
  const assetAt = (model: Project, layerId: string, time: number) => {
    const current = model.shots[0]!;
    const layer = projectShotMouth(model, current, evaluateShotAtTime(current, time, model)).layers.find(row => row.id === layerId)!;
    return resolveLayerVisualParts(model, current, layer, time).parts.find(part => part.slot === 'single')?.assetId;
  };
  const forward = trial(project), reversed = trial(project, 1);
  expect(events(forward, IDS.layerChar).map(row => row.startMs)).toEqual([500, 667]);
  expect(events(forward, late).map(row => row.startMs)).toEqual([625, 792]);
  expect(events(reversed, late).map(row => row.startMs)).toEqual([500, 667]);
  expect(assetAt(forward, IDS.layerChar, 500)).toBe(IDS.assetChar2);
  expect(assetAt(forward, late, 500)).toBe(IDS.assetChar);
  expect(assetAt(forward, late, 625)).toBe(IDS.assetChar2);
  expect(assetAt(forward, late, 792)).toBe(IDS.assetChar);
  expect(assetAt(reversed, late, 500)).toBe(IDS.assetChar2);
  expect(comicListenerEnsembleObservation(project, shot, alternatives)).toEqual({ fromMs: 400, toMs: 833, targetMs: 750 });
  expect(forward.shots[0]!.audioClips).toEqual(shot.audioClips);
  const handEdit = ProjectSchema.parse({ ...project, shots: [{ ...shot, timelineEvents: [...shot.timelineEvents, {
    id: randomUUID(), type: 'expression', layerId: IDS.layerChar, startMs: 542, endMs: 542, expressionId: IDS.expressionNormal,
  }] }] });
  const partial = trial(handEdit);
  expect(events(partial, IDS.layerChar)).toEqual(events(handEdit, IDS.layerChar));
  expect(events(partial, late)).toHaveLength(2);

  editorProjectStore.open('whole-face-ensemble.pandastage', project);
  const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
  const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const previews: Project[] = [];
  const run = (action: unknown) => {
    const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(),
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }),
      model => { previews.push(model); return true; });
    if (!response.ok) throw Error(response.message);
    return response.data;
  };
  try {
    const data = run({ kind: 'start', goal: '双人撞门反应', expectedRevision: before.revision, shotIds: [shot.id],
      variants: alternatives.map((listenerEnsemble, index) => ({ label: String(index), operations: [{ name: 'shot.comic-cue', shotId: shot.id,
        input: { listenerEnsemble } }] })) });
    const parent = (data.candidates as Array<{ id: string; version: number; changed: number }>).filter(row => row.changed)[0]!;
    const setId = String(data.setId);
    const preview = (candidate: typeof parent) => run({ kind: 'preview', setId, candidateId: candidate.id, shotId: shot.id,
      currentCandidate: { revision: before.revision, version: candidate.version } });
    preview(parent);
    const parentPair = events(previews.at(-1)!, late);
    expect(parentPair).toHaveLength(2);
    expect(parentPair[0]).toMatchObject({ comicListenerExpressionPair: { restoreEventId: parentPair[1]!.id } });
    const request = { kind: 'comic-listener-local', setId, expectedRevision: before.revision, candidateId: parent.id,
      candidateVersion: parent.version, listenerLayerId: late, channel: 'expression' };
    const local = run(request).candidate as typeof parent;
    expect(run(request).candidate).toMatchObject({ id: local.id });
    expect(() => run({ ...request, candidateVersion: parent.version + 1 })).toThrow(/版本/u);
    const adopt = () => run({ kind: 'confirm', setId, candidateId: local.id, expectedRevision: before.revision });
    expect(() => adopt()).toThrow(/局部/u);
    preview(local);
    expect(events(previews.at(-1)!, late)).toEqual(parentPair);
    expect(events(previews.at(-1)!, IDS.layerChar)).toEqual([]);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(adopt().status).toBe('confirmed');
    const accepted = editorProjectStore.getSnapshot()!.project;
    expect(events(ProjectSchema.parse(JSON.parse(JSON.stringify(accepted))), late)).toEqual(parentPair);
    expect(events(accepted, IDS.layerChar)).toEqual([]);
    expect(accepted.shots[0]!.audioClips).toEqual(shot.audioClips);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(() => adopt()).toThrow();
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
    editorProjectStore.clear();
    editorProjectStore.open('whole-face-conflict.pandastage', handEdit);
    session.instanceId = editorProjectStore.getProjectInstanceId()!;
    const blockedBefore = editorProjectStore.getSnapshot()!;
    const blockedData = run({ kind: 'start', goal: '局部表情保护', expectedRevision: blockedBefore.revision, shotIds: [shot.id],
      variants: [{ label: '原顺序', operations: [{ name: 'shot.comic-cue', shotId: shot.id,
        input: { listenerEnsemble: alternatives[0] } }] }] });
    const blockedParent = (blockedData.candidates as Array<{ id: string; version: number; changed: number; blockedExpressions?: string[] }>).find(row => row.changed)!;
    expect(blockedParent.blockedExpressions).toEqual([IDS.layerChar]);
    expect(() => run({ kind: 'comic-listener-local', setId: blockedData.setId, expectedRevision: blockedBefore.revision,
      candidateId: blockedParent.id, candidateVersion: blockedParent.version, listenerLayerId: IDS.layerChar, channel: 'expression' })).toThrow(/保留原版/u);
    expect(editorProjectStore.getSnapshot()).toBe(blockedBefore);

    // Native private occurrence planning must use the pinned materialized source,
    // not the active Shot. Keep the first pin and a manual event in the second.
    const { editorialClock, editorialView } = await import('../../src/domain/selectors/editorialClock');
    const { shotTakeOverrides } = await import('../../src/domain/services/RehearsalChanges');
    const { projectComicListenerOccurrence, planComicListenerOccurrence } = await import('../../src/domain/services/ComicListenerOccurrenceService');
    const sequenceId = randomUUID(), firstAppearance = randomUUID(), secondAppearance = randomUUID();
    const activeTake = randomUUID(), priorTake = randomUUID();
    const manualId = randomUUID();
    const privateSource = { ...shot, timelineEvents: [...shot.timelineEvents,
      { id: manualId, type: 'expression' as const, layerId: IDS.layerChar,
        startMs: 125, endMs: 125, expressionId: IDS.expressionNormal }] };
    const repeated = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
      shotTakes: [{ shotId: shot.id, activeId: activeTake, takes: [{ id: activeTake, name: '原版', overrides: [] },
        { id: priorTake, name: '私有前版', overrides: shotTakeOverrides(shot, privateSource) }] }],
      editorialSequences: [{ id: sequenceId, name: '第16镜重复出场', occurrences: [
        { id: firstAppearance, shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs, takeId: activeTake },
        { id: secondAppearance, shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs, takeId: priorTake },
      ] }] });
    const scope2 = { sequenceId, occurrenceId: secondAppearance, takeId: priorTake, sourceFps: 24, privateOccurrence: true as const };
    const privateAlternatives = alternatives.map(row => ({ ...row, scope: scope2 }));
    expect(() => trial(repeated)).toThrow(/独立|共用/u);
    const spans = (model: Project) => editorialClock(editorialView(model, sequenceId)).spans;
    const beforeSpans = spans(repeated);
    const privatePlan = planComicListenerOccurrence(repeated, shot.id, privateAlternatives[0]!);
    expect(privatePlan.changes).toHaveLength(4);
    expect(privatePlan.project.shots).toEqual(repeated.shots);
    expect(spans(privatePlan.project)[0]!.shot).toEqual(beforeSpans[0]!.shot);
    expect(spans(privatePlan.project)[1]!.shot.timelineEvents.some(row => row.id === manualId)).toBe(true);
    expect(projectComicListenerOccurrence(repeated, shot.id, privatePlan.projection!, privatePlan.changes)).toEqual(privatePlan.project);
    expect(() => projectComicListenerOccurrence(repeated, shot.id, privatePlan.projection!, privatePlan.changes.slice(1))).toThrow();
    expect(() => planComicListenerOccurrence(repeated, shot.id, { ...privateAlternatives[0]!, scope: { ...scope2, takeId: activeTake } })).toThrow(/演法/u);
    const trim = (sourceInMs: number, sourceOutMs: number) => ProjectSchema.parse({ ...repeated,
      editorialSequences: [{ ...repeated.editorialSequences![0]!, occurrences: repeated.editorialSequences![0]!.occurrences
        .map(row => row.id === secondAppearance ? { ...row, sourceInMs, sourceOutMs } : row) }] });
    const trimmed = trim(42, 2000);
    const afterTrim = planComicListenerOccurrence(trimmed, shot.id, privateAlternatives[0]!);
    expect(afterTrim.changes).toHaveLength(4);
    expect(afterTrim.project.shots).toEqual(trimmed.shots);
    expect(spans(afterTrim.project)[0]!.shot).toEqual(beforeSpans[0]!.shot);
    expect(spans(afterTrim.project)[1]!.shot.timelineEvents.filter(row => row.layerId === late).map(row => row.startMs))
      .toEqual([625, 792]);
    expect(() => planComicListenerOccurrence(trim(542, 2000), shot.id, privateAlternatives[0]!)).toThrow(/范围|裁切/u);
    expect(() => planComicListenerOccurrence(trim(42, 750), shot.id, privateAlternatives[0]!)).toThrow(/范围|裁切/u);

    editorProjectStore.clear(); editorProjectStore.open('repeated-whole-face.pandastage', repeated);
    session.instanceId = editorProjectStore.getProjectInstanceId()!;
    const repeatedBefore = editorProjectStore.getSnapshot()!;
    const privateData = run({ kind: 'start', goal: '第二出场反应', expectedRevision: repeatedBefore.revision, shotIds: [shot.id],
      variants: privateAlternatives.map((listenerEnsemble, index) => ({ label: String(index), operations: [{ name: 'shot.comic-cue', shotId: shot.id,
        input: { listenerEnsemble } }] })) });
    const privateSet = String(privateData.setId);
    const privateParent = (privateData.candidates as Array<typeof parent>).find(row => row.changed)!;
    const privateLocal = run({ kind: 'comic-listener-local', setId: privateSet, expectedRevision: repeatedBefore.revision,
      candidateId: privateParent.id, candidateVersion: privateParent.version, listenerLayerId: late, channel: 'expression' }).candidate as typeof parent;
    const privateConfirm = { kind: 'confirm', setId: privateSet, candidateId: privateLocal.id, expectedRevision: repeatedBefore.revision };
    expect(() => run(privateConfirm)).toThrow(/局部/u);
    const observed = run({ kind: 'observe', setId: privateSet, candidateIds: [privateParent.id, privateLocal.id],
      shotId: shot.id, expectedRevision: repeatedBefore.revision, jobId: randomUUID(), continuous: {
        editorialSequenceId: sequenceId, editorialOccurrenceId: secondAppearance,
        startFrame: 80, endFrame: 90,
      } });
    expect(observed.status).toBe('observation-ready');
    const variants = (observed.variants as { comicListenerOccurrence: NonNullable<typeof privatePlan.projection>; changes: typeof privatePlan.changes }[]);
    const projected = variants.map(row => projectComicListenerOccurrence(repeated, shot.id, row.comicListenerOccurrence, row.changes));
    const localPair = spans(projected[1]!)[1]!.shot.timelineEvents.filter(row => row.layerId === late);
    expect(localPair).toEqual(spans(projected[0]!)[1]!.shot.timelineEvents.filter(row => row.layerId === late));
    run({ kind: 'preview', setId: privateSet, candidateId: privateLocal.id, shotId: shot.id,
      currentCandidate: { revision: repeatedBefore.revision, version: privateLocal.version } });
    expect(spans(previews.at(-1)!)[1]!.shot.timelineEvents.filter(row => row.layerId === late)).toEqual(localPair);
    expect(editorProjectStore.getSnapshot()).toBe(repeatedBefore);
    expect(run(privateConfirm).status).toBe('confirmed');
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
    expect(reopened.shots).toEqual(repeated.shots);
    expect(reopened.editorialSequences![0]!.occurrences[0]).toEqual(repeated.editorialSequences![0]!.occurrences[0]);
    expect(reopened.shotTakes![0]!.takes.slice(0, 2)).toEqual(repeated.shotTakes![0]!.takes);
    expect(spans(reopened)[1]!.shot.timelineEvents.filter(row => row.layerId === IDS.layerChar)).toEqual([privateSource.timelineEvents.at(-1)]);
    expect(spans(reopened)[1]!.shot.timelineEvents.filter(row => row.layerId === late)).toEqual(localPair);
    expect(spans(reopened)[1]!.shot.audioClips).toEqual(privateSource.audioClips);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(() => run(privateConfirm)).toThrow();
    expect(run({ kind: 'compare', setId: privateSet, candidateIds: [privateLocal.id] })).toMatchObject({
      status: 'occurrence-listener-accepted', candidateId: privateLocal.id, currentPinMatches: true,
    });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(repeated.editorialSequences);
    expect(editorProjectStore.getSnapshot()!.project.shotTakes).toEqual(repeated.shotTakes);

    // The same GUI controls expose old single-image actors without a head or bone binding.
    editorProjectStore.clear();
    editorProjectStore.open('whole-face-gui.pandastage', project);
    session.instanceId = editorProjectStore.getProjectInstanceId()!;
    const guiBefore = editorProjectStore.getSnapshot()!;
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot(host);
    let task: Promise<void> | undefined;
    const dispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => { task = work(async action => run(action)); };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(() => root.render(createElement(ComicBeatControls, { shot, project, revision: guiBefore.revision,
        blocked: false, dispatch, release: async id => { run({ kind: 'release', setId: id }); } })));
      const select = (label: string, value: string) => {
        const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
        act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
      };
      const click = async (button: HTMLButtonElement) => {
        expect(button.disabled).toBe(false);
        await act(async () => { button.click(); await task; });
      };
      const button = (label: string, context: ParentNode = host) => [...context.querySelectorAll('button')].find(row => row.textContent === label)!;
      select('触发对白原声', 'sfx-sync:' + sfxId);
      select('作者知情标记', 'heard');
      select('表情听者', IDS.layerChar); select('听者表情', IDS.expressionAngry);
      await click(button('加入所选整脸换表情'));
      select('表情听者', late); select('听者表情', IDS.expressionAngry);
      const offsetField = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('反应偏移'))!.querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(offsetField, '3');
        offsetField.dispatchEvent(new Event('input', { bubbles: true })); });
      await click(button('加入所选整脸换表情'));
      await click(button('试演多人反应'));
      const row = [...host.querySelectorAll('span')].find(node => node.textContent === '反向反应候选')!.parentElement!;
      await click(button('原速带声回看', row));
      const guiPair = events(previews.at(-1)!, late);
      await click(button('仅试演 狗蛋 · 整脸换表情 · 晚 0 帧', row));
      const localRow = [...host.querySelectorAll('span')].find(node => node.textContent === '狗蛋 · 局部整脸换表情')!.parentElement!;
      expect(button('采纳此版', localRow).disabled).toBe(true);
      await click(button('原速带声回看', localRow));
      expect(events(previews.at(-1)!, late)).toEqual(guiPair);
      expect(events(previews.at(-1)!, IDS.layerChar)).toEqual([]);
      await click(button('采纳此版', localRow));
      expect(events(editorProjectStore.getSnapshot()!.project, late)).toEqual(guiPair);
      expect(events(editorProjectStore.getSnapshot()!.project, IDS.layerChar)).toEqual([]);
      // The GUI explicitly selects the second appearance rather than silently
      // inferring the first repeat from the source canvas.
      await act(() => root.render(null));
      editorProjectStore.clear(); editorProjectStore.open('whole-face-repeat-gui.pandastage', repeated);
      session.instanceId = editorProjectStore.getProjectInstanceId()!;
      const repeatGuiBefore = editorProjectStore.getSnapshot()!;
      const confirm = vi.fn((action: unknown) => run(action));
      confirm.mockImplementationOnce(() => ({ status: 'retention-incomplete', missingImageIds: [IDS.assetChar2] }))
        .mockImplementationOnce(action => { run(action); throw Error('采纳后连接中断'); });
      const compare = vi.fn((action: unknown) => run(action));
      compare.mockImplementationOnce(action => ({ ...run(action), candidateId: 'different-candidate' }));
      const release = vi.fn(async (id: string) => { run({ kind: 'release', setId: id }); });
      const repeatDispatch: Parameters<typeof ComicBeatControls>[0]['dispatch'] = work => {
        task = work(async action => action.kind === 'confirm' ? confirm(action) :
          action.kind === 'compare' ? compare(action) : run(action));
      };
      const mount = () => root.render(createElement(ComicBeatControls, { shot, project: repeated, session,
        revision: editorProjectStore.getSnapshot()!.revision, blocked: false, dispatch: repeatDispatch, release }));
      await act(mount);
      select('反应出场', secondAppearance);
      select('触发对白原声', 'sfx-sync:' + sfxId);
      select('作者知情标记', 'heard');
      select('表情听者', IDS.layerChar); select('听者表情', IDS.expressionAngry);
      await click(button('加入所选整脸换表情'));
      select('表情听者', late); select('听者表情', IDS.expressionAngry);
      const repeatOffset = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('反应偏移'))!.querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(repeatOffset, '3');
        repeatOffset.dispatchEvent(new Event('input', { bubbles: true })); });
      await click(button('加入所选整脸换表情'));
      await click(button('试演多人反应'));
      const repeatRow = [...host.querySelectorAll('span')].find(node => node.textContent === '反向反应候选')!.parentElement!;
      await click(button('原速带声回看', repeatRow));
      await click(button('采纳此版', repeatRow));
      expect(button('接受缺件并采纳', repeatRow)).toBeUndefined();
      expect(button('采纳此版', repeatRow).disabled).toBe(true);
      expect(editorProjectStore.getSnapshot()).toBe(repeatGuiBefore);
      await click(button('仅试演 狗蛋 · 整脸换表情 · 晚 0 帧', repeatRow));
      const repeatLocal = [...host.querySelectorAll('span')].find(node => node.textContent === '狗蛋 · 局部整脸换表情')!.parentElement!;
      await click(button('原速带声回看', repeatLocal));
      await click(button('采纳此版', repeatLocal));
      expect(button('采纳此版', repeatLocal).disabled).toBe(true);
      expect(button('保留原版／结束试演').disabled).toBe(true);
      await act(() => root.render(null));
      expect(release).not.toHaveBeenCalled();
      await act(mount);
      const attempt = confirm.mock.calls[1]![0] as { setId: string; candidateId: string };
      await click(button('核对本次采纳'));
      expect(release).not.toHaveBeenCalled();
      await click(button('核对本次采纳'));
      expect(compare).toHaveBeenCalledTimes(2);
      expect(compare).toHaveBeenLastCalledWith({ kind: 'compare', setId: attempt.setId, candidateIds: [attempt.candidateId] });
      expect(release).toHaveBeenCalledExactlyOnceWith(attempt.setId);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(host.textContent).toContain('已核实本次出场的采纳');
      const guiAccepted = editorProjectStore.getSnapshot()!.project;
      expect(guiAccepted.shots).toEqual(repeated.shots);
      expect(spans(guiAccepted)[0]!.shot).toEqual(beforeSpans[0]!.shot);
      expect(spans(guiAccepted)[1]!.shot.timelineEvents.filter(row => row.layerId === late).map(row => row.startMs)).toEqual([500, 667]);
    } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
  } finally { editorProjectStore.clear(); }
});
