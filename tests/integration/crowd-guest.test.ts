import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { planCrowdReaction } from '../../src/domain/actions/crowd-reaction';
import { ProjectSchema } from '../../src/domain/models/project';
import { resolveLayerCharacter } from '../../src/domain/selectors/layerCharacterAppearance';
import { characterAppearanceSlots } from '../../src/domain/services/CharacterAppearanceService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { crowdReactionFixture } from '../helpers/crowdReactionFixture';
import { IDS } from '../unit/domain/testProject';

it('gives just one real group member a line and a private replacement, registers on request and reopens for a second edit', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'guest-'));
  const root = path.join(folder, 'crowd.pandastage');
  try {
    const files = new ProjectService();
    const created = await files.create(root, { name: '酒楼排演' });
    const { project, ids, actionId, shotId, partIds } = crowdReactionFixture(3);
    const source = project.assets.find(row => row.id === IDS.assetChar)!;
    const hand = { ...source, id: crypto.randomUUID(), name: '攥拳', relativePath: 'assets/hand.png', sha256: 'c'.repeat(64) };
    const other = { ...hand, id: crypto.randomUUID(), name: '摊手', relativePath: 'assets/palm.png', sha256: 'd'.repeat(64) };
    const second = { ...project.shots[0]!, id: crypto.randomUUID(), name: '不改的后镜', layers: project.shots[0]!.layers.map(l => ({
      ...l, id: crypto.randomUUID() })), backgroundLayerId: null, timelineEvents: [], dialogues: [], audioClips: [] };
    const base = ProjectSchema.parse({ ...project, id: created.project.id, shots: [...project.shots, second], assets: [...project.assets, hand, other] });
    const arranged = planCrowdReaction(base, shotId, { kind: 'arrange', members: ids.map(layerId => ({ layerId, actionId })),
      firstFrame: 0, gapFrames: 2, durationFrames: 8, direction: 'left-right' });
    if (arranged.receipt.kind !== 'arrange') throw Error('expected a group');
    const layerId = ids[1]!, partId = partIds[0]!;
    const cast = arranged.project;
    editor.open(root, cast);
    const line = { text: '客官，留步。', startMs: 1000, endMs: 1960 };
    const first = planCrowdReaction(cast, shotId, { kind: 'guest', frame: 14, controllerId: arranged.receipt.controllerId,
      layerId, parts: [{ partId, assetId: hand.id }], line });
    expect(editor.getSnapshot()!.project.shots).toEqual(cast.shots);
    editor.editProject(() => first.project, '升配角');
    const adopted = editor.getSnapshot()!.project;
    const shot = adopted.shots[0]!;
    expect(shot.dialogues.at(-1)).toMatchObject({ text: line.text, speakerLayerId: layerId });
    expect(shot.timelineEvents).toEqual(cast.shots[0]!.timelineEvents);
    expect(shot.layers.filter(row => row.id !== layerId)).toEqual(cast.shots[0]!.layers.filter(row => row.id !== layerId));
    expect(adopted.characters).toEqual(cast.characters);
    expect(adopted.shots[1]).toEqual(cast.shots[1]);
    expect(shot.layers.find(row => row.id === layerId)?.characterAppearance?.partImages?.[partId]).toMatchObject({ assetId: hand.id });
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(cast.shots);
    expect(editor.redo()).toBe(true);
    await files.save(root, editor.getSnapshot()!.project);
    const reopened = (await files.openReadOnly(root)).project;
    const result = planCrowdReaction(reopened, shotId, { kind: 'guest', frame: 23, layerId,
      parts: [{ partId, assetId: other.id }], registerAs: '酒楼常客' });
    const updated = result.project.shots[0]!.layers.find(row => row.id === layerId)!;
    expect(characterAppearanceSlots(resolveLayerCharacter(result.project, updated)!)[0]!.assetId).toBe(other.id);
    expect(result.project.characters).toHaveLength(cast.characters.length + 1);
    expect(characterAppearanceSlots(result.project.characters.at(-1)!)[0]!.assetId).toBe(other.id);
    expect(result.project.characters.slice(0, -1)).toEqual(cast.characters);
    expect(result.project.shots[1]).toEqual(cast.shots[1]);
    expect(result.project.shots[0]!.dialogues).toEqual(reopened.shots[0]!.dialogues);
    const fitted = planCrowdReaction(reopened, shotId, { kind: 'guest', frame: 23, layerId, registerAs: '攥拳客人',
      parts: [{ partId, assetId: other.id, fit: { before: { x: 100, y: 90, width: 40, height: 40 },
        after: { x: 150, y: 100, width: 40, height: 40 } } }] });
    const selected = fitted.project.shots[0]!.layers.find(row => row.id === layerId)!;
    expect(selected.characterPartOverrides?.[partId]?.visual?.alignment).toMatchObject({ tx: -50, ty: -10 });
    expect(characterAppearanceSlots(fitted.project.characters.at(-1)!)[0]!.assetId).toBe(other.id);
    expect(fitted.project.shots[1]).toEqual(cast.shots[1]);
  } finally { editor.clear(); await rm(folder, { recursive: true, force: true }); }
});
