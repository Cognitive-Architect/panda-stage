import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  assignCharacterSkinToTargets,
  applyUniversalMotionRetarget,
  previewCharacterDefinitionReplacement,
  classifyCharacterCompatibility,
  createCharacterPartAnimationClip,
  CharacterMotionService,
  LayerService,
  evaluateShotAtTime,
  replaceCharacterDefinitionInPlace,
  resolveLayerCharacter,
  retargetCharacterMotion,
  scanAssetReferences,
  setCharacterDefaultSkin,
  setCharacterSemanticSlotRoles,
  upsertCharacterSkin,
  upsertCharacterSkinEvent,
  validateStructureMapping,
} from '../../src/domain';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const SKIN_SUMMER_ID = '00000000-0000-4000-8000-000000000g01'.replace('g', 'a');
const SKIN_WINTER_ID = '00000000-0000-4000-8000-000000000a02';
const ASSET_SUMMER_COAT = '00000000-0000-4000-8000-000000000a11';
const ASSET_WINTER_COAT = '00000000-0000-4000-8000-000000000a12';
const BONE_A_ARM = '00000000-0000-4000-8000-000000000a21';
const BONE_A_TAIL = '00000000-0000-4000-8000-000000000a22';
const BONE_B_ARM = '00000000-0000-4000-8000-000000000a23';
const CHAR_B_ID = '00000000-0000-4000-8000-000000000a31';
const PART_B_BODY = '00000000-0000-4000-8000-000000000a41';
const LAYER_B_ID = '00000000-0000-4000-8000-000000000a51';

function buildCutGProject() {
  const fixture = buildBoneFixture();
  const baseWithBones = withBones(fixture.project, fixture.characterId, [
    { id: BONE_A_ARM, name: 'right-arm', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 10 } },
    { id: BONE_A_TAIL, name: 'tail-only-on-a', parentBoneId: BONE_A_ARM, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
  ]);

  const charA = baseWithBones.characters.find((c) => c.id === fixture.characterId)!;
  if (charA.mode !== 'adaptive-parts') throw new Error('Expected adaptive-parts char');
  const part0 = charA.parts[0]!;
  const origAsset = baseWithBones.assets.find((a) => a.id === part0.assetId)!;
  if (origAsset.kind !== 'image') throw new Error('Expected image asset');

  const summerAsset = {
    ...origAsset,
    id: ASSET_SUMMER_COAT,
    name: 'Summer Coat',
    relativePath: 'assets/summer-coat.png',
  };
  const winterAsset = {
    ...origAsset,
    id: ASSET_WINTER_COAT,
    name: 'Winter Coat',
    relativePath: 'assets/winter-coat.png',
  };

  const voiceBId = '00000000-0000-4000-8000-000000000a61';
  const voiceA = baseWithBones.voiceProfiles.find((v) => v.id === charA.defaultVoiceProfileId)!;
  const voiceB = {
    ...structuredClone(voiceA),
    id: voiceBId,
    characterId: CHAR_B_ID,
    name: 'Voice B',
  };

  // Second compatible character B with semantic slot 'body' & bone 'right-arm' (different rest angle 25 deg!)
  const charB = {
    ...structuredClone(charA),
    id: CHAR_B_ID,
    name: 'Character B',
    defaultVoiceProfileId: voiceBId,
    parts: [
      {
        ...structuredClone(part0),
        partId: PART_B_BODY,
        displayName: 'B Body',
      },
    ],
    bones: [
      { id: BONE_B_ARM, name: 'right-arm', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 25 } },
    ],
    semanticSlotRoles: { [PART_B_BODY]: 'body' as const },
    actions: undefined,
    bodyPoses: undefined,
    controllers: undefined,
    faceBinding: undefined,
    armChain: undefined,
    armChains: undefined,
    vectorSkins: undefined,
  };

  const layerA = baseWithBones.shots[0]!.layers.find((l) => l.id === fixture.layerId)!;
  const layerB = {
    ...structuredClone(layerA),
    id: LAYER_B_ID,
    name: 'Character B Instance',
    source: { kind: 'character' as const, characterId: CHAR_B_ID },
    x: 1300,
    zIndex: 12,
  };

  const project = ProjectSchema.parse({
    ...baseWithBones,
    assets: [...baseWithBones.assets, summerAsset, winterAsset],
    characters: [...baseWithBones.characters, charB],
    voiceProfiles: [...baseWithBones.voiceProfiles, voiceB],
    shots: [
      {
        ...baseWithBones.shots[0]!,
        durationMs: 4000,
        layers: [...baseWithBones.shots[0]!.layers, layerB],
      },
    ],
  });

  return {
    project: setCharacterSemanticSlotRoles(project, fixture.characterId, { [part0.partId]: 'body' }),
    shotId: baseWithBones.shots[0]!.id,
    charAId: fixture.characterId,
    charBId: CHAR_B_ID,
    layerAId: fixture.layerId,
    layerBId: LAYER_B_ID,
    partA0: part0,
  };
}

