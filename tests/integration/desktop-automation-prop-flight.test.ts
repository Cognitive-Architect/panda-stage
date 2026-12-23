import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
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
