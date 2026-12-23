import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectSchema } from '../../src/domain/models/project';
import { bindEffectCue, followEffectCues, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../src/domain/services/EffectCueRetimeService';
import { planAuthoredPropCatch } from '../../src/domain/services/PropHandoffService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { handoffFixture } from '../helpers/propHandoffFixture';

it('generates and previews an editable catch arc across a hard cut and reopens exact native ownership', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-flight-'));
  const root = path.join(dir, '抛接.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '抛接' });
    const { project, shotId, input } = handoffFixture();
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const duration = project.shots.find(row => row.id === shotId)!.durationMs;
    await projects.save(root, { ...project, id: created.project.id, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '抛接', occurrences: [{ id: occurrenceId, shotId,
        sourceInMs: 0, sourceOutMs: duration }] }] });
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!, sessionId = randomUUID(), preview = vi.fn(() => true);
    const commandInput = { propId: input.propId, receiverId: input.second.actorId, handId: input.second.handId,
      markId: input.second.markId, frame: 12, releaseFrame: 16,
      flight: { startFrame: 6, liftPx: 60, editorialCut: { sequenceId, occurrenceId, frame: 9 } } };
    const run = (name: 'prop.handoff.catch.plan' | 'prop.handoff.catch.apply') => executeDesktopAutomation(
      DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000,
        sessionId, command: { name, session: { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: before.revision, shotId, input: commandInput,
          ...(name.endsWith('.plan') && { previewInEditor: true }) } }), preview);
    expect(run('prop.handoff.catch.plan')).toMatchObject({ ok: true, data: { status: 'planned', previewed: true,
      generatedFlight: { startFrame: 6 }, split: { sequenceId, leftOccurrenceId: occurrenceId, cutSequenceTime: frameTimeMs(9) } } });
    expect(editor.getSnapshot()).toBe(before);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(run('prop.handoff.catch.apply')).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    const spans = editorialClock(reopened).spans;
    expect(spans.map(span => [span.sourceInMs, span.sourceOutMs])).toEqual([[0, frameTimeMs(9)], [frameTimeMs(9), duration]]);
    const left = spans[0]!.shot.layers.find(row => row.id === input.propId)!;
    const assetId = left.source.kind === 'asset' && left.source.assetId;
    for (const [index, span] of spans.entries()) {
      const props = span.shot.layers.filter(row => row.source.kind === 'asset' && row.source.assetId === assetId);
      expect(props).toHaveLength(1);
      const layer = props[0]!;
      const frame = index ? 12 : 8;
      expect(evaluateShotAtTime(span.shot, frameTimeMs(frame), reopened).layers.find(row => row.id === layer.id)?.visible).toBe(true);
      expect(!!resolveLayerParentBindingAtTime(layer, frameTimeMs(frame)).parentLayerId).toBe(Boolean(index));
      expect(layer.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs === frameTimeMs(9)))).toBe(true);
    }
    expect(reopened.characters).toEqual(before.project.characters);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});

