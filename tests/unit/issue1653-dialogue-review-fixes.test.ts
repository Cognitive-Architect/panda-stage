import { describe, expect, it } from 'vitest';
import {
  DialogueService, ProjectSchema, evaluateShotAtTime, projectShotDialogueVisual,
  applyMouthPoseDraft, setManualMouthPose,
} from '../../src/domain';
import { layoutSubtitleStack, subtitleStackNeedsRoom } from '../../src/shared/preview/subtitle-layout';
import { buildProject, IDS } from './domain/testProject';

const LONG = '10000000-0000-4000-8000-000000000221';
const SHORT = '10000000-0000-4000-8000-000000000222';
const B = '60000000-0000-4000-8000-000000000220';
const REST = '20000000-0000-4000-8000-000000000221';
const OPEN = '20000000-0000-4000-8000-000000000222';
function setup(mode: 'one' | 'two' = 'one') {
  const project = buildProject();
  project.assets.push(...[
    { id: LONG, durationMs: 2200, name: '长句' }, { id: SHORT, durationMs: 500, name: '短句' },
  ].map(asset => ({ ...asset, kind: 'audio' as const, relativePath: `assets/${asset.id}.wav`,
    mimeType: 'audio/wav' as const, sha256: 'b'.repeat(64) })));
  project.characters[0]!.mouthPoseSet = {
    driveMode: 'mouth-poses', restPoseId: REST,
    poses: [
      { id: REST, name: '静止', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: OPEN, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
    ],
    analyzerMapping: { rest: REST, closed: REST, open: OPEN, round: OPEN, wide: OPEN },
  };
  if (mode === 'two') {
    const shot = project.shots[0]!;
    shot.layers.push({ ...shot.layers.find(({ id }) => id === IDS.layerChar)!, id: B, zIndex: 7, name: 'B' });
  }
  const service = new DialogueService();
  return { project: service.createManyTimedWithAudio(project, {
    shotId: IDS.shot, lines: [{ text: '测试', characterId: IDS.character, audioAssetId: LONG, startMs: 0, endMs: 1500 }],
  }).project, service };
}

describe('#1653 dialogue protection', () => {
  it('keeps the exact manual performance when auto duration contracts on replacing the recording', () => {
    const { project, service } = setup();
    const line = project.shots[0]!.dialogues[0]!;
    const id = crypto.randomUUID();
    const authored = setManualMouthPose(project, IDS.shot, IDS.layerChar, id, {
      dialogueId: line.id, poseId: OPEN, startMs: 700, endMs: 1200,
    });
    const generated = applyMouthPoseDraft(authored, {
      shotId: IDS.shot, dialogueId: line.id, layerId: IDS.layerChar, startMs: 0, endMs: 1500,
    }, [{ startMs: 0, endMs: 1500, category: 'rest' }], () => crypto.randomUUID());
    const replaced = service.bindAudio(generated, { shotId: IDS.shot, dialogueId: line.id, assetId: SHORT });
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(replaced)));
    expect(saved.shots[0]!.dialogues[0]).toMatchObject({ startMs: 0, endMs: 500 });
    expect(saved.shots[0]!.timelineEvents).toEqual([{
      id, type: 'mouth-pose', origin: 'manual', layerId: IDS.layerChar, poseId: OPEN, startMs: 700, endMs: 1200,
    }]);
  });

  it('requires one persistent occurrence, ignores legacy generated poses on a sibling, and clears stale auto events on rebind', () => {
    const { project, service } = setup('two');
    const shot = project.shots[0]!;
    const line = shot.dialogues[0]!;
    const fromA = { shotId: shot.id, dialogueId: line.id, layerId: IDS.layerChar, startMs: 0, endMs: 1000 };
    const segments = [{ startMs: 0, endMs: 1000, category: 'open' as const }];
    expect(() => applyMouthPoseDraft(project, fromA, segments, () => crypto.randomUUID())).toThrow(/绑定具体/u);
    const bound = service.update(project, { shotId: shot.id, dialogueId: line.id, speakerLayerId: IDS.layerChar });
    const generated = applyMouthPoseDraft(bound, fromA, segments, () => crypto.randomUUID());
    const generatedShot = generated.shots[0]!;
    const stale = ProjectSchema.parse({
      ...generated, shots: [{ ...generatedShot, timelineEvents: [
        ...generatedShot.timelineEvents, { ...generatedShot.timelineEvents[0]!, layerId: B, id: crypto.randomUUID() },
      ] }],
    });
    const staged = stale.shots[0]!;
    const layers = projectShotDialogueVisual(stale, staged, evaluateShotAtTime(staged, 400, stale)).layers;
    expect(layers.find(({ id }) => id === IDS.layerChar)?.mouthPose?.id).toBe(OPEN);
    expect(layers.find(({ id }) => id === B)?.mouthPose?.id).toBe(REST);
    const changed = service.update(generated, { shotId: shot.id, dialogueId: line.id, speakerLayerId: B });
    expect(changed.shots[0]!.timelineEvents).toHaveLength(0);
  });

  it('edits a shared recording by copy-on-write with independent subtitle and playback/source times', () => {
    const { project, service } = setup();
    const shot = project.shots[0]!;
    const original = shot.dialogues[0]!;
    const sibling = { ...original, id: crypto.randomUUID() };
    const prepared = ProjectSchema.parse({ ...project, shots: [{ ...shot, dialogues: [
      { ...original, audioDurationMode: 'manual', subtitleWindow: { startMs: 200, endMs: 1800 } },
      sibling,
    ] }] });
    const edited = service.editBoundAudio(prepared, {
      shotId: shot.id, dialogueId: original.id, startMs: 850, sourceStartMs: 500, sourceEndMs: 1000,
    });
    const [a, b] = edited.shots[0]!.dialogues;
    expect(a).toMatchObject({ startMs: 0, endMs: 1500, subtitleWindow: { startMs: 200, endMs: 1800 } });
    expect(a!.audioClipId).not.toBe(b!.audioClipId);
    expect(edited.shots[0]!.audioClips[0]).toEqual(shot.audioClips[0]);
    expect(edited.shots[0]!.audioClips[1]).toMatchObject({ assetId: LONG, startMs: 850, endMs: 1350, offsetMs: 500 });
    expect(b).toEqual(sibling);
    expect(() => service.editBoundAudio(edited, {
      shotId: shot.id, dialogueId: original.id, startMs: 2700, sourceStartMs: 500, sourceEndMs: 1000,
    })).toThrow(/超出镜头/u);
    expect(service.editBoundAudio(edited, {
      shotId: shot.id, dialogueId: original.id, startMs: 850, sourceStartMs: 500, sourceEndMs: 1000,
    })).toBe(edited);
  });

  it('reserves explicit caption positions, avoids them automatically, and reports collisions without dropping text', () => {
    const lines = [{ id: 'auto', text: '自动避让' }, { id: 'pin', text: '手动底部', anchorY: 1 }];
    const [pinned, free] = layoutSubtitleStack(lines, 1080);
    expect(pinned?.id).toBe('pin');
    expect(pinned!.y + pinned!.height).toBe(1040);
    expect(free!.y + free!.height).toBeLessThan(pinned!.y);
    const conflict = [...lines, { id: 'pin2', text: '保留内容', anchorY: 1 }];
    expect(subtitleStackNeedsRoom(conflict, 1080)).toBe(true);
    expect(layoutSubtitleStack(conflict, 1080).map(({ text }) => text)).toEqual(['手动底部', '保留内容', '自动避让']);
  });
});
