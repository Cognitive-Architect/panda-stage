// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { OrdinaryGroupRetimeControls } from '../../src/renderer/features/timeline/OrdinaryGroupRetimeControls';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore, type TimelineTimeSelectionRef } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { ProjectSchema } from '../../src/domain/models/project';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { planOrdinaryPositionGroupRetime, generatedCatchMemberReceipt } from '../../src/domain/ordinary-layer-performance';
import { planAuthoredPropCatch } from '../../src/domain/services/PropHandoffService';
import { bindEffectCue, bindAuthoredEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS, buildProject } from './domain/testProject';
import { evaluateShotAtTime, LayerService, upsertExpressionEventAtTime } from '../../src/domain';
import { rehearseComicPerfCue } from '../../src/domain/services/ComicPerfCueService';
import { planComicListenerOccurrence } from '../../src/domain/services/ComicListenerOccurrenceService';
import { readGeneratedListenerExpressionMembers, readManualCameraGroup } from '../../src/domain/services/NativeGroupRetimeService';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';

const property = 'transform.offsetX' as const;
function ordinaryMember(project: ReturnType<typeof ProjectSchema.parse>, shotId: string) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const template = shot.layers.find(row => row.source.kind === 'asset')!;
  const layerId = crypto.randomUUID(), assetId = crypto.randomUUID();
  const asset = project.assets.find(row => template.source.kind === 'asset' && row.id === template.source.assetId)!;
  const keys = [0, 4, 8, 12].map((frame, i) => ({ timeMs: frameTimeMs(frame), value: i === 2 ? 15 : 0, interpolationToNext: 'linear' as const }));
  const next = ProjectSchema.parse({ ...project, assets: [...project.assets, { ...asset, id: assetId }], shots: project.shots.map(row => row.id !== shotId ? row : {
    ...row, layers: [...row.layers, { ...template, id: layerId, source: { kind: 'asset', assetId }, name: '孢子', zIndex: 100,
      contactMarks: undefined, contactPasses: undefined, parentKeys: undefined, parentLayerId: undefined, parentAttachment: undefined,
      shotMotion: { tracks: [{ target: { kind: 'layer', layerId }, property, keys }] } }],
  }) });
  return { project: next, entry: { layerId, property, expectedKeys: keys.slice(1), offsetFrames: 2, mode: 'follow' as const } };
}

it('replans an explicitly authorized generated catch in the same source group, preserving launch, release duration and unrelated members', () => {
  const { project, shotId, input } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId);
  const shot = base.project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === input.propId)!;
  const expectedReceipt = generatedCatchMemberReceipt(shot, prop.id)!;
  const plan = { startMs: 0, endMs: shot.durationMs, entries: [base.entry],
    nativeGroup: { members: [{ kind: 'generated-catch' as const, layerId: prop.id, expectedReceipt,
      mode: 'independent' as const, offsetFrames: 2 }] } };
  const result = planOrdinaryPositionGroupRetime(base.project, shotId, plan);
  const changedShot = result.project.shots.find(row => row.id === shotId)!;
  const changed = changedShot.layers.find(row => row.id === prop.id)!;
  expect(changed.contactPasses?.[0]?.catchTiming).toMatchObject({ frame: 14, releaseFrame: 18, flight: { startFrame: 6 } });
  expect(resolveLayerParentBindingAtTime(changed, frameTimeMs(13)).parentLayerId).toBeUndefined();
  expect(resolveLayerParentBindingAtTime(changed, frameTimeMs(14)).parentLayerId).toBe(input.second.actorId);
  expect(resolveLayerParentBindingAtTime(changed, frameTimeMs(18)).parentLayerId).toBeUndefined();
  expect(changedShot.audioClips).toEqual(shot.audioClips);
  expect(result.members).toEqual(expect.arrayContaining([expect.objectContaining({ id: prop.id, kind: 'generated-catch',
    beforeMs: 500, afterMs: 583, beforeEndMs: 667, afterEndMs: 750 })]));
  expect(() => planOrdinaryPositionGroupRetime(base.project, shotId, { ...plan,
    protectedRanges: [{ startMs: 500, endMs: 700 }] })).toThrow(/保护/);
  const stale = structuredClone(base.project);
  stale.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)!.contactMarks![1]!.start.x++;
  expect(() => planOrdinaryPositionGroupRetime(stale, shotId, plan)).toThrow();
  expect(base.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)).toEqual(prop);
});

it('reuses the existing gaze planner for a new explicit independently shifted gaze, never overwriting authored keys', () => {
  const f = buildBoneFixture(), [eye, head] = f.partIds;
  const located = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({ ...shot,
    camera: { mode: 'static', keys: [] }, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
  })) });
  const base = ordinaryMember(located, f.shotId);
  const gaze = { layerId: f.layerId, targetLayerId: IDS.layerAsset, originPartId: head!, eyePartIds: [eye!], headPartIds: [head!],
    headStartFrame: 6, endFrame: 14, leadFrames: 2, eyeTravel: 10, headTravel: 5, unavailable: 'hold' as const };
  const input = { startMs: 0, endMs: base.project.shots[0]!.durationMs, entries: [base.entry],
    nativeGroup: { members: [{ kind: 'new-gaze' as const, gaze, mode: 'independent' as const, offsetFrames: 2 }] } };
  const result = planOrdinaryPositionGroupRetime(base.project, f.shotId, input);
  const after = result.project.shots[0]!.layers.find(layer => layer.id === f.layerId)!;
  expect(after.shotMotion?.tracks.filter(track => track.target.kind === 'character-part' && track.target.partId === eye)
    .some(track => track.keys.some(key => key.timeMs === frameTimeMs(8) && key.value !== 0))).toBe(true);
  expect(result.members).toContainEqual(expect.objectContaining({ id: f.layerId, kind: 'new-gaze', beforeMs: frameTimeMs(4), afterMs: frameTimeMs(6) }));
  expect(() => planOrdinaryPositionGroupRetime(result.project, f.shotId, input)).toThrow();
  expect(() => planOrdinaryPositionGroupRetime(base.project, f.shotId, { ...input,
    protectedRanges: [{ startMs: frameTimeMs(7), endMs: frameTimeMs(8) }] })).toThrow(/保护/);
});

