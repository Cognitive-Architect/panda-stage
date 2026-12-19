import { describe, expect, it } from 'vitest';
import { ProjectSchema } from '../../../src/domain/models/project';
import { resolveActiveSkinIdAtTime } from '../../../src/domain/selectors/layerCharacterAppearance';
import { planAppearanceTurn } from '../../../src/domain/services/AppearanceTurnService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { appearanceTurnFixture } from '../../helpers/appearanceTurnFixture';

describe('bounded native appearance turn', () => {
  it('changes actual art without touching source definition, contact, camera or the authored pose; can move the same pair', () => {
    const { project, input, shotId } = appearanceTurnFixture();
    const plan = planAppearanceTurn(project, shotId, input);
    expect(plan).toMatchObject({ status: 'planned', maxFootPx: 0, gazeStatus: 'verified', maxHeadingDeg: 0 });
    if (plan.status !== 'planned') throw new Error('fixture angle missing');
    expect(plan.maxGripPx).toBeLessThan(0.1);
    expect(plan.project.characters).toEqual(project.characters);
    const original = project.shots.find(row => row.id === shotId)!;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const changed = reopened.shots.find(row => row.id === shotId)!;
    expect(changed.layers).toEqual(JSON.parse(JSON.stringify(original.layers)));
    expect(changed.camera).toEqual(original.camera);
    const layer = changed.layers.find(row => row.id === input.layerId)!;
    const character = reopened.characters.find(row => layer.source.kind === 'character' && row.id === layer.source.characterId);
    const skin = (frame: number) => resolveActiveSkinIdAtTime(character, layer, changed.timelineEvents, frameTimeMs(frame));
    expect([skin(6), skin(7), skin(12), skin(13)]).toEqual([null, input.skinId, input.skinId, null]);
    const moved = planAppearanceTurn(reopened, shotId, { ...input, switchFrame: 9, endFrame: 15,
      retime: { switchEventId: plan.switchEventId, restoreEventId: plan.restoreEventId, oldSwitchFrame: 7, oldEndFrame: 13 } });
    if (moved.status !== 'planned') throw new Error('fixture angle missing');
    expect(moved.switchEventId).toBe(plan.switchEventId);
    expect(moved.restoreEventId).toBe(plan.restoreEventId);
    expect(moved.project.shots.find(row => row.id === shotId)?.timelineEvents.filter(row => row.type === 'character-skin')
      .map(row => row.startMs)).toEqual([frameTimeMs(9), frameTimeMs(15)]);
  });

  it('reports missing angle and refuses a false gaze or an incompatible layer-depth contact', () => {
    const { project, input, shotId } = appearanceTurnFixture();
    const absent = planAppearanceTurn(project, shotId, { ...input, skinId: undefined });
    expect(absent).toMatchObject({ status: 'missing-angle', alternatives: [{ id: input.skinId }] });
    expect(() => planAppearanceTurn(project, shotId, { ...input, look: { ...input.look, turnedAxisDeg: 70 } })).toThrow('头向');
    const away = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shotId ? row : { ...row,
      layers: row.layers.map(layer => layer.id === input.supports[0]!.layerId ? { ...layer, depth: 5 } : layer),
    }) });
    expect(() => planAppearanceTurn(away, shotId, input)).toThrow('同深度');
  });
  it('does not edit a source shared by two editorial appearances', () => {
    const { project, input, shotId } = appearanceTurnFixture();
    const repeated = ProjectSchema.parse({ ...project, editorialSequences: [{ id: crypto.randomUUID(), name: '重复出镜',
      occurrences: [1, 2].map(() => ({ id: crypto.randomUUID(), shotId, sourceInMs: 0, sourceOutMs: 1000 })),
    }] });
    expect(() => planAppearanceTurn(repeated, shotId, input)).toThrow('被多个出镜');
  });

  it('refuses retiming either a native effect driver or follower rather than pruning that linkage', () => {
    const { project, input, shotId } = appearanceTurnFixture();
    const planned = planAppearanceTurn(project, shotId, input);
    if (planned.status !== 'planned') throw new Error('fixture angle missing');
    for (const linkedAsDriver of [true, false]) {
      const markerId = crypto.randomUUID();
      const linked = ProjectSchema.parse({ ...planned.project, shots: planned.project.shots.map(shot => shot.id !== shotId ? shot : {
        ...shot, timelineMarkers: [{ id: markerId, name: '声画拍点', timeMs: frameTimeMs(7) }],
        effectCues: [{ id: crypto.randomUUID(), name: '连动闪光',
          driver: linkedAsDriver ? { kind: 'event', id: planned.switchEventId, edge: 'start' } : { kind: 'marker', id: markerId },
          lastDriverMs: frameTimeMs(7), layerIds: [input.look.targetLayerId],
          eventIds: linkedAsDriver ? [] : [planned.restoreEventId], audioClipIds: [],
        }],
      }) });
      const cue = linked.shots.find(row => row.id === shotId)?.effectCues?.[0];
      expect(cue?.name).toBe('连动闪光');
      expect(() => planAppearanceTurn(linked, shotId, { ...input, switchFrame: 9, endFrame: 15,
        retime: { switchEventId: planned.switchEventId, restoreEventId: planned.restoreEventId, oldSwitchFrame: 7, oldEndFrame: 13 } }))
        .toThrow('绑定效果或对白');
      expect(linked.shots.find(row => row.id === shotId)?.effectCues?.[0]).toBe(cue);
    }
  });

  it('keeps valid contact results but does not verify gaze when only the torso remains visible during the turn', () => {
    const { project, input, shotId } = appearanceTurnFixture();
    const original = project.characters.find(character => character.mode === 'adaptive-parts' && character.skins?.some(skin => skin.id === input.skinId));
    const headPartId = original?.mode === 'adaptive-parts'
      ? original.bones?.find(bone => bone.id === input.look.headBoneId)?.partId : undefined;
    if (!headPartId) throw new Error('fixture head missing');
    const fixture = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === input.layerId ? { ...layer,
        characterPartOverrides: { [headPartId]: { opacity: 0 } },
      } : layer),
    })), characters: project.characters.map(character => {
      if (character.mode !== 'adaptive-parts' || !character.skins?.some(skin => skin.id === input.skinId)) return character;
      const bodyPartId = character.parts.find(part => !character.bones!.some(bone => bone.partId === part.partId))!.partId;
      return { ...character, skins: character.skins.map(skin => {
        if (skin.id !== input.skinId) return skin;
        const headImage = skin.partImages![headPartId]!;
        return { ...skin, partImages: { ...skin.partImages, [bodyPartId]: headImage } };
      }) };
    }) });
    expect(planAppearanceTurn(fixture, shotId, { ...input, look: { ...input.look, turnedAxisDeg: 70 } }))
      .toMatchObject({ status: 'planned', maxFootPx: 0, gazeStatus: 'needs-review', maxHeadingDeg: null });
  });

  it('rejects a side image on an invisible head and a hand/foot pivot with no visible drawn limb', () => {
    const { project, input, shotId } = appearanceTurnFixture();
    const character = project.characters.find(row => row.mode === 'adaptive-parts')!;
    if (character.mode !== 'adaptive-parts') throw new Error('fixture rig missing');
    for (const boneId of [input.look.headBoneId, input.grip.handBoneId, input.supports[0]!.boneId]) {
      const partId = character.bones?.find(row => row.id === boneId)?.partId;
      if (!partId) throw new Error('fixture limb missing');
      const hidden = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
        ...shot, layers: shot.layers.map(layer => layer.id === input.layerId ? {
          ...layer, characterPartOverrides: { [partId]: { opacity: 0 } },
        } : layer),
      }) });
      expect(() => planAppearanceTurn(hidden, shotId, input)).toThrow(boneId === input.look.headBoneId ? '正式可见的图像部件' : '部件不可见');
    }
  });

});
