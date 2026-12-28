// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DirectorIntentControls } from '../../src/renderer/shell/DirectorIntentControls';
import { ProjectSchema } from '../../src/domain';
import { buildProject, IDS } from './domain/testProject';
import { randomUUID } from 'node:crypto';

it('uses the selected saved rule value rather than hand-entered inheritance, without exposing a candidate name before blind review', async () => {
  const base = buildProject(), shot = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base,
    directorStyles: [{ id: 'author', name: '作者规则', pace: 1, spacing: 1, cameraZoom: 1.2, reactionMs: 150,
      intensity: 0.6, tailMs: 200, composition: 'wide' }],
    shots: [{ ...shot, camera: { mode: 'manual', keys: [0, 500, 1000].map(timeMs => ({ timeMs, centerX: 960, centerY: 540, zoom: 1,
      rotationDeg: 0, interpolationToNext: 'linear' })) } }, ...base.shots.slice(1)],
  });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  type Run = Parameters<Parameters<Parameters<typeof DirectorIntentControls>[0]['dispatch']>[0]>[0];
  const run: Run = vi.fn(async () => ({
    setId: 'group', candidates: [{ id: 'first', label: '盲看 1', changed: 0 }],
  }));
  let pending: Promise<void> | undefined;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(DirectorIntentControls, { shot: project.shots[0]!, characters: project.characters,
      assets: project.assets, directorStyles: project.directorStyles, revision: 8, blocked: false, dispatch: task => { pending = task(run); } })));
    const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const fill = (name: string, value: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('排练', 'style-camera'); select('手动机位关键帧', '500'); fill('继承倍率', '1.3');
    select('继承依据', 'author'); fill('破例倍率', '1.45');
    expect(host.textContent).toContain('仅借已保存规则的倍率 1.2');
    const submit = [...host.querySelectorAll('button')].find(row => row.textContent === '生成机位盲比')!;
    expect(submit.disabled).toBe(false);
    await act(async () => { submit.click(); await pending; });
    expect(run).toHaveBeenCalledWith({ kind: 'style-camera-start', expectedRevision: 8, shotId: shot.id, timeMs: 500,
      inheritedZoom: 1.2, inheritedStyleId: 'author', exceptionZoom: 1.45 });
    expect(host.textContent).toContain('盲看 1');
    expect(host.textContent).not.toContain('作者规则');
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('selects only a matching durable camera style receipt and sends its id, not a forged receipt body', async () => {
  const base = buildProject(), shot = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base, shots: [{ ...shot, camera: { mode: 'manual',
    keys: [0, 500, 1000].map(timeMs => ({ timeMs, centerX: 960, centerY: 540, zoom: timeMs === 500 ? 1.2 : 1,
      rotationDeg: 0, interpolationToNext: 'linear' })) } }, ...base.shots.slice(1)] });
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: 7 };
  const previousReviewId = randomUUID(), unrelated = randomUUID();
  const list = vi.fn(async () => ({ ok: true, data: { reviews: [
    { reviewId: previousReviewId, title: '第一段', styleChoice: { mode: 'style-camera', shotId: shot.id, startMs: 500, endMs: 500, label: '继承' } },
    { reviewId: unrelated, title: '另一段', styleChoice: { mode: 'style-camera', shotId: shot.id, startMs: 0, endMs: 0, label: '继承' } },
  ], nextReviewId: null } }));
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: list } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  type Run = Parameters<Parameters<Parameters<typeof DirectorIntentControls>[0]['dispatch']>[0]>[0];
  const run: Run = vi.fn(async () => ({ setId: 'group', candidates: [{ id: 'first', label: '盲看 1', changed: 0 }] }));
  let pending: Promise<void> | undefined;
  try {
    await act(() => root.render(createElement(DirectorIntentControls, { project, shot: project.shots[0]!, characters: project.characters,
      assets: project.assets, session, revision: 8, blocked: false, dispatch: task => { pending = task(run); } })));
    const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const fill = (name: string, value: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('排练', 'style-camera'); select('手动机位关键帧', '500');
    await act(async () => { [...host.querySelectorAll('button')].find(row => row.textContent === '读取已采纳风格')!.click(); });
    expect(list).toHaveBeenCalledWith({ name: 'director.review', session, expectedRevision: 8, action: { kind: 'list', limit: 20 } });
    const selector = label('旧风格').querySelector('select')!;
    expect([...selector.options].map(row => row.value)).toEqual(['', previousReviewId]);
    select('旧风格', previousReviewId); fill('继承倍率', '1.3'); fill('破例倍率', '1.5');
    await act(async () => { [...host.querySelectorAll('button')].find(row => row.textContent === '生成机位盲比')!.click(); await pending; });
    expect(run).toHaveBeenCalledWith({ kind: 'style-camera-start', expectedRevision: 8, shotId: shot.id, timeMs: 500,
      inheritedZoom: 1.3, exceptionZoom: 1.5, replaceReviewId: previousReviewId });
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('selects a matching sound receipt only for the same cue, anchor and segment and submits its id', async () => {
  const base = buildProject(), shot = base.shots[0]!, lineId = randomUUID(), voiceId = randomUUID(), sfxId = randomUUID(), audioId = randomUUID();
  const project = ProjectSchema.parse({ ...base,
    directorStyles: [{ id: 'author', name: '作者规则', pace: 1, spacing: 1, cameraZoom: 1.2, reactionMs: 150,
      intensity: 0.6, tailMs: 200, composition: 'wide' }],
    assets: [...base.assets, { id: audioId, kind: 'audio', name: '反应声', relativePath: 'assets/sfx.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: [{ ...shot, dialogues: [{ id: lineId, speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
      subtitleStyleId: IDS.subtitle, text: '你先吃', startMs: 0, endMs: 1000, audioClipId: voiceId }],
      audioClips: [{ id: voiceId, assetId: audioId, name: '原声', role: 'dialogue', startMs: 0, endMs: 800, offsetMs: 0, volume: 1 },
        { id: sfxId, assetId: audioId, name: '咽口水', role: 'sfx', startMs: 950, endMs: 1050, offsetMs: 0, volume: 1 }] }],
  });
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: 7 }, old = randomUUID();
  const styleChoice = { mode: 'style-sound', shotId: shot.id, startMs: 800, endMs: 1600, label: '继承',
    soundLocation: { clipId: sfxId, anchorDialogueId: lineId } };
  const list = vi.fn(async () => ({ ok: true, data: { reviews: [
    { reviewId: old, title: '第一段', styleChoice },
    { reviewId: randomUUID(), title: '另一段', styleChoice: { ...styleChoice, startMs: 0 } },
    { reviewId: randomUUID(), title: '另一声', styleChoice: { ...styleChoice, soundLocation: { ...styleChoice.soundLocation, clipId: randomUUID() } } },
  ], nextReviewId: null } }));
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: list } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  type Run = Parameters<Parameters<Parameters<typeof DirectorIntentControls>[0]['dispatch']>[0]>[0];
  const run: Run = vi.fn(async () => ({ setId: 'group', candidates: [{ id: 'first', label: '盲看 1', changed: 1 }] }));
  let pending: Promise<void> | undefined;
  try {
    await act(() => root.render(createElement(DirectorIntentControls, { project, shot: project.shots[0]!, characters: project.characters,
      assets: project.assets, directorStyles: project.directorStyles, session, revision: 8, blocked: false,
      dispatch: task => { pending = task(run); } })));
    const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const fill = (name: string, value: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('排练', 'style-sound'); select('已保存反应节拍', 'author');
    select('反应所依据的对白录音', lineId); select('局部反应声', sfxId);
    fill('局部戏段起点', '800'); fill('局部戏段终点', '1600'); fill('破例反应延迟', '450');
    await act(async () => { [...host.querySelectorAll('button')].find(row => row.textContent === '读取已采纳风格')!.click(); });
    expect([...label('旧风格').querySelector('select')!.options].map(row => row.value)).toEqual(['', old]);
    select('旧风格', old);
    await act(async () => { [...host.querySelectorAll('button')].find(row => row.textContent === '生成局部反应声盲比')!.click(); await pending; });
    expect(run).toHaveBeenCalledWith({ kind: 'style-sound-start', expectedRevision: 8, shotId: shot.id,
      segment: { startMs: 800, endMs: 1600 }, inheritedStyleId: 'author', inheritedReactionMs: 150, exceptionDelayMs: 450,
      dialogueId: lineId, clipId: sfxId, replaceReviewId: old });
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it.each([[false, true], [true, true], [false, false]])('chooses approved scene reference and authored sound with private occurrence=%s, sequence active=%s', async (privateTake, active) => {
  const base = buildProject(), shot = base.shots[0]!, lineId = randomUUID(), voiceId = randomUUID(), sfxId = randomUUID(), audioId = randomUUID();
  const sequenceId = randomUUID(), first = randomUUID(), second = randomUUID();
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: active ? sequenceId : undefined,
    editorialSequences: [{ id: sequenceId, name: '重复出镜', occurrences: [first, second].map(id =>
      ({ id, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1600 })) }],
    directorStyles: [{ id: 'author', name: '作者规则', pace: 1, spacing: 1, cameraZoom: 1.2, reactionMs: 150,
      intensity: 0.6, tailMs: 200, composition: 'wide' }],
    assets: [...base.assets, { id: audioId, kind: 'audio', name: '反应声', relativePath: 'assets/sfx.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: [{ ...shot, dialogues: [{ id: lineId, speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
      subtitleStyleId: IDS.subtitle, text: '你先吃', startMs: 0, endMs: 1000, audioClipId: voiceId }],
      audioClips: [{ id: voiceId, assetId: audioId, name: '原声', role: 'dialogue', startMs: 0, endMs: 800, offsetMs: 0, volume: 1 },
        { id: sfxId, assetId: audioId, name: '咽口水', role: 'sfx', startMs: 1200, endMs: 1300, offsetMs: 0, volume: 1 }] }],
  });
  const locator = { sourceEpisodeId: 'previous', resourceRecordId: 'saved', shotId: randomUUID(), layerId: randomUUID(), eventId: randomUUID(),
    startMs: 50, endMs: 350, token: 'a'.repeat(64) };
  const scope = { projectRoot: '/episode.pandastage', projectId: project.id, openInstanceId: 7, revision: 8 };
  const search = vi.fn(async ({ command }: { command: { action: string } }) => ({ ok: true, data: command.action === 'performance-context'
    ? { links: [{ seriesId: 'series', episodeId: 'current', label: '本集' }] }
    : { rows: [{ sourceEpisodeId: locator.sourceEpisodeId, projectId: randomUUID(), episodeLabel: '上一集', resourceRecordId: locator.resourceRecordId,
      purpose: '礼让', reason: '保留宽镜', conditions: '先有对白', sourceRecordedAt: '2026-12-22T00:00:00Z', status: 'verified', scope: 'series',
      source: { currentSavedAt: '2026-12-22T00:00:00Z', shotName: '饺子', actorName: '奶奶', layerName: '奶奶图层', characterId: IDS.character, actionName: '咽口水',
        identities: [], expressionEventCount: 0, startMs: 50, endMs: 350, borrowOccurrence: locator,
        context: { manualCameraAtStart: { zoom: 1, centerX: 960, centerY: 540 }, authoredAudio: [], occurrence: locator } } }],
      nextOffset: null, sourceOffset: 0, nextSourceOffset: null } }));
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: search } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  type Run = Parameters<Parameters<Parameters<typeof DirectorIntentControls>[0]['dispatch']>[0]>[0];
  const run: Run = vi.fn(async () => ({ setId: 'group', candidates: [{ id: 'first', label: '盲看 1', changed: 1 }] }));
  let pending: Promise<void> | undefined;
  try {
    await act(() => root.render(createElement(DirectorIntentControls, { project, shot: project.shots[0]!, characters: project.characters,
      assets: project.assets, directorStyles: project.directorStyles, comparisonScope: scope, revision: 8, blocked: false,
      dispatch: task => { pending = task(run); } })));
    const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
    const select = async (name: string, value: string) => { const node = label(name).querySelector('select')!;
      await act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const fill = async (name: string, value: string) => { const node = label(name).querySelector('input')!;
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    const click = async (text: string) => {
      const node = [...host.querySelectorAll('button')].find(row => row.textContent === text)!;
      await act(async () => { node.click(); await pending; });
    };
    await select('排练', 'style-sound');
    await select('已保存反应节拍', 'author'); await select('反应所依据的对白录音', lineId); await select('局部反应声', sfxId);
    await fill('局部戏段起点', '800'); await fill('局部戏段终点', '1600'); await fill('破例反应延迟', '500');
    await fill('剧情用途、台词或理由', '礼让'); await click('查找获准旧作');
    expect(host.textContent).toContain('保存记录 2026-12-22');
    expect(host.textContent).not.toContain('借这段旧造型和动作拍回忆');
    await click('选为本段风格对照');
    await select('本次取舍', 'avoid-repeat'); await fill('本次与旧戏的区别', '延迟，不再突然特写');
    expect([...host.querySelectorAll('button')].find(row => row.textContent === '生成局部反应声盲比')?.disabled).toBe(true);
    await select('试演范围', privateTake ? second : 'source');
    await click('生成局部反应声盲比');
    expect(run).toHaveBeenCalledWith({ kind: 'style-sound-start', expectedRevision: 8, shotId: shot.id, dialogueId: lineId, clipId: sfxId,
      ...(privateTake && { privateOccurrence: { sequenceId, occurrenceId: second, takeId: null } }),
      segment: { startMs: 800, endMs: 1600 }, inheritedStyleId: 'author', inheritedReactionMs: 150, exceptionDelayMs: 500,
      comparison: { selection: { seriesId: 'series', resourceRecordId: locator.resourceRecordId, shotId: locator.shotId, layerId: locator.layerId,
        eventId: locator.eventId, startMs: 50, endMs: 350 }, token: locator.token, relationship: 'avoid-repeat', note: '延迟，不再突然特写' } });
    expect(host.textContent).toContain('盲看 1');
    expect(host.textContent).not.toContain('作者规则');
    await click('原速盲看'); await fill('观众先注意到了什么？', '咽口水');
    await fill('哪里不清楚？', '不确定原因'); await click('记下盲看感受');
    await click('揭示反应声方案'); await fill('导演采纳理由', '保留宽镜');
    if (active) {
      if (!privateTake) await select('风格采纳范围', second);
      expect(host.textContent).toContain('确切出镜：出镜 2');
      expect(host.textContent).toContain('反应声「咽口水」1200–1300 ms');
      expect(host.textContent).toContain('锚定对白「你先吃」');
      expect([...host.querySelectorAll('button')].find(row => row.textContent === '采纳此版')?.disabled).toBe(!privateTake);
      if (!privateTake) await select('风格采纳范围', '');
    }
    await click('采纳此版');
    expect(run).toHaveBeenLastCalledWith({ kind: 'confirm', setId: 'group', candidateId: 'first', expectedRevision: 8, directorNote: '保留宽镜',
      ...(privateTake ? { reviewOccurrence: { shotId: shot.id, sequenceId, occurrenceId: second } } : { styleSourceWide: true }) });

  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it.each([[false, false], [true, false], [false, true], [true, true]])('selects native gaze actor, local scene segment and saved timing, with sound=%s and switch=%s, without revealing trial names', async (scene, replace) => {
  const { buildBoneFixture } = await import('../helpers/boneTreeFixtures');
  const f = buildBoneFixture();
  const [, head] = f.partIds;
  if (!head) throw Error('fixture head missing');
  const lineId = randomUUID(), voiceId = randomUUID(), clipId = randomUUID(), assetId = randomUUID();
  const project = ProjectSchema.parse({ ...f.project, assets: [...f.project.assets, { id: assetId, kind: 'audio',
    name: '声音', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: f.project.shots.map(shot => ({ ...shot, camera: { mode: 'static', keys: [] },
      dialogues: [{ id: lineId, speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
        subtitleStyleId: IDS.subtitle, text: '你先吃', startMs: 0, endMs: 1000, audioClipId: voiceId }],
      audioClips: [{ id: voiceId, assetId, name: '原声', role: 'dialogue', startMs: 0, endMs: 800, offsetMs: 0, volume: 1 },
        { id: clipId, assetId, name: '反应声', role: 'sfx', startMs: 1200, endMs: 1300, offsetMs: 0, volume: 1 }] })), directorStyles: [{ id: 'author', name: '作者规则', pace: 1, spacing: 1, cameraZoom: 1.2,
    reactionMs: 150, intensity: 0.6, tailMs: 200, composition: 'wide' }] });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  type Run = Parameters<Parameters<Parameters<typeof DirectorIntentControls>[0]['dispatch']>[0]>[0];
  const run: Run = vi.fn(async () => ({ setId: 'group', candidates: [{ id: 'first', label: '盲看 1', changed: 0 }] }));
  let pending: Promise<void> | undefined;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: 7 }, reviewId = randomUUID();
  const previous = replace ? { replaceReviewId: reviewId } : {};
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: vi.fn(async () => ({ ok: true, data: { reviews: [
    { reviewId, title: '旧选择', styleChoice: { mode: scene ? 'style-scene' : 'style-gaze', shotId: f.shotId,
      startMs: 0, endMs: 1600, gazeLocation: { layerId: f.layerId, targetLayerId: IDS.layerAsset,
        originPartId: head, headPartIds: [head], eyePartIds: [], cueFrame: 4 },
      ...(scene && { soundLocation: { clipId, anchorDialogueId: lineId } }) } },
  ] } })) } });
  try {
    await act(() => root.render(createElement(DirectorIntentControls, { shot: project.shots[0]!, characters: project.characters, assets: project.assets,
      directorStyles: project.directorStyles, session: replace ? session : undefined, revision: 8, blocked: false, dispatch: task => { pending = task(run); } })));
    const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const fill = (name: string, value: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('排练', scene ? 'style-scene' : 'style-gaze'); select('已保存反应节拍', 'author');
    if (scene) { select('反应所依据的对白录音', lineId); select('局部反应声', clipId); }
    select('目光演员', f.layerId); select('目光目标', IDS.layerAsset); select('头部参考', head);
    fill('反应线索', '4'); fill('目光停留', '6'); fill('局部戏段起点', '0'); fill('局部戏段终点', '1600'); fill('破例反应延迟', '500');
    if (replace) {
      await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '读取已采纳风格')!.click());
      select('旧风格', reviewId);
    }
    const submit = [...host.querySelectorAll('button')].find(row => row.textContent === (scene ? '生成同段声画盲比' : '生成局部目光盲比'))!;
    expect(submit.disabled).toBe(false);
    await act(async () => { submit.click(); await pending; });
    const common = { shotId: f.shotId, segment: { startMs: 0, endMs: 1600 }, inheritedStyleId: 'author', inheritedReactionMs: 150, exceptionDelayMs: 500 };
    const gaze = { ...common, layerId: f.layerId, targetLayerId: IDS.layerAsset, originPartId: head, headPartIds: [head], eyePartIds: [],
      cueFrame: 4, holdFrames: 6, headTravel: 8, eyeTravel: 4 };
    expect(run).toHaveBeenCalledWith(scene ? { kind: 'style-scene-start', expectedRevision: 8, shotId: f.shotId,
      sound: { ...common, dialogueId: lineId, clipId }, gaze, ...previous } : { kind: 'style-gaze-start', expectedRevision: 8, ...gaze, ...previous });
    expect(host.textContent).toContain('盲看 1');
    expect(host.textContent).not.toContain('作者规则');
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