it('selects generated contact in existing group GUI, previews without writes, and agrees with formal Agent one-step adoption and undo', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { project, shotId, input } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId);
  const shot = base.project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === input.propId)!;
  editor.open('/tmp/native-group-retime.pandastage', base.project);
  shotStore.select(shotId);
  selectionStore.setSelectedLayerIds([base.entry.layerId], base.entry.layerId);
  const selected: TimelineTimeSelectionRef[] = base.entry.expectedKeys.map(key => ({ kind: 'property-key',
    layerId: base.entry.layerId, target: { kind: 'layer', layerId: base.entry.layerId }, property, timeMs: key.timeMs }));
  selectionStore.selectTimeItems(selected);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const onDraft = vi.fn();
  const change = async (el: HTMLSelectElement, value: string) => act(async () => {
    el.value = value; el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot, layerId: base.entry.layerId, selected, onDraft,
    })));
    await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="' + prop.name + ' 生成接住"]')!.click());
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    await change(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-sound-anchor]')!, base.entry.layerId + ':' + property + ':333');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(editor.getSnapshot()!.project).toEqual(base.project);
    const plan = { startMs: 0, endMs: shot.durationMs, entries: [base.entry], nativeGroup: {
      anchor: { layerId: base.entry.layerId, property, timeMs: 333 },
      members: [{ kind: 'generated-catch' as const, layerId: prop.id, expectedReceipt: generatedCatchMemberReceipt(shot, prop.id)!,
        mode: 'follow' as const }],
    } };
    const expected = planOrdinaryPositionGroupRetime(base.project, shotId, plan);
    expect(onDraft.mock.lastCall?.[0]?.project.shots).toEqual(expected.project.shots);
    const sessionId = crypto.randomUUID();
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
    }), () => false);
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const response = run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId, session: state.data.session,
      expectedRevision: editor.getSnapshot()!.revision, edit: { kind: 'retime-position-group', preview: true, ...plan } });
    expect(response.ok, response.ok ? undefined : response.message).toBe(true);
    if (response.ok) expect(response.data.members).toEqual(expected.members.map(row => row.kind === 'position' ? { ...row, mode: 'follow' } : row));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editor.getSnapshot()!.project.shots).toEqual(expected.project.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(base.project);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('refuses a generated catch when the same prop X range is explicitly fixed, through formal Agent apply with zero writes', () => {
  const { project, shotId, input } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId), shot = base.project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === input.propId)!;
  const fixedKeys = prop.shotMotion!.tracks.find(track => track.property === property)!.keys.slice(0, 3);
  const plan = { startMs: 0, endMs: shot.durationMs, entries: [base.entry, {
    layerId: prop.id, property, expectedKeys: fixedKeys, mode: 'fixed' as const, offsetFrames: 0,
  }], nativeGroup: { members: [{ kind: 'generated-catch' as const, layerId: prop.id,
    expectedReceipt: generatedCatchMemberReceipt(shot, prop.id)!, mode: 'independent' as const, offsetFrames: 2 }] } };
  editor.open('/tmp/native-group-fixed-conflict.pandastage', base.project);
  shotStore.select(shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const revision = editor.getSnapshot()!.revision;
    const refused = run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId, session: state.data.session,
      expectedRevision: revision, edit: { kind: 'retime-position-group', preview: false, ...plan } });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toMatch(/固定|重复/);
    expect(editor.getSnapshot()!.project).toEqual(base.project);
    expect(editor.getSnapshot()!.revision).toBe(revision);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally { editor.clear(); }
});

it('reads only the current generated catch receipt through exact object query and applies the same formal Agent plan', () => {
  const { project, shotId, input } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId);
  const shot = base.project.shots.find(row => row.id === shotId)!;
  editor.open('/tmp/native-group-read.pandastage', base.project);
  shotStore.select(shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const query = (layerId: string) => {
      const response = run({ name: 'query', target: { kind: 'object', shotId, layerId } });
      if (!response.ok) throw Error(response.message);
      return response.data.object as { generatedCatch?: { expectedReceipt: string } };
    };
    expect(query(base.entry.layerId).generatedCatch).toBeUndefined();
    const info = query(input.propId).generatedCatch!;
    expect(info).toEqual({ expectedReceipt: expect.stringMatching(/^[a-f0-9]{64}$/), launchFrame: 6, gripFrame: 12, releaseFrame: 16,
      receiverId: input.second.actorId, handId: input.second.handId, markId: input.second.markId, timeDomain: 'shot-source-frames' });
    const plan = { startMs: 0, endMs: shot.durationMs, entries: [base.entry], nativeGroup: { members: [{
      kind: 'generated-catch' as const, layerId: input.propId, expectedReceipt: info.expectedReceipt, mode: 'independent' as const, offsetFrames: 2,
    }] } };
    const revision = editor.getSnapshot()!.revision;
    const call = (preview: boolean) => run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId, session: state.data.session,
      expectedRevision: revision, edit: { kind: 'retime-position-group', preview, ...plan } });
    const preview = call(true);
    expect(preview.ok, preview.ok ? undefined : preview.message).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(base.project);
    const adopted = call(false);
    expect(adopted.ok, adopted.ok ? undefined : adopted.message).toBe(true);
    if (adopted.ok && preview.ok) expect(adopted.data.members).toEqual(preview.data.members);
    expect(query(input.propId).generatedCatch).toMatchObject({ gripFrame: 14, releaseFrame: 18 });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(query(input.propId).generatedCatch).toEqual(info);
    expect(editor.getSnapshot()!.project).toEqual(base.project);
  } finally { editor.clear(); }
});

it('refuses new gaze with an unselected world particle anchored on the moved real eye part', () => {
  const f = buildBoneFixture(), [eye, head] = f.partIds;
  const located = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({ ...shot,
    camera: { mode: 'static', keys: [] }, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? {
      ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar },
    } : layer),
  })) });
  const base = ordinaryMember(located, f.shotId);
  const particles = setParticleEmitter(base.project, f.shotId, { emitter: {
    ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ff0000' }, space: 'world',
    startMs: frameTimeMs(8), lifetimeMs: 1200, anchor: { layerId: f.layerId, target: { kind: 'part', partId: eye! } },
  } });
  const original = structuredClone(particles.project);
  expect(() => planOrdinaryPositionGroupRetime(particles.project, f.shotId, {
    startMs: 0, endMs: frameTimeMs(17), entries: [base.entry], nativeGroup: { members: [{
      kind: 'new-gaze', mode: 'independent', offsetFrames: 2, gaze: {
        layerId: f.layerId, targetLayerId: IDS.layerAsset, originPartId: head!, eyePartIds: [eye!],
        headPartIds: [head!], headStartFrame: 6, endFrame: 14, leadFrames: 2,
        eyeTravel: 10, headTravel: 5, unavailable: 'hold',
      },
    }] },
  })).toThrow(/粒子.*部件/);
  expect(particles.project).toEqual(original);
});

