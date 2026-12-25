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
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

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