describe('C02 Cut G: Skins, Timeline Skin Switch, In-Place Character Swap & Motion Retargeting (U16–U18, Q67–Q78)', () => {
  it('U16/Q68/Q70/Q75/Q77: creates named skins, assigns per-instance, switches on timeline via evaluateShotAtTime & protects skin assets', () => {
    const { project: base, shotId, charAId, layerAId, partA0 } = buildCutGProject();

    // Create two named skins mapping partA0.partId to summer & winter coat assets
    let project = upsertCharacterSkin(
      base,
      charAId,
      {
        id: SKIN_SUMMER_ID,
        name: '夏装',
        partImages: {
          [partA0.partId]: {
            kind: 'image',
            assetId: ASSET_SUMMER_COAT,
            imageMapping: partA0.imageMapping!,
          },
        },
      },
      { setAsDefault: true },
    );
    project = upsertCharacterSkin(project, charAId, {
      id: SKIN_WINTER_ID,
      name: '冬装',
      partImages: {
        [partA0.partId]: {
          kind: 'image',
          assetId: ASSET_WINTER_COAT,
          imageMapping: partA0.imageMapping!,
        },
      },
    });

    // Reference scanner protects skin image assets!
    expect(scanAssetReferences(project, ASSET_SUMMER_COAT).length).toBeGreaterThan(0);
    expect(scanAssetReferences(project, ASSET_WINTER_COAT).length).toBeGreaterThan(0);

    // Instance inherits defaultSkin (Summer) -> resolved part image is ASSET_SUMMER_COAT
    const layer0 = project.shots[0]!.layers.find((l) => l.id === layerAId)!;
    const resolvedDefault = resolveLayerCharacter(project, layer0);
    expect(
      resolvedDefault?.mode === 'adaptive-parts' &&
        resolvedDefault.parts.find((p) => p.partId === partA0.partId)?.assetId,
    ).toBe(ASSET_SUMMER_COAT);

    // Schedule timeline skin switch: at 1000ms -> Winter, at 2000ms -> null (restore default Summer)
    project = upsertCharacterSkinEvent(project, shotId, layerAId, 1000, SKIN_WINTER_ID).project;
    project = upsertCharacterSkinEvent(project, shotId, layerAId, 2000, null).project;

    const eval500 = evaluateShotAtTime(project.shots[0]!, 500, project);
    const eval1500 = evaluateShotAtTime(project.shots[0]!, 1500, project);
    const eval2500 = evaluateShotAtTime(project.shots[0]!, 2500, project);

    expect(eval500.layers.find((l) => l.id === layerAId)?.activeSkinId).toBe(SKIN_SUMMER_ID);
    expect(eval1500.layers.find((l) => l.id === layerAId)?.activeSkinId).toBe(SKIN_WINTER_ID);
    expect(eval2500.layers.find((l) => l.id === layerAId)?.activeSkinId).toBe(SKIN_SUMMER_ID);

    // Resolving character with evaluated activeSkinId at 1500ms projects Winter Coat without mutating character identity!
    const layer1500 = project.shots[0]!.layers.find((l) => l.id === layerAId)!;
    const resolved1500 = resolveLayerCharacter(
      project,
      layer1500,
      eval1500.layers.find((l) => l.id === layerAId)?.activeSkinId,
    );
    expect(resolved1500?.id).toBe(charAId);
    expect(
      resolved1500?.mode === 'adaptive-parts' &&
        resolved1500.parts.find((p) => p.partId === partA0.partId)?.assetId,
    ).toBe(ASSET_WINTER_COAT);

    // Q77: Explicit instance skin assignment + changing defaultSkin doesn't clobber explicit instance skin
    project = assignCharacterSkinToTargets(project, [{ shotId, layerId: layerAId }], SKIN_WINTER_ID).project;
    project = setCharacterDefaultSkin(project, charAId, null);
    const explicitLayer = project.shots[0]!.layers.find((l) => l.id === layerAId)!;
    expect(explicitLayer.characterAppearance?.skinId).toBe(SKIN_WINTER_ID);
  });

  it('previews ambiguity, replaces a placed actor with an editable universal action, and keeps both maps after reopening', () => {
    const { project, shotId, charAId, charBId, layerAId, layerBId, partA0 } = buildCutGProject();
    const alternateArm = '00000000-0000-4000-8000-000000000a24';
    const motionId = '00000000-0000-4000-8000-000000000a25';
    const left = project.characters.find(item => item.id === charAId)!;
    const right = project.characters.find(item => item.id === charBId)!;
    if (left.mode !== 'adaptive-parts' || right.mode !== 'adaptive-parts') throw new Error('Missing actors');
    const [arm, tail] = left.bones!;
    const [targetArm] = right.bones!;
    const authored = ProjectSchema.parse({ ...project, characters: project.characters.map(item =>
      item.id === charAId ? { ...left, bones: [
        { ...arm, semanticSlot: 'upperArm.R', length: 40 },
        { ...tail, semanticSlot: 'tail', length: 30 },
      ] } : item.id === charBId ? { ...right, bones: [
        { ...targetArm, semanticSlot: 'upperArm.R', length: 20 },
        { ...targetArm, id: alternateArm, parentBoneId: targetArm!.id, inheritRotation: false, semanticSlot: 'upperArm.R', length: 20 },
      ] } : item), universalMotions: [{
        id: motionId, name: '递件', category: 'custom', durationMs: 1000,
        referenceSkeleton: [
          { slot: 'upperArm.R', parentSlot: null, length: 40, restLocal: { x: 0, y: 0, rotationDeg: 10 } },
          { slot: 'tail', parentSlot: 'upperArm.R', length: 30, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
        ], rootMotion: { hasTranslation: false, defaultMode: 'preserve' },
        channels: [
          { slot: 'upperArm.R', property: 'transform.offsetX', keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'step' }, { timeMs: 1000, value: 10, interpolationToNext: 'linear' }] },
          { slot: 'upperArm.R', property: 'transform.offsetY', keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 10, interpolationToNext: 'linear' }] },
          { slot: 'tail', property: 'transform.rotationDeg', keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value: 25, interpolationToNext: 'linear' }] },
        ],
      }] });
    const placed = applyUniversalMotionRetarget(authored, motionId, { shotId, layerId: layerAId, startMs: 0, endMs: 1500 });
    const sessionId = '00000000-0000-4000-8000-000000000a26';
    const requestId = '00000000-0000-4000-8000-000000000a27';
    const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
    }), () => false);
    editorProjectStore.open('D:/manual-actor-swap', placed.project);
    try {
      const current = run({ name: 'state' });
      if (!current.ok) throw new Error(current.message);
      expect(run({ name: 'query', target: { kind: 'character-swap', shotId, layerId: layerAId, targetCharacterId: charBId } }))
        .toMatchObject({ ok: true, data: { bones: expect.arrayContaining([
          expect.objectContaining({ sourceId: BONE_A_ARM, status: 'ambiguous', targetId: null }),
          expect.objectContaining({ sourceId: BONE_A_TAIL, status: 'missing' }),
        ]) } });
      const targets = { boneMap: { [BONE_A_ARM]: alternateArm }, partMap: { [partA0.partId]: PART_B_BODY } };
      expect(run({ name: 'c02.skin', session: current.data.session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
        operation: { kind: 'replace-character', shotId, layerId: layerAId, targetCharacterId: charBId, targetOverrides: targets },
      })).toMatchObject({ ok: true });
      const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
      const live = reopened.shots[0]!;
      expect(live.layers.find(layer => layer.id === layerAId)?.source).toMatchObject({ characterId: charBId });
      expect(live.layers.find(layer => layer.id === layerBId)).toEqual(placed.project.shots[0]!.layers.find(layer => layer.id === layerBId));
      const source = reopened.characters.find(item => item.id === charAId)!;
      const destination = reopened.characters.find(item => item.id === charBId)!;
      const preview = previewCharacterDefinitionReplacement(source, destination);
      expect(preview.matchedBoneIds[BONE_A_ARM]).toBe(alternateArm);
      expect(preview.matchedPartIds[partA0.partId]).toBe(PART_B_BODY);
      const event = live.timelineEvents.find(item => item.id === placed.eventId)!;
      if (event.type !== 'character-action') throw new Error('Missing re-targeted action');
      expect(event.actionId).not.toBe(placed.actionId);
      expect(destination).toMatchObject({ universalMotionMappings: [{ universalMotionId: motionId, generatedActionId: event.actionId }] });
      const pose = evaluateShotAtTime(live, 500, reopened).layers.find(item => item.id === layerAId)?.characterBonePose;
      expect(pose?.find(item => item.boneId === alternateArm)?.values).toMatchObject({ offsetX: 0, offsetY: 2.5 });
      expect(pose?.find(item => item.boneId === BONE_B_ARM)?.values).toMatchObject({ offsetX: 0, offsetY: 0 });
    } finally { editorProjectStore.clear(); }
  });

  it('previews a speaking actor without touching the original line and reports invalid casts immediately', () => {
    const { project, shotId, charAId, charBId, layerAId } = buildCutGProject();
    const line = {
      id: '00000000-0000-4000-8000-000000000a29', speakerLayerId: layerAId, characterId: charAId,
      voiceProfileId: project.characters.find(c => c.id === charAId)!.defaultVoiceProfileId,
      subtitleStyleId: project.subtitleStyles[0]!.id, text: '轻点啊。', startMs: 0, endMs: 500,
    };
    const speaking = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0], dialogues: [line] }] });
    const input = { shotId, layerId: layerAId, targetCharacterId: charBId };
    const query = (layerId: string) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: '00000000-0000-4000-8000-000000000a27', sessionId: '00000000-0000-4000-8000-000000000a26',
      appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
      command: { name: 'query', target: { kind: 'character-swap', ...input, layerId } },
    }), () => false);
    editorProjectStore.open('D:/speaking-actor', speaking);
    try {
      const before = editorProjectStore.getSnapshot();
      expect(query(layerAId)).toMatchObject({ ok: true, data: { dialogueIds: [line.id], mixedAxisSegments: [] } });
      expect(query(line.id)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(() => replaceCharacterDefinitionInPlace(speaking, input)).toThrow(/migrateDialogues/);
      const adopted = replaceCharacterDefinitionInPlace(speaking, { ...input, migrateDialogues: true });
      expect(adopted.migratedDialogueIds).toEqual([line.id]);
      expect(adopted.project.shots[0]!.dialogues[0]).toEqual({ ...line, characterId: charBId,
        voiceProfileId: speaking.characters.find(c => c.id === charBId)!.defaultVoiceProfileId });
    } finally { editorProjectStore.clear(); }
  });

  it('keeps a static replacement’s calibrated joint on reopen and when adding its first rotation', () => {
    const { project, shotId, layerAId, layerBId, partA0, charBId } = buildCutGProject();
    const pivot = { x: 13, y: 41 };
    const replacement = replaceCharacterDefinitionInPlace(project, {
      shotId, layerId: layerAId, targetCharacterId: charBId,
      targetOverrides: { partMap: { [partA0.partId]: PART_B_BODY }, targetPartPivots: { [PART_B_BODY]: pivot } },
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replacement.project)));
    const motion = reopened.shots[0]!.layers.find(layer => layer.id === layerAId)!.shotMotion;
    expect(motion?.adaptiveBasis?.parts[0]?.pivot).toEqual({ space: 'target-local', ...pivot });
    expect(motion?.tracks).toEqual([]);
    const animated = new CharacterMotionService().apply(reopened,
      { shotId, layerId: layerAId, partId: PART_B_BODY, timeMs: 500, autoKey: true, actionEdit: null },
      { 'transform.rotationDeg': 12 });
    expect(createCharacterPartAnimationClip(animated, shotId, layerAId).adaptiveBasis.parts[0]?.pivot)
      .toEqual({ space: 'target-local', ...pivot });
    expect(reopened.shots[0]!.layers.find(layer => layer.id === layerBId)!.shotMotion).toBeUndefined();
  });

  it('uses the replacement actor’s calibrated joint before transferring rotation and reattaches its follower', () => {
    const { project, shotId, layerAId, layerBId, partA0, charBId } = buildCutGProject();
    const part = { kind: 'character-part' as const, partId: partA0.partId };
    const layers = new LayerService();
    const attached = layers.setParent(project, shotId, layerBId, layerAId, 0, part);
    const released = layers.setParentKey(attached, shotId, layerBId, 1000, null);
    const restored = layers.setParentKey(released, shotId, layerBId, 1500, layerAId, { target: part });
    const performing = new CharacterMotionService().apply(restored,
      { shotId, layerId: layerAId, partId: part.partId, timeMs: 500, autoKey: true, actionEdit: null },
      { 'transform.rotationDeg': 12 });
    const pivot = { x: 13, y: 41 };
    const replacement = replaceCharacterDefinitionInPlace(performing, {
      shotId, layerId: layerAId, targetCharacterId: charBId,
      targetOverrides: { partMap: { [part.partId]: PART_B_BODY }, targetPartPivots: { [PART_B_BODY]: pivot } },
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replacement.project)));
    const layer = (id: string) => reopened.shots[0]!.layers.find(l => l.id === id)!;
    expect(layer(layerAId).shotMotion?.adaptiveBasis?.parts[0]?.pivot).toEqual({ space: 'target-local', ...pivot });
    expect(layer(layerAId).shotMotion?.tracks[0]?.keys.at(-1)?.value).toBe(12);
    expect(layer(layerBId).parentAttachment?.target).toEqual({ kind: 'character-part', partId: PART_B_BODY });
    expect(performing.shots[0]!.layers.find(l => l.id === layerBId)?.parentAttachment?.target).toEqual(part);
    expect(layer(layerBId).parentKeys?.map(key => key.parentAttachment?.target)).toEqual([
      undefined, { kind: 'character-part', partId: PART_B_BODY },
    ]);
    expect(createCharacterPartAnimationClip(reopened, shotId, layerBId).adaptiveBasis?.parts)
      .toEqual(createCharacterPartAnimationClip(project, shotId, layerBId).adaptiveBasis?.parts);
  });

  it('U17/Q71/Q72/Q74: replaces Character definition in-place preserving layerId, migrating compatible tracks & parking incompatible tracks', () => {
    const { project: base, shotId, charAId, charBId, layerAId, partA0 } = buildCutGProject();

    // Author one compatible track (partA0 -> PART_B_BODY, BONE_A_ARM -> BONE_B_ARM) + one incompatible track (BONE_A_TAIL)
    const clip = createCharacterPartAnimationClip(base, shotId, layerAId);
    const withTracks = ProjectSchema.parse({
      ...base,
      shots: [
        {
          ...base.shots[0]!,
          layers: base.shots[0]!.layers.map((l) =>
            l.id !== layerAId
              ? l
              : {
                  ...l,
                  shotMotion: {
                    ...clip,
                    tracks: [
                      {
                        target: { kind: 'character-part' as const, layerId: layerAId, partId: partA0.partId },
                        property: 'transform.offsetX' as const,
                        keys: [
                          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                          { timeMs: 1000, value: 50, interpolationToNext: 'linear' as const },
                        ],
                      },
                      {
                        target: { kind: 'character-bone' as const, layerId: layerAId, boneId: BONE_A_ARM },
                        property: 'transform.rotationDeg' as const,
                        keys: [
                          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                          { timeMs: 1000, value: -45, interpolationToNext: 'linear' as const },
                        ],
                      },
                      {
                        target: { kind: 'character-bone' as const, layerId: layerAId, boneId: BONE_A_TAIL },
                        property: 'transform.rotationDeg' as const,
                        keys: [
                          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                          { timeMs: 1000, value: 30, interpolationToNext: 'linear' as const },
                        ],
                      },
                    ],
                  },
                },
          ),
        },
      ],
    });

    const compat = classifyCharacterCompatibility(
      withTracks.characters.find((c) => c.id === charAId)!,
      withTracks.characters.find((c) => c.id === charBId)!,
    );
    expect(compat.grade).toBe('needs-adaptation');
    expect(compat.matchedPartIds[partA0.partId]).toBe(PART_B_BODY);
    expect(compat.matchedBoneIds[BONE_A_ARM]).toBe(BONE_B_ARM);
    expect(compat.unmatchedBoneIds).toContain(BONE_A_TAIL);

    // Replace Character A with Character B in place!
    const swapped = replaceCharacterDefinitionInPlace(withTracks, {
      shotId,
      layerId: layerAId,
      targetCharacterId: charBId,
    });
    expect(swapped.migratedTrackCount).toBe(2); // partA0 + BONE_A_ARM migrated!
    expect(swapped.parkedTrackCount).toBe(1); // BONE_A_TAIL parked safely instead of deleted!

    const replacedLayer = swapped.project.shots[0]!.layers.find((l) => l.id === layerAId)!;
    expect(replacedLayer.id).toBe(layerAId); // Layer identity preserved!
    expect(replacedLayer.source.kind === 'character' && replacedLayer.source.characterId).toBe(charBId);
    expect(replacedLayer.parkedRigPerformance?.motion?.tracks).toHaveLength(1);
    expect(
      replacedLayer.shotMotion?.tracks.some(
        (t) => t.target.kind === 'character-bone' && t.target.boneId === BONE_B_ARM,
      ),
    ).toBe(true);
  });

  it('U18/Q73/Q76: retargets part & bone motion with scale/rest-angle adaptation, persists mapping & reuses it on repeat migration', () => {
    const { project: base, shotId, charAId, charBId, layerAId, layerBId, partA0 } = buildCutGProject();

    const clipA = createCharacterPartAnimationClip(base, shotId, layerAId);
    const withMotionA = ProjectSchema.parse({
      ...base,
      shots: [
        {
          ...base.shots[0]!,
          layers: base.shots[0]!.layers.map((l) =>
            l.id !== layerAId
              ? l
              : {
                  ...l,
                  shotMotion: {
                    ...clipA,
                    tracks: [
                      {
                        target: { kind: 'character-part' as const, layerId: layerAId, partId: partA0.partId },
                        property: 'transform.offsetX' as const,
                        keys: [
                          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                          { timeMs: 1000, value: 40, interpolationToNext: 'linear' as const },
                        ],
                      },
                      {
                        target: { kind: 'character-bone' as const, layerId: layerAId, boneId: BONE_A_ARM },
                        property: 'transform.rotationDeg' as const,
                        keys: [
                          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                          { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const },
                        ],
                      },
                    ],
                  },
                },
          ),
        },
      ],
    });

    // First migration: custom scaleRatio=1.5 + auto restRotationOffsets (+15 deg difference: 25 - 10)
    const first = retargetCharacterMotion(withMotionA, {
      sourceShotId: shotId,
      sourceLayerId: layerAId,
      targetShotId: shotId,
      targetLayerId: layerBId,
      mappingOverride: { scaleRatio: 1.5 },
      saveMapping: true,
    });

    expect(first.reusedSavedMapping).toBe(false);
    expect(first.migratedTrackCount).toBe(2);

    const layerBAfter = first.project.shots[0]!.layers.find((l) => l.id === layerBId)!;
    const partTrackB = layerBAfter.shotMotion!.tracks.find(
      (t) => t.target.kind === 'character-part' && t.target.partId === PART_B_BODY,
    )!;
    const boneTrackB = layerBAfter.shotMotion!.tracks.find(
      (t) => t.target.kind === 'character-bone' && t.target.boneId === BONE_B_ARM,
    )!;
    expect(partTrackB.keys[1]!.value).toBeCloseTo(60, 4); // 40 * 1.5 scaleRatio!
    expect(boneTrackB.keys[1]!.value).toBeCloseTo(35, 4); // 20 + (25 - 10) restRotationOffset!

    // Second migration automatically reuses saved mapping on Character B!
    const second = retargetCharacterMotion(first.project, {
      sourceShotId: shotId,
      sourceLayerId: layerAId,
      targetShotId: shotId,
      targetLayerId: layerBId,
    });
    expect(second.reusedSavedMapping).toBe(true);
    expect(second.mapping.scaleRatio).toBe(1.5);

    // Validate structure mapping cleanly
    const charA = second.project.characters.find((c) => c.id === charAId)!;
    const charB = second.project.characters.find((c) => c.id === charBId)!;
    if (charA.mode === 'adaptive-parts' && charB.mode === 'adaptive-parts') {
      expect(validateStructureMapping(charA, charB, second.mapping).valid).toBe(true);
    }
  });
});