it('settles a uniquely bound catch, its marker and pre-roll sound once with the native group through formal Agent, and reverses safely', async () => {
  const { project, shotId, input } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId);
  const audioId = crypto.randomUUID(), clipId = crypto.randomUUID();
  const audio = ProjectSchema.parse({ ...base.project, assets: [...base.project.assets, {
    id: audioId, kind: 'audio', name: '响点', relativePath: 'fx.wav', mimeType: 'audio/wav', durationMs: 1000,
  }], shots: base.project.shots.map(shot => shot.id !== shotId ? shot : { ...shot, audioClips: [{
    id: clipId, assetId: audioId, name: '响点', role: 'sfx', startMs: 380, endMs: 750, offsetMs: 0, volume: 1, syncPointSourceMs: 120,
  }] }) });
  const marked = setEffectMarker(audio, shotId, { name: '接住', timeMs: frameTimeMs(12) });
  const bound = bindEffectCue(marked.project, shotId, { name: '接住', driver: { kind: 'marker', id: marked.marker.id },
    layerIds: [input.propId], eventIds: [], audioClipIds: [clipId] }).project;
  const original = bound.shots.find(row => row.id === shotId)!;
  const clip = original.audioClips[0]!;
  editor.open('/tmp/native-group-bound.pandastage', bound);
  shotStore.select(shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const query = () => {
      const response = run({ name: 'query', target: { kind: 'object', shotId, layerId: input.propId } });
      if (!response.ok) throw Error(response.message);
      return (response.data.object as { generatedCatch: { expectedReceipt: string; gripFrame: number; releaseFrame: number } }).generatedCatch;
    };
    const info = query();
    const plan = { startMs: 0, endMs: original.durationMs, entries: [base.entry],
      soundGroup: { anchor: { layerId: base.entry.layerId, property, timeMs: frameTimeMs(12) }, clips: [{ expected: clip, mode: 'follow' as const }],
        markers: [marked.marker], authorizedLayerIds: [input.propId] },
      nativeGroup: { members: [{ kind: 'generated-catch' as const, layerId: input.propId, expectedReceipt: info.expectedReceipt, mode: 'follow' as const }] } };
    const revision = editor.getSnapshot()!.revision;
    const call = (draft: object, preview: boolean) => run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId,
      session: state.data.session, expectedRevision: editor.getSnapshot()!.revision, edit: { kind: 'retime-position-group', preview, ...draft } });
    const preview = call(plan, true);
    expect(preview.ok, preview.ok ? undefined : preview.message).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(bound);
    const refused = [
      { ...plan, soundGroup: { ...plan.soundGroup, authorizedLayerIds: [] } },
      { ...plan, nativeGroup: undefined },
      { ...plan, soundGroup: { ...plan.soundGroup, markerPolicies: [{ id: marked.marker.id, mode: 'independent', deltaMs: 84 }] } },
      { ...plan, protectedRanges: [{ startMs: 500, endMs: 700 }] },
    ];
    for (const invalid of refused) expect(call(invalid, false).ok).toBe(false);
    expect(editor.getSnapshot()!.revision).toBe(revision);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    if (preview.ok) {
      const rows = preview.data.members as Array<{ kind: string; id: string }>;
      expect(rows.filter(row => row.id === input.propId)).toEqual([expect.objectContaining({ kind: 'generated-catch', beforeMs: 500, afterMs: 583,
        evidence: expect.objectContaining({ cueId: original.effectCues![0]!.id }) })]);
    }
    // The existing controls expose the native and marker authorities
    // separately and require both before showing a valid candidate.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const selected: TimelineTimeSelectionRef[] = base.entry.expectedKeys.map(key => ({ kind: 'property-key',
      layerId: base.entry.layerId, target: { kind: 'layer', layerId: base.entry.layerId }, property, timeMs: key.timeMs }));
    selectionStore.setSelectedLayerIds([base.entry.layerId], base.entry.layerId);
    selectionStore.selectTimeItems(selected);
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), onDraft = vi.fn();
    const select = async (selector: string, value: string) => act(async () => {
      const el = host.querySelector<HTMLSelectElement>(selector)!;
      el.value = value; el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    try {
      await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
        snapshot: editor.getSnapshot()!, shot: original, layerId: base.entry.layerId, selected, onDraft,
      })));
      const findCheck = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.includes(label))!.querySelector<HTMLInputElement>('input[type=checkbox]')!;
      await act(async () => findCheck('接住 · 500ms · 标记').click());
      expect(host.querySelector('[data-conflict-code=layer-constrained]')).not.toBeNull();
      await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="道具 生成接住"]')!.click());
      expect(host.querySelector('[data-conflict-code=layer-constrained]')).toBeNull();
      await act(async () => findCheck('需额外授权 · 随标记“接住”同移：道具').click());
      await select('[data-testid=group-retime-protection]', 'none');
      await select('[data-testid=group-retime-sound-anchor]', base.entry.layerId + ':' + property + ':500');
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
      expect(host.querySelector('[role=alert]')).toBeNull();
      expect(onDraft.mock.lastCall?.[0]?.project.shots[0].audioClips[0]).toEqual({ ...clip, startMs: 463, endMs: 833 });
      expect(editor.getSnapshot()!.project).toEqual(bound);
    } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
    const adopted = call(plan, false);
    expect(adopted.ok, adopted.ok ? undefined : adopted.message).toBe(true);
    if (adopted.ok && preview.ok) expect(adopted.data.members).toEqual(preview.data.members);
    const updated = editor.getSnapshot()!.project.shots.find(row => row.id === shotId)!;
    expect(query()).toMatchObject({ gripFrame: 14, releaseFrame: 18 });
    expect(updated.audioClips[0]).toEqual({ ...clip, startMs: 463, endMs: 833 });
    expect(updated.timelineMarkers?.[0]?.timeMs).toBe(frameTimeMs(14));
    expect(updated.effectCues?.[0]?.lastDriverMs).toBe(frameTimeMs(14));
    expect(call(plan, false).ok).toBe(false); // stale original group cannot settle twice
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(bound);
    expect(query()).toEqual(info);
    // The cue planner's explicit fixed-audio policy still retains the native evidence.
    const locked = call({ ...plan, soundGroup: { ...plan.soundGroup, clips: [{ expected: clip, mode: 'fixed' }] } }, false);
    expect(locked.ok, locked.ok ? undefined : locked.message).toBe(true);
    const lockedShot = editor.getSnapshot()!.project.shots.find(row => row.id === shotId)!;
    expect(lockedShot.audioClips[0]).toEqual(clip);
    expect(lockedShot.effectCues?.[0]?.lockedAudioClipIds).toContain(clipId);
    expect(query()).toMatchObject({ gripFrame: 14, releaseFrame: 18 });
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(bound);
    // Reverse from the original in the same formal native direction.
    const reversed = { ...plan, entries: [{ ...base.entry, offsetFrames: -2 }] };
    const result = call(reversed, false);
    expect(result.ok, result.ok ? undefined : result.message).toBe(true);
    expect(query()).toMatchObject({ gripFrame: 10, releaseFrame: 14 });
    expect(editor.getSnapshot()!.project.shots[0]!.audioClips[0]).toEqual({ ...clip, startMs: 297, endMs: 667 });
  } finally { editor.clear(); }
});