it('retimes a proved local generated catch by two frames via native effects command, keeping the launch and locked slap', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-catch-retime-'));
  const root = path.join(dir, '鸡腿戏.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '鸡腿戏' });
    const fixture = handoffFixture(), { shotId, input } = fixture;
    const catchMs = frameTimeMs(12), nextMs = frameTimeMs(14), delta = nextMs - catchMs;
    const soundAsset = randomUUID(), fixed = randomUUID(), following = randomUUID(), unrelated = randomUUID();
    const base = ProjectSchema.parse({ ...fixture.project, id: created.project.id,
      assets: [...fixture.project.assets, { id: soundAsset, kind: 'audio', name: '笑点音效', mimeType: 'audio/wav', durationMs: 500, relativePath: 'assets/impact.wav' }],
      shots: fixture.project.shots.map(shot => shot.id !== shotId ? shot : { ...shot, audioClips: [
        { id: fixed, assetId: soundAsset, name: '巴掌声', startMs: frameTimeMs(6), endMs: frameTimeMs(6) + 100, offsetMs: 0, volume: 1, role: 'sfx' },
        { id: following, assetId: soundAsset, name: '接住声', startMs: catchMs, endMs: catchMs + 100, offsetMs: 0, volume: 0.7, role: 'sfx' },
        { id: unrelated, assetId: soundAsset, name: '其他笑点', startMs: frameTimeMs(20), endMs: frameTimeMs(20) + 100, offsetMs: 0, volume: 0.9, role: 'sfx' },
      ] }),
    });
    const generated = planAuthoredPropCatch(base, shotId, { propId: input.propId, receiverId: input.second.actorId, handId: input.second.handId,
      markId: input.second.markId, frame: 12, releaseFrame: 16, flight: { startFrame: 6, liftPx: 60 } });
    const marked = setEffectMarker(generated.project, shotId, { name: '接住鸡腿', timeMs: catchMs });
    const bound = bindEffectCue(marked.project, shotId, { name: '接住鸡腿', driver: { kind: 'marker', id: marked.marker.id },
      layerIds: [input.propId], eventIds: [], audioClipIds: [fixed, following], lockedAudioClipIds: [fixed] });
    await projects.save(root, bound.project);
    const saved = (await projects.openReadOnly(root)).project;
    editor.open(root, saved);
    const prior = editor.getSnapshot()!, sessionId = randomUUID();
    const getShot = (project: typeof saved) => project.shots.find(row => row.id === shotId)!;
    const getProp = (project: typeof saved) => getShot(project).layers.find(row => row.id === input.propId)!;
    const at = (project: typeof saved, frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(getShot(project), frameTimeMs(frame), project)
      .layers.find(row => row.id === input.propId)!);
    expect(getProp(saved).contactPasses?.[0]).toMatchObject({ kind: 'catch', catchTiming: { frame: 12, releaseFrame: 16 } });
    const run = (name: 'effects.retime.plan' | 'effects.retime.apply', targetTimeMs: number) => executeDesktopAutomation(
      DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000,
        sessionId, command: { name, session: { sessionId, projectId: prior.project.id, instanceId: editor.getProjectInstanceId() },
          expectedRevision: editor.getSnapshot()!.revision, shotId, cueId: bound.cue.id, targetTimeMs } }), () => false);
    expect(run('effects.retime.plan', nextMs)).toMatchObject({ ok: true, data: { wouldChange: true, conflicts: [],
      following: [{ kind: 'contact', id: input.propId, beforeMs: catchMs, afterMs: nextMs }, { kind: 'contact', id: input.propId, beforeMs: frameTimeMs(16), afterMs: frameTimeMs(18) }, { kind: 'audio', id: following }],
      fixed: [{ kind: 'audio', id: fixed }, { kind: 'contact', id: input.propId, beforeMs: frameTimeMs(6), afterMs: frameTimeMs(6) }] } });
    expect(editor.getSnapshot()).toBe(prior);
    // A raw driver move cannot bypass the verified catch replan.
    const raw = setEffectMarker(saved, shotId, { ...marked.marker, timeMs: nextMs }).project;
    expect(() => followEffectCues(saved, raw)).toThrow(/接住重排/);
    // A new manual interior key in the extended flight must remain untouched.
    const edited = ProjectSchema.parse({ ...saved, shots: saved.shots.map(shot => shot.id !== shotId ? shot : { ...shot,
      layers: shot.layers.map(layer => layer.id !== input.propId ? layer : { ...layer, shotMotion: { ...layer.shotMotion,
        tracks: layer.shotMotion!.tracks.map(track => track.property !== 'transform.offsetX' ? track : { ...track,
          keys: [...track.keys, { timeMs: frameTimeMs(13), value: 42, interpolationToNext: 'linear' }].sort((a, b) => a.timeMs - b.timeMs) }) } }) }) });
    const conflict = planEffectCueRetime(edited, shotId, bound.cue.id, nextMs);
    expect(conflict.receipt.conflicts).toHaveLength(1);
    expect(conflict.project).toBe(edited);
    const editedGeneratedKey = ProjectSchema.parse({ ...saved, shots: saved.shots.map(shot => shot.id !== shotId ? shot : { ...shot,
      layers: shot.layers.map(layer => layer.id !== input.propId ? layer : { ...layer, shotMotion: { ...layer.shotMotion,
        tracks: layer.shotMotion!.tracks.map(track => track.property !== 'transform.offsetX' ? track : { ...track,
          keys: track.keys.map(key => key.timeMs === frameTimeMs(9) ? { ...key, value: Number(key.value) + 1 } : key) }) } }) }) });
    const editedGeneratedConflict = planEffectCueRetime(editedGeneratedKey, shotId, bound.cue.id, nextMs);
    expect(editedGeneratedConflict.receipt.conflicts[0]).toContain('手修');
    expect(editedGeneratedConflict.project).toBe(editedGeneratedKey);

    expect(run('effects.retime.apply', frameTimeMs(5))).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editor.getSnapshot()).toBe(prior);
    expect(run('effects.retime.apply', nextMs)).toMatchObject({ ok: true, data: { changed: true } });
    const applied = editor.getSnapshot()!.project, prop = getProp(applied);
    expect(prop.contactPasses?.[0]).toMatchObject({ kind: 'catch', catchTiming: { frame: 14, releaseFrame: 18 } });
    expect(at(applied, 6).tx).toBeCloseTo(at(saved, 6).tx);
    expect(at(applied, 6).ty).toBeCloseTo(at(saved, 6).ty);
    expect([12, 13, 14, 15, 17, 18].map(frame => resolveLayerParentBindingAtTime(prop, frameTimeMs(frame)).parentLayerId ?? null))
      .toEqual([null, null, input.second.actorId, input.second.actorId, input.second.actorId, null]);
    expect(getShot(applied).layers.filter(row => row.id !== input.propId)).toEqual(getShot(saved).layers.filter(row => row.id !== input.propId));
    expect(getShot(applied).audioClips).toEqual(getShot(saved).audioClips.map(clip => clip.id === following ?
      { ...clip, startMs: clip.startMs + delta, endMs: clip.endMs + delta } : clip));
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(saved);
    expect(editor.redo()).toBe(true);
    await projects.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await projects.openReadOnly(root)).project;
    expect(getProp(reopened).contactPasses).toEqual(prop.contactPasses);
    expect(getShot(reopened).audioClips).toEqual(getShot(applied).audioClips);
    expect(planEffectCueRetime(reopened, shotId, bound.cue.id, frameTimeMs(16)).receipt.conflicts).toEqual([]);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
