import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { scanAssetReferences } from '../../src/domain/validators/referenceScanner';
import { buildProject, IDS } from './domain/testProject';

const A = '10000000-0000-4000-8000-000000000071';
const B = '10000000-0000-4000-8000-000000000072';

describe('source-only Dialogue voice preparation', () => {
  it('persists a trimmed source without playback and creates a real clip only when arranged', () => {
    const base = buildProject();
    base.assets.push(...[A, B].map((id, index) => ({
      id, kind: 'audio' as const, name: `voice-${index}.wav`, mimeType: 'audio/wav' as const,
      relativePath: `assets/voice-${index}.wav`, durationMs: index ? 1200 : 2000,
    })));
    const service = new DialogueService();
    const draftProject = service.create(base, {
      shotId: IDS.shot, characterId: IDS.character, text: '录音先选好了', pointTimeMs: 400,
      prepareAudio: { assetId: A, sourceStartMs: 200, sourceEndMs: 950 },
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(draftProject)));
    const before = reopened.shots[0]!;
    const line = before.dialogues[0]!;
    expect(line).toMatchObject({ startMs: 400, endMs: 400, preparedAudio: { assetId: A, sourceStartMs: 200, sourceEndMs: 950 } });
    expect(line.audioClipId).toBeUndefined();
    expect(before.audioClips).toEqual([]);
    expect(scanAssetReferences(reopened, A)).toContainEqual(expect.objectContaining({ kind: 'dialogue-audio' }));
    expect(() => service.arrange(reopened, {
      shotId: before.id, dialogueId: line.id, frameSpanMs: 42, startMs: 2500,
    })).toThrow(/镜头放不下/u);
    const arranged = service.arrange(reopened, { shotId: before.id, dialogueId: line.id, frameSpanMs: 42, startMs: 600 });
    expect(arranged.shots[0]!.audioClips).toMatchObject([{ assetId: A, startMs: 600, endMs: 1350, offsetMs: 200 }]);
    expect(arranged.shots[0]!.dialogues[0]).toMatchObject({ startMs: 600, endMs: 1350, audioDurationMode: 'auto' });
    expect(arranged.shots[0]!.dialogues[0]!.preparedAudio).toBeUndefined();

    const rebound = service.bindAudio(arranged, { shotId: before.id, dialogueId: line.id, assetId: B });
    expect(rebound.shots[0]!.dialogues[0]).toMatchObject({ startMs: 600, endMs: 1800, audioDurationMode: 'auto' });
    const manual = service.setTiming(rebound, { shotId: before.id, dialogueId: line.id, startMs: 600, endMs: 1400 });
    const replaced = service.bindAudio(manual, { shotId: before.id, dialogueId: line.id, assetId: A });
    expect(replaced.shots[0]!.dialogues[0]).toMatchObject({ startMs: 600, endMs: 1400, audioDurationMode: 'manual' });
    expect(replaced.assets).toEqual(base.assets);
  });
});