it('rejects a mixed bound catch and receiver-moving cue in either marker order with zero writes', () => {
  const { project, shotId, input, sleevePart } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId);
  const marked = setEffectMarker(base.project, shotId, { name: '接住', timeMs: frameTimeMs(12) });
  const catchBound = bindEffectCue(marked.project, shotId, { name: '接住', driver: { kind: 'marker', id: marked.marker.id },
    layerIds: [input.propId], eventIds: [], audioClipIds: [] }).project;
  const receiverMarker = setEffectMarker(catchBound, shotId, { name: '移动接手者', timeMs: frameTimeMs(12) });
  const bound = bindEffectCue(receiverMarker.project, shotId, { name: '移动接手者', driver: { kind: 'marker', id: receiverMarker.marker.id },
    layerIds: [input.second.actorId], eventIds: [], audioClipIds: [] }).project;
  editor.open('/tmp/native-group-mixed.pandastage', bound);
  shotStore.select(shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const query = run({ name: 'query', target: { kind: 'object', shotId, layerId: input.propId } });
    if (!query.ok) throw Error(query.message);
    const info = (query.data.object as { generatedCatch: { expectedReceipt: string } }).generatedCatch;
    const revision = editor.getSnapshot()!.revision;
    const shot = bound.shots.find(row => row.id === shotId)!;
    for (const markers of [[marked.marker, receiverMarker.marker], [receiverMarker.marker, marked.marker]]) {
      const result = run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId, session: state.data.session,
        expectedRevision: revision, edit: { kind: 'retime-position-group', preview: false, startMs: 0, endMs: shot.durationMs,
          entries: [base.entry], soundGroup: { anchor: { layerId: base.entry.layerId, property, timeMs: frameTimeMs(12) },
            clips: [], markers, authorizedLayerIds: [input.propId, input.second.actorId] },
          nativeGroup: { members: [{ kind: 'generated-catch', layerId: input.propId, expectedReceipt: info.expectedReceipt, mode: 'follow' }] },
        } });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toMatch(/接手者.*依赖/);
      expect(editor.getSnapshot()!.project).toEqual(bound);
      expect(editor.getSnapshot()!.revision).toBe(revision);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
    }
    const gaze = run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId, session: state.data.session,
      expectedRevision: revision, edit: { kind: 'retime-position-group', preview: false, startMs: 0, endMs: shot.durationMs,
        entries: [base.entry], soundGroup: { anchor: { layerId: base.entry.layerId, property, timeMs: frameTimeMs(12) },
          clips: [], markers: [marked.marker], authorizedLayerIds: [input.propId] },
        nativeGroup: { members: [{ kind: 'generated-catch', layerId: input.propId, expectedReceipt: info.expectedReceipt, mode: 'follow' },
          { kind: 'new-gaze', mode: 'independent', offsetFrames: 2, gaze: {
            layerId: input.second.actorId, targetLayerId: base.entry.layerId, originPartId: sleevePart,
            eyePartIds: [], headPartIds: [sleevePart], headStartFrame: 6, endFrame: 16, leadFrames: 0,
            eyeTravel: 0, headTravel: 10, unavailable: 'hold',
          } }] },
      } });
    expect(gaze.ok).toBe(false);
    if (!gaze.ok) expect(gaze.message).toMatch(/接手者.*依赖/);
    expect(editor.getSnapshot()!.project).toEqual(bound);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally { editor.clear(); }
});

it('refuses a cue moving a same-image copy onto stage during a bound grip in either marker order', () => {
  const { project, shotId, input } = handoffFixture();
  const caught = planAuthoredPropCatch(project, shotId, { propId: input.propId, receiverId: input.second.actorId,
    handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
    flight: { startFrame: 6, liftPx: 60 } }).project;
  const base = ordinaryMember(caught, shotId);
  const shot = base.project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === input.propId)!;
  const copyId = crypto.randomUUID();
  // Still images have no startTimeMs; use the actual native stepped position
  // to bring the same asset from fully outside the viewport onto stage.
  const withCopy = ProjectSchema.parse({ ...base.project, shots: base.project.shots.map(row => row.id !== shotId ? row : {
    ...row, layers: [...row.layers, { ...prop, id: copyId, name: '另一份道具', x: 10000, y: 400,
      contactPasses: undefined, contactMarks: undefined, parentLayerId: undefined, parentAttachment: undefined, parentSpaceOffset: undefined,
      parentKeys: undefined, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: copyId }, property,
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'step' }, { timeMs: frameTimeMs(20), value: -9300, interpolationToNext: 'step' }] }] },
    }] }) });
  const marked = setEffectMarker(withCopy, shotId, { name: '接住', timeMs: frameTimeMs(12) });
  const catchBound = bindEffectCue(marked.project, shotId, { name: '接住', driver: { kind: 'marker', id: marked.marker.id },
    layerIds: [input.propId], eventIds: [], audioClipIds: [] }).project;
  const copyMarker = setEffectMarker(catchBound, shotId, { name: '副本道具进场', timeMs: frameTimeMs(20) });
  const bound = bindEffectCue(copyMarker.project, shotId, { name: '副本道具进场', driver: { kind: 'marker', id: copyMarker.marker.id },
    layerIds: [copyId], eventIds: [], audioClipIds: [] }).project;
  editor.open('/tmp/native-group-copy.pandastage', bound);
  shotStore.select(shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' });
    if (!state.ok) throw Error(state.message);
    const query = run({ name: 'query', target: { kind: 'object', shotId, layerId: input.propId } });
    if (!query.ok) throw Error(query.message);
    const info = (query.data.object as { generatedCatch: { expectedReceipt: string } }).generatedCatch;
    const revision = editor.getSnapshot()!.revision;
    for (const markers of [[marked.marker, copyMarker.marker], [copyMarker.marker, marked.marker]]) {
      const result = run({ name: 'layer.keyframe', shotId, layerId: base.entry.layerId, session: state.data.session,
        expectedRevision: revision, edit: { kind: 'retime-position-group', preview: false, startMs: 0, endMs: shot.durationMs,
          entries: [base.entry], soundGroup: { anchor: { layerId: base.entry.layerId, property, timeMs: frameTimeMs(12) },
            clips: [], markers, authorizedLayerIds: [input.propId, copyId],
            markerPolicies: [{ id: copyMarker.marker.id, mode: 'independent', deltaMs: frameTimeMs(16) - frameTimeMs(20) }] },
          nativeGroup: { members: [{ kind: 'generated-catch', layerId: input.propId, expectedReceipt: info.expectedReceipt, mode: 'follow' }] },
        } });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toMatch(/同素材.*依赖/);
      expect(editor.getSnapshot()!.project).toEqual(bound);
      expect(editor.getSnapshot()!.revision).toBe(revision);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
    }
    // An otherwise identical *different-image* visual cue is legal; the
    // final visibility validator sees the actual settled multitrack shot.
    const differentAsset = shot.layers.find(row => row.id === base.entry.layerId)!.source;
    const unrelated = ProjectSchema.parse({ ...bound, shots: bound.shots.map(row => row.id !== shotId ? row : {
      ...row, layers: row.layers.map(layer => layer.id !== copyId ? layer : { ...layer, source: differentAsset }),
    }) });
    const accepted = planOrdinaryPositionGroupRetime(unrelated, shotId, {
      startMs: 0, endMs: shot.durationMs, entries: [base.entry],
      soundGroup: { anchor: { layerId: base.entry.layerId, property, timeMs: frameTimeMs(12) },
        clips: [], markers: [marked.marker, copyMarker.marker], authorizedLayerIds: [input.propId, copyId],
        markerPolicies: [{ id: copyMarker.marker.id, mode: 'independent', deltaMs: frameTimeMs(16) - frameTimeMs(20) }] },
      nativeGroup: { members: [{ kind: 'generated-catch', layerId: input.propId, expectedReceipt: info.expectedReceipt, mode: 'follow' }] },
    });
    const candidate = accepted.project.shots.find(row => row.id === shotId)!;
    expect(candidate.layers.find(row => row.id === copyId)?.shotMotion?.tracks[0]?.keys.at(-1)?.timeMs).toBe(frameTimeMs(16));
    expect(candidate.layers.find(row => row.id === input.propId)?.contactPasses?.[0]?.catchTiming).toMatchObject({ frame: 14, releaseFrame: 18 });
    expect(editor.getSnapshot()!.project).toEqual(bound);
  } finally { editor.clear(); }
});

