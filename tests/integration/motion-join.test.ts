import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildProject, IDS } from '../unit/domain/testProject';
import { ProjectService } from '../../src/main/services/ProjectService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';

it('auditions, rejects, restores and reopens a six-frame join without changing the hit, voice or mouth cue', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'motion-join-'));
  try {
    const root = path.join(dir, 'shot.pandastage');
    const project = buildProject();
    const shot = project.shots[0]!;
    const layer = shot.layers[1]!;
    layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
      keys: [0, 500, 1000, 1500].map((timeMs, i) => ({
        timeMs, value: [0, 6, 28, 0][i]!, interpolationToNext: i === 1 ? 'step' : 'linear',
      })) }] };
    shot.timelineMarkers = [{ id: crypto.randomUUID(), name: '击中', timeMs: 1000 }];
    const actor = shot.layers.find(l => l.source.kind === 'character')!;
    shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'mouth-cue', layerId: actor.id,
      state: 'open', startMs: 833, endMs: 833 });
    shot.dialogues.push({ id: crypto.randomUUID(), text: '接住', startMs: 200, endMs: 1500, speakerLayerId: actor.id,
      characterId: IDS.character, voiceProfileId: project.voiceProfiles[0]!.id, subtitleStyleId: IDS.subtitle });
    let fresh = true;
    const service = new ProjectService({ createId: () => {
      if (!fresh) return crypto.randomUUID();
      fresh = false;
      return project.id;
    } });
    await service.create(root, { name: project.name });
    editor.open(root, project);
    const sessionId = crypto.randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const before = editor.getSnapshot()!;
    const input = { layerId: layer.id, trackIndex: 0, atFrame: 24, frames: 6, style: 'natural',
      space: [{ kind: 'pause', fromFrame: 18, untilFrame: 24 }] };
    const run = (name: string, options = {}) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: crypto.randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 10000,
      command: { name: 'motion.join.' + name, session, shotId: shot.id, expectedRevision: before.revision, input, ...options },
    }), () => true);
    const trial = run('plan', { previewInEditor: true });
    if (!trial.ok) throw Error(trial.message);
    const { signature } = trial.data;
    expect(trial.data.previewed).toBe(true);
    expect(run('review', { signature, reject: true }).ok).toBe(true);
    expect(run('plan', { previewInEditor: true })).toMatchObject({ data: { rejected: true, previewed: false } });
    expect(run('apply', { signature }).ok).toBe(false);
    expect(run('review', { signature, reject: false }).ok).toBe(true);
    expect(editor.getSnapshot()).toBe(before);
    expect(run('apply', { signature }).ok).toBe(true);
    expect(run('apply', { signature }).ok).toBe(false);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(project.shots);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    const reopened = (await service.openReadOnly(root)).project.shots[0]!;
    expect(reopened.layers[1]!.shotMotion!.tracks[0]!.keys).toContainEqual(expect.objectContaining({ timeMs: 875, value: 17 }));
    expect(reopened.dialogues).toEqual(shot.dialogues);
    expect(reopened.timelineEvents).toEqual(shot.timelineEvents);
    expect(reopened.timelineMarkers).toEqual(shot.timelineMarkers);
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