function listenerGroupFixture() {
  const base = buildProject();
  const shot = base.shots[0]!;
  const otherId = crypto.randomUUID(), assetId = crypto.randomUUID(), sfxId = crypto.randomUUID(), preludeId = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets,
    { id: assetId, kind: 'audio', name: '撞门', relativePath: 'assets/door.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: [{ ...shot, layers: [...shot.layers, { ...shot.layers.find(row => row.id === IDS.layerChar)!, id: otherId, name: '狗蛋' }],
      audioClips: [
        { id: sfxId, role: 'sfx', assetId, startMs: 400, endMs: 800, name: '撞门', syncPointSourceMs: 100, offsetMs: 0, volume: 1 },
        { id: preludeId, role: 'sfx', assetId, startMs: 0, endMs: 250, name: '前奏', offsetMs: 0, volume: 1 },
      ] }] });
  const ordinary = ordinaryMember(project, shot.id), third = ordinaryMember(ordinary.project, shot.id);
  const declaration = { scope: { sequenceId: null, occurrenceId: null, takeId: null, sourceFps: 24 },
    eventTrigger: { kind: 'sfx' as const, clipId: sfxId, anchor: 'sync-point' as const }, members: [
      { channel: 'expression' as const, listenerLayerId: IDS.layerChar, expressionId: IDS.expressionAngry,
        knowledge: 'heard' as const, holdFrames: 4, offsetFrames: 0 },
      { channel: 'expression' as const, listenerLayerId: otherId, expressionId: IDS.expressionAngry,
        knowledge: 'heard' as const, holdFrames: 4, offsetFrames: 3 },
    ] };
  return { project: third.project, shotId: shot.id, entry: ordinary.entry, thirdEntry: { ...third.entry, mode: 'fixed' as const, offsetFrames: 0 },
    declaration, otherId, sfxId };
}

it('retimes an exact native expression pair independently by three frames, keeps fixed actor/sound/third spore and later manual switch', () => {
  const f = listenerGroupFixture();
  let base = rehearseComicPerfCue(f.project, f.shotId, { listenerEnsemble: f.declaration });
  base = upsertExpressionEventAtTime(base, f.shotId, f.otherId, IDS.expressionAngry, frameTimeMs(30), () => crypto.randomUUID(), 'frame');
  const before = base.shots[0]!;
  const info = readGeneratedListenerExpressionMembers(base, f.shotId, f.otherId)[0]!;
  const fixed = readGeneratedListenerExpressionMembers(base, f.shotId, IDS.layerChar)[0]!;
  expect(info).toMatchObject({ startFrame: 15, restoreFrame: 19 });
  expect(fixed).toMatchObject({ startFrame: 12, restoreFrame: 16 });
  const plan = { startMs: 0, endMs: before.durationMs, entries: [f.entry, f.thirdEntry], soundGroup: {
    anchor: { layerId: f.entry.layerId, property, timeMs: 333 }, markers: [],
    clips: [{ expected: before.audioClips.find(row => row.id === f.sfxId)!, mode: 'fixed' as const }],
  }, nativeGroup: { members: [
    { kind: 'listener-expression' as const, layerId: f.otherId, beginEventId: info.beginEventId, expectedReceipt: info.expectedReceipt,
      mode: 'independent' as const, offsetFrames: 3 },
    { kind: 'listener-expression' as const, layerId: IDS.layerChar, beginEventId: fixed.beginEventId,
      expectedReceipt: fixed.expectedReceipt, mode: 'fixed' as const },
  ] } };
  const result = planOrdinaryPositionGroupRetime(base, f.shotId, plan);
  const after = result.project.shots[0]!;
  expect(after.timelineEvents.find(event => event.id === info.beginEventId)).toMatchObject({ startMs: 750, endMs: 750,
    comicListenerExpressionPair: { startMs: 750, restoreMs: 917, restoreEventId: info.restoreEventId } });
  expect(after.timelineEvents.find(event => event.id === info.restoreEventId)).toMatchObject({ startMs: 917, endMs: 917 });
  const nativeFace = (ms: number) => evaluateShotAtTime(after, ms, result.project).layers.find(row => row.id === f.otherId)?.currentExpressionId;
  expect([nativeFace(708), nativeFace(750), nativeFace(875), nativeFace(917), nativeFace(1250)]).toEqual([
    IDS.expressionNormal, IDS.expressionAngry, IDS.expressionAngry, IDS.expressionNormal, IDS.expressionAngry,
  ]);
  expect(after.timelineEvents.filter(event => event.id !== info.beginEventId && event.id !== info.restoreEventId))
    .toEqual(before.timelineEvents.filter(event => event.id !== info.beginEventId && event.id !== info.restoreEventId));
  expect(after.audioClips).toEqual(before.audioClips);
  expect(after.layers.find(row => row.id === f.thirdEntry.layerId)).toEqual(before.layers.find(row => row.id === f.thirdEntry.layerId));
  expect(result.members.find(row => row.kind === 'listener-expression' && row.id === f.otherId)).toMatchObject({ beforeMs: 625, afterMs: 750,
    beforeEndMs: 792, afterEndMs: 917, timeDomain: 'shot-source-ms' });
  expect(() => planOrdinaryPositionGroupRetime(base, f.shotId, { ...plan,
    protectedRanges: [{ startMs: 850, endMs: 950 }] })).toThrow(/保护/);
  const edited = upsertExpressionEventAtTime(base, f.shotId, f.otherId, IDS.expressionAngry, frameTimeMs(21), () => crypto.randomUUID(), 'frame');
  expect(() => planOrdinaryPositionGroupRetime(edited, f.shotId, plan)).toThrow(/表情|保护/);
  const stale = structuredClone(base);
  const key = stale.shots[0]!.timelineEvents.find(event => event.id === info.beginEventId)!;
  if (key.type === 'expression') key.expressionId = IDS.expressionNormal;
  expect(() => planOrdinaryPositionGroupRetime(stale, f.shotId, plan)).toThrow(/收据|表情/);
  const replaced = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => asset.id === IDS.assetChar2 ?
    { ...asset, relativePath: 'updated-face.png' } : asset) });
  expect(() => planOrdinaryPositionGroupRetime(replaced, f.shotId, plan)).toThrow(/收据|表情/);
  expect(planOrdinaryPositionGroupRetime(base, f.shotId, { startMs: 0, endMs: before.durationMs,
    entries: [{ ...f.entry, mode: 'fixed', offsetFrames: 0 }], nativeGroup: { members: [
      { kind: 'listener-expression', layerId: f.otherId, beginEventId: info.beginEventId, expectedReceipt: info.expectedReceipt, mode: 'fixed' },
    ] } }).project).toBe(base);
});

it.each([-2, 4])('keeps the three-frame reaction delay when a trimmed private sound and its listener both move %i frames', offsetFrames => {
  const f = listenerGroupFixture(), shot = f.project.shots[0]!;
  const layers = new LayerService();
  const control = layers.createControl(f.project, shot.id);
  const parented = layers.setParent(control.project, shot.id, f.otherId, control.layer.id, 0);
  const scope = { sequenceId: crypto.randomUUID(), occurrenceId: crypto.randomUUID() };
  const repeated = ProjectSchema.parse({ ...parented, activeEditorialSequenceId: scope.sequenceId,
    editorialSequences: [{ id: scope.sequenceId, name: '重复出场', occurrences: [
      { id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs },
      { id: scope.occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 1250 },
    ] }] });
  const project = planComicListenerOccurrence(repeated, shot.id, { ...f.declaration, scope: {
    ...scope, takeId: null, sourceFps: 24, privateOccurrence: true,
  } }).project;
  const info = readGeneratedListenerExpressionMembers(project, shot.id, f.otherId, scope)[0]!;
  expect(info).toMatchObject({ startFrame: 15, restoreFrame: 19 });
  const clipped = structuredClone(project);
  clipped.editorialSequences![0]!.occurrences[1]!.sourceInMs = 458; // Cuts the sound's lead-in.
  expect(readGeneratedListenerExpressionMembers(clipped, shot.id, f.otherId, scope)).toEqual([]);
  const anchor = { layerId: f.entry.layerId, property, timeMs: 333 };
  const expected = shot.audioClips.find(row => row.id === f.sfxId)!;
  const plan = { ...scope, startMs: 0, endMs: 1250, entries: [{ ...f.entry, offsetFrames }, f.thirdEntry],
    soundGroup: { anchor, markers: [], clips: [{ expected, mode: 'follow' as const }] },
    nativeGroup: { anchor, members: [{ kind: 'listener-expression' as const, mode: 'follow' as const,
      layerId: f.otherId, beginEventId: info.beginEventId, expectedReceipt: info.expectedReceipt }] } };
  const { project: result } = planOrdinaryPositionGroupRetime(project, shot.id, plan);
  const [first, second] = editorialClock(editorialView(result, scope.sequenceId)).spans;
  expect(result.shots).toEqual(repeated.shots);
  expect(first!.shot).toEqual(parented.shots[0]);
  expect(second!.shot.layers.find(row => row.id === f.otherId)?.parentLayerId).toBe(control.layer.id);
  const moved = second!.shot.audioClips.find(row => row.id === f.sfxId)!;
  expect(moved.startMs + moved.syncPointSourceMs!).toBe(frameTimeMs(12 + offsetFrames));
  expect(readGeneratedListenerExpressionMembers(result, shot.id, f.otherId, scope)[0]).toMatchObject({
    startFrame: 15 + offsetFrames, restoreFrame: 19 + offsetFrames,
  });
  expect(() => planOrdinaryPositionGroupRetime(project, shot.id, { ...plan, soundGroup: {
    ...plan.soundGroup, clips: [{ expected, mode: 'independent', deltaMs: -42 }],
  } })).toThrow();
});

it('uses B2 actual private occurrence pair through exact Agent query/plan/one Undo without touching source or first appearance', () => {
  const f = listenerGroupFixture(), shot = f.project.shots[0]!;
  const sequenceId = crypto.randomUUID(), firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  const repeated = ProjectSchema.parse({ ...f.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [
      { id: firstId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: shot.durationMs },
      { id: secondId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: shot.durationMs },
    ] }] });
  const privateProject = planComicListenerOccurrence(repeated, f.shotId, { ...f.declaration, scope: {
    sequenceId, occurrenceId: secondId, takeId: null, sourceFps: 24, privateOccurrence: true,
  } }).project;
  const spans = (model: typeof repeated) => editorialClock(editorialView(model, sequenceId)).spans;
  const before = spans(privateProject);
  editor.open('/tmp/listener-group-private.pandastage', privateProject); shotStore.select(f.shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' }); if (!state.ok) throw Error(state.message);
    const query = run({ name: 'query', target: { kind: 'object', shotId: f.shotId, layerId: f.otherId, sequenceId, occurrenceId: secondId } });
    if (!query.ok) throw Error(query.message);
    const info = (query.data.object as { generatedListenerExpressions: ReturnType<typeof readGeneratedListenerExpressionMembers> }).generatedListenerExpressions[0]!;
    expect(info).toMatchObject({ startFrame: 15, restoreFrame: 19 });
    expect(readGeneratedListenerExpressionMembers(privateProject, f.shotId, f.otherId, { sequenceId, occurrenceId: firstId })).toEqual([]);
    const plan = { sequenceId, occurrenceId: secondId, startMs: 0, endMs: shot.durationMs, entries: [{ ...f.entry, offsetFrames: 3 }],
      nativeGroup: { anchor: { layerId: f.entry.layerId, property, timeMs: 333 }, members: [{ kind: 'listener-expression' as const,
        layerId: f.otherId, beginEventId: info.beginEventId, expectedReceipt: info.expectedReceipt, mode: 'follow' as const }] } };
    const revision = editor.getSnapshot()!.revision;
    const call = (preview: boolean) => run({ name: 'layer.keyframe', shotId: f.shotId, layerId: f.entry.layerId, session: state.data.session,
      expectedRevision: revision, edit: { kind: 'retime-position-group', preview, ...plan } });
    const preview = call(true); expect(preview.ok, preview.ok ? undefined : preview.message).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(privateProject);
    const applied = call(false); expect(applied.ok, applied.ok ? undefined : applied.message).toBe(true);
    const revised = editor.getSnapshot()!.project;
    const after = spans(ProjectSchema.parse(JSON.parse(JSON.stringify(revised))));
    expect(revised.shots).toEqual(privateProject.shots);
    expect(after[0]!.shot).toEqual(before[0]!.shot);
    expect(after[1]!.shot.timelineEvents.find(row => row.id === info.beginEventId)?.startMs).toBe(750);
    expect(after[1]!.shot.timelineEvents.find(row => row.id === info.restoreEventId)?.startMs).toBe(917);
    expect(after[1]!.shot.audioClips).toEqual(before[1]!.shot.audioClips);
    expect(after[1]!.shot.timelineEvents.filter(row => row.layerId === IDS.layerChar)).toEqual(before[1]!.shot.timelineEvents.filter(row => row.layerId === IDS.layerChar));
    expect(call(false).ok).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(privateProject);
  } finally { editor.clear(); }
});

it('selects the actual private expression pair in the existing group GUI and previews/undoes only that appearance', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const f = listenerGroupFixture(), shot = f.project.shots[0]!;
  const sequenceId = crypto.randomUUID(), firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  const repeated = ProjectSchema.parse({ ...f.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '第二次出场', occurrences: [
      { id: firstId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: shot.durationMs },
      { id: secondId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: shot.durationMs },
    ] }] });
  const project = planComicListenerOccurrence(repeated, f.shotId, { ...f.declaration, scope: {
    sequenceId, occurrenceId: secondId, takeId: null, sourceFps: 24, privateOccurrence: true,
  } }).project;
  const info = readGeneratedListenerExpressionMembers(project, f.shotId, f.otherId, { sequenceId, occurrenceId: secondId })[0]!;
  editor.open('/tmp/group-expression-gui.pandastage', project); shotStore.select(f.shotId);
  selectionStore.setSelectedLayerIds([f.entry.layerId], f.entry.layerId);
  const selected: TimelineTimeSelectionRef[] = f.entry.expectedKeys.map(key => ({ kind: 'property-key', layerId: f.entry.layerId,
    target: { kind: 'layer', layerId: f.entry.layerId }, property, timeMs: key.timeMs }));
  selectionStore.selectTimeItems(selected);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), onDraft = vi.fn();
  const choose = async (control: HTMLSelectElement, value: string) => act(async () => { control.value = value; control.dispatchEvent(new Event('change', { bubbles: true })); });
  try {
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot, layerId: f.entry.layerId, selected, onDraft,
    })));
    await choose([...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('指定出场'))!.querySelector('select')!, sequenceId + ':' + secondId);
    await choose(host.querySelector<HTMLSelectElement>('select[aria-label="狗蛋 独立表情事件对"]')!, info.beginEventId);
    const strategy = host.querySelector<HTMLSelectElement>('select[aria-label="狗蛋 原生改时策略"]')!;
    await choose(strategy, 'independent');
    const shiftInput = strategy.parentElement!.parentElement!.querySelector('input[type=number]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(shiftInput, '3');
      shiftInput.dispatchEvent(new Event('input', { bubbles: true }));
      shiftInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await choose(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(editor.getSnapshot()!.project).toEqual(project);
    const draft = onDraft.mock.lastCall?.[0];
    expect(draft?.timeMs).toBe(750);
    expect(draft?.project.shots[0]!.timelineEvents.find((row: { id: string }) => row.id === info.beginEventId).startMs).toBe(750);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    const after = editor.getSnapshot()!.project;
    expect(after.shots).toEqual(project.shots);
    const spans = (model: typeof project) => editorialClock(editorialView(model, sequenceId)).spans;
    expect(spans(after)[0]!.shot).toEqual(spans(project)[0]!.shot);
    expect(spans(after)[1]!.shot.timelineEvents.find(row => row.id === info.beginEventId)?.startMs).toBe(750);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(project);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

function manualCameraFixture() {
  const f = listenerGroupFixture();
  const keys = [0, 4, 8, 20].map((frame, index) => ({
    timeMs: frameTimeMs(frame), centerX: 400 + 40 * index, centerY: 300, zoom: 1, rotationDeg: 0,
    interpolationToNext: 'linear' as const,
  }));
  const project = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({
    ...shot, camera: { mode: 'manual', keys },
  })) });
  const marked = setEffectMarker(project, f.shotId, { name: '机位响点', timeMs: frameTimeMs(8) });
  const bound = bindAuthoredEffectCue(marked.project, f.shotId, {
    name: '机位', driver: { kind: 'marker', id: marked.marker.id }, layerIds: [], eventIds: [],
    audioClipIds: [f.sfxId], cameraKeyTimes: keys.slice(1, 3).map(key => key.timeMs),
  });
  return { ...f, project: bound.project, keys, marker: marked.marker, cue: bound.cue };
}

it('retimes real authored camera and marker once with ordinary motion, fixed sound and discrete expression', () => {
  const f = manualCameraFixture();
  const base = rehearseComicPerfCue(f.project, f.shotId, { listenerEnsemble: f.declaration });
  const before = base.shots[0]!;
  const keys = f.keys.slice(1, 3);
  const proof = readManualCameraGroup(base, f.shotId, keys.map(key => key.timeMs))!;
  const { expectedKeys, expectedReceipt } = proof;
  expect(expectedKeys).toEqual(keys);
  const pair = readGeneratedListenerExpressionMembers(base, f.shotId, f.otherId)[0]!;
  const plan = { startMs: 0, endMs: before.durationMs, entries: [f.entry, f.thirdEntry],
    soundGroup: { anchor: { layerId: f.entry.layerId, property, timeMs: frameTimeMs(8) },
      clips: [{ expected: before.audioClips.find(row => row.id === f.sfxId)!, mode: 'fixed' as const }],
      markers: [f.marker] },
    nativeGroup: { members: [{ kind: 'listener-expression' as const, layerId: f.otherId, beginEventId: pair.beginEventId,
      expectedReceipt: pair.expectedReceipt, mode: 'independent' as const, offsetFrames: 3 }],
      camera: { expectedKeys, expectedReceipt, mode: 'independent' as const, offsetFrames: 3 } } };
  const result = planOrdinaryPositionGroupRetime(base, f.shotId, plan);
  const after = result.project.shots[0]!;
  expect(after.camera!.keys).toEqual([f.keys[0], { ...keys[0], timeMs: frameTimeMs(7) }, { ...keys[1], timeMs: frameTimeMs(11) }, f.keys[3]]);
  expect(after.effectCues!.find(cue => cue.id === f.cue.id)).toMatchObject({
    lastDriverMs: frameTimeMs(10), cameraKeyTimes: [frameTimeMs(7), frameTimeMs(11)],
  });
  expect(after.audioClips).toEqual(before.audioClips);
  expect(after.timelineEvents.find(row => row.id === pair.beginEventId)?.startMs).toBe(frameTimeMs(18));
  expect(after.layers.find(row => row.id === f.thirdEntry.layerId)).toEqual(before.layers.find(row => row.id === f.thirdEntry.layerId));
  expect(result.members.find(row => row.kind === 'manual-camera')).toMatchObject({ beforeMs: frameTimeMs(4), afterMs: frameTimeMs(7) });
  const fixed = planOrdinaryPositionGroupRetime(base, f.shotId, { ...plan, nativeGroup: { ...plan.nativeGroup,
    camera: { expectedKeys, expectedReceipt, mode: 'fixed' } } }).project.shots[0]!;
  expect(fixed.camera).toEqual(before.camera);
  expect(fixed.effectCues!.find(cue => cue.id === f.cue.id)?.cameraKeyTimes).toEqual(keys.map(key => key.timeMs));
  expect(() => planOrdinaryPositionGroupRetime(base, f.shotId, { ...plan, protectedRanges: [{ startMs: 1, endMs: 50 }] })).toThrow(/保护/);
  expect(() => planOrdinaryPositionGroupRetime(base, f.shotId, { ...plan, nativeGroup: { ...plan.nativeGroup,
    camera: { expectedKeys, expectedReceipt, mode: 'independent', offsetFrames: 13 } } })).toThrow(/未选|边界/);
  expect(readManualCameraGroup(base, f.shotId, [keys[0]!.timeMs])).toBeUndefined();
  const auto = ProjectSchema.parse({ ...base, shots: [{ ...before, camera: { ...before.camera!, mode: 'speaker-focus' } }] });
  expect(readManualCameraGroup(auto, f.shotId, keys.map(key => key.timeMs))).toBeUndefined();
});

it('uses the real Agent query, private camera Take, preview and single Undo', () => {
  const f = manualCameraFixture(), shot = f.project.shots[0]!;
  const sequenceId = crypto.randomUUID(), firstId = crypto.randomUUID(), secondId = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...f.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '机位私有出场', occurrences: [
      { id: firstId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: shot.durationMs },
      { id: secondId, shotId: f.shotId, sourceInMs: 0, sourceOutMs: shot.durationMs },
    ] }] });
  editor.open('/tmp/camera-group-private.pandastage', project); shotStore.select(f.shotId);
  const sessionId = crypto.randomUUID();
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = run({ name: 'state' }); if (!state.ok) throw Error(state.message);
    const query = run({ name: 'query', target: { kind: 'manual-camera-group', shotId: f.shotId, sequenceId, occurrenceId: secondId,
      keyTimes: f.keys.slice(1, 3).map(key => key.timeMs) } });
    if (!query.ok) throw Error(query.message);
    const { expectedKeys, expectedReceipt } = query.data as NonNullable<ReturnType<typeof readManualCameraGroup>>;
    const plan = { sequenceId, occurrenceId: secondId, startMs: 0, endMs: shot.durationMs, entries: [f.entry],
      nativeGroup: { anchor: { layerId: f.entry.layerId, property, timeMs: frameTimeMs(8) }, members: [],
        camera: { expectedKeys, expectedReceipt, mode: 'follow' } } };
    const revision = editor.getSnapshot()!.revision;
    const call = (preview: boolean) => run({ name: 'layer.keyframe', shotId: f.shotId, layerId: f.entry.layerId,
      session: state.data.session, expectedRevision: revision, edit: { kind: 'retime-position-group', preview, ...plan } });
    expect(call(true).ok).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(project);
    const applied = call(false); expect(applied.ok, applied.ok ? undefined : applied.message).toBe(true);
    const revised = editor.getSnapshot()!.project;
    const spans = (model: typeof project) => editorialClock(editorialView(model, sequenceId)).spans;
    const after = spans(ProjectSchema.parse(JSON.parse(JSON.stringify(revised))));
    expect(revised.shots).toEqual(project.shots);
    expect(after[0]!.shot).toEqual(spans(project)[0]!.shot);
    expect(after[1]!.shot.camera!.keys.map(key => key.timeMs)).toEqual([0, frameTimeMs(6), frameTimeMs(10), frameTimeMs(20)]);
    expect(after[1]!.shot.audioClips).toEqual(shot.audioClips);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(project);
  } finally { editor.clear(); }
});

it('selects real camera keys in the existing GUI, previews and adopts once', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const f = manualCameraFixture(), shot = f.project.shots[0]!;
  editor.open('/tmp/camera-group-gui.pandastage', f.project); shotStore.select(f.shotId);
  selectionStore.setSelectedLayerIds([f.entry.layerId], f.entry.layerId);
  const selected: TimelineTimeSelectionRef[] = f.entry.expectedKeys.map(key => ({ kind: 'property-key',
    layerId: f.entry.layerId, target: { kind: 'layer', layerId: f.entry.layerId }, property, timeMs: key.timeMs }));
  selectionStore.selectTimeItems(selected);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host), onDraft = vi.fn();
  const choose = async (control: HTMLSelectElement, value: string) => act(async () => { control.value = value; control.dispatchEvent(new Event('change', { bubbles: true })); });
  try {
    await act(async () => root.render(createElement(OrdinaryGroupRetimeControls, {
      snapshot: editor.getSnapshot()!, shot, layerId: f.entry.layerId, selected, onDraft,
    })));
    for (const key of f.keys.slice(1, 3)) {
      await act(async () => host.querySelector<HTMLInputElement>(`input[aria-label="手动机位键 ${key.timeMs}ms"]`)!.click());
    }
    await choose(host.querySelector<HTMLSelectElement>('select[aria-label="机位改时策略"]')!, 'independent');
    await choose(host.querySelector<HTMLSelectElement>('[data-testid=group-retime-protection]')!, 'none');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-preview]')!.click());
    expect(host.querySelector('[role=alert]')?.textContent).toBeUndefined();
    expect(editor.getSnapshot()!.project).toEqual(f.project);
    expect(onDraft.mock.lastCall?.[0]?.timeMs).toBe(frameTimeMs(6));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid=group-retime-adopt]')!.click());
    expect(editor.getSnapshot()!.project.shots[0]!.camera!.keys.map(key => key.timeMs)).toEqual([0, frameTimeMs(6), frameTimeMs(10), frameTimeMs(20)]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project).toEqual(f.project);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
