import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import {
  approveEditorialCutContinuity,
  EditorialCutContinuityConflictError,
  inspectEditorialCutContinuity,
  revokeEditorialCutContinuityApproval,
} from '../../src/domain/services/EditorialCutContinuityService';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { createShotFromSharedScene, extractSharedSceneFromShot } from '../../src/domain/services/SharedSceneService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { replaceEditorialOccurrences } from '../../src/domain/services/EditorialSequenceService';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

function buildShots15to17Fixture() {
  const base = buildProject();
  const doorAssetId = randomUUID();
  const sackAssetId = randomUUID();
  const extraPropAssetId = randomUUID();
  const sisterCharId = randomUUID();
  const sisterVoiceId = randomUUID();
  const sisterCalmId = randomUUID();
  const sisterAngryId = randomUUID();
  const shot16Id = randomUUID();
  const shot17Id = randomUUID();
  const seqId = randomUUID();
  const occ15 = randomUUID();
  const occ16 = randomUUID();
  const occ17 = randomUUID();

  const shot15DoorId = randomUUID(), shot16DoorId = randomUUID(), shot17DoorId = randomUUID();
  const shot15SackId = randomUUID(), shot16SackId = randomUUID(), shot17SackId = randomUUID();
  const shot16SisterId = randomUUID(), shot17SisterId = randomUUID();
  const shot16ExtraId = randomUUID();
  const shot16CharId = randomUUID(), shot17CharId = randomUUID();

  const assets = [
    ...base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })),
    { id: doorAssetId, kind: 'image' as const, name: '新门', relativePath: 'assets/door.png', mimeType: 'image/png' as const, width: 560, height: 860, sha256: 'd'.repeat(64), usage: 'prop' as const, keywords: [] },
    { id: sackAssetId, kind: 'image' as const, name: '麻袋', relativePath: 'assets/sack.png', mimeType: 'image/png' as const, width: 510, height: 490, sha256: 'e'.repeat(64), usage: 'prop' as const, keywords: [] },
    { id: extraPropAssetId, kind: 'image' as const, name: '砰', relativePath: 'assets/bang.png', mimeType: 'image/png' as const, width: 200, height: 200, sha256: 'f'.repeat(64), usage: 'prop' as const, keywords: [] },
  ];

  const characters = [
    ...base.characters,
    {
      id: sisterCharId, mode: 'single-image' as const, name: '师姐', baseAssetId: IDS.assetChar,
      defaultVoiceProfileId: sisterVoiceId,
      expressions: [
        { id: sisterCalmId, name: '疑惑', assetId: IDS.assetChar },
        { id: sisterAngryId, name: '怒', assetId: IDS.assetChar2 },
      ],
      defaultExpressionId: sisterCalmId, defaultScale: 1, defaultFlipX: false,
    },
  ];
  const voiceProfiles = [
    ...base.voiceProfiles,
    { id: sisterVoiceId, name: '师姐配音', characterId: sisterCharId, locale: 'zh-CN', rate: 1, pitch: 0 },
  ];

  const shot15 = {
    ...base.shots[0]!,
    name: '15 师姐驾到',
    durationMs: 1000,
    camera: { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const }] },
    layers: [
      base.shots[0]!.layers[0]!,
      { ...base.shots[0]!.layers[1]!, id: shot15DoorId, name: '新门', source: { kind: 'asset' as const, assetId: doorAssetId }, x: 1440, y: 510, zIndex: 1 },
      { ...base.shots[0]!.layers[1]!, id: shot15SackId, name: '麻袋', source: { kind: 'asset' as const, assetId: sackAssetId }, x: 911, y: 743, zIndex: 2 },
      { ...base.shots[0]!.layers[2]!, name: '表情1', x: 583, y: 670, zIndex: 3 },
    ],
  };

  const shot16 = {
    ...base.shots[0]!,
    id: shot16Id,
    name: '16 我刚提的新门',
    durationMs: 1000,
    camera: {
      mode: 'manual' as const,
      keys: [
        { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
        { timeMs: 958, centerX: 756, centerY: 668, zoom: 1.4, rotationDeg: 0, interpolationToNext: 'linear' as const },
      ],
    },
    layers: [
      { ...base.shots[0]!.layers[0]!, id: randomUUID() },
      { ...base.shots[0]!.layers[1]!, id: shot16DoorId, name: '新门', source: { kind: 'asset' as const, assetId: doorAssetId }, x: 1440, y: 510, zIndex: 1 },
      { ...base.shots[0]!.layers[1]!, id: shot16SackId, name: '麻袋', source: { kind: 'asset' as const, assetId: sackAssetId }, x: 911, y: 743, zIndex: 2 },
      { ...base.shots[0]!.layers[2]!, id: shot16CharId, name: '表情8', x: 583, y: 670, zIndex: 3 },
      { ...base.shots[0]!.layers[2]!, id: shot16SisterId, name: '师姐疑惑', source: { kind: 'character' as const, characterId: sisterCharId, expressionId: sisterCalmId }, x: 1430, y: 532, zIndex: 4 },
      { ...base.shots[0]!.layers[1]!, id: shot16ExtraId, name: '砰', source: { kind: 'asset' as const, assetId: extraPropAssetId }, x: 1144, y: 451, zIndex: 5 },
    ],
  };
  shot16.backgroundLayerId = shot16.layers[0]!.id;

  const shot17 = {
    ...base.shots[0]!,
    id: shot17Id,
    name: '17 藏了什么',
    durationMs: 1000,
    camera: { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 1240, centerY: 743, zoom: 1.71, rotationDeg: 0, interpolationToNext: 'linear' as const }] },
    layers: [
      { ...base.shots[0]!.layers[0]!, id: randomUUID() },
      { ...base.shots[0]!.layers[1]!, id: shot17DoorId, name: '新门', source: { kind: 'asset' as const, assetId: doorAssetId }, x: 1380, y: 916, scaleX: 0.81, scaleY: 0.81, zIndex: 1 },
      { ...base.shots[0]!.layers[1]!, id: shot17SackId, name: '麻袋', source: { kind: 'asset' as const, assetId: sackAssetId }, x: 830, y: 865, scaleX: 0.63, scaleY: 0.63, zIndex: 2 },
      { ...base.shots[0]!.layers[2]!, id: shot17CharId, name: '表情5', source: { kind: 'character' as const, characterId: IDS.character, expressionId: IDS.expressionAngry }, x: 499, y: 724, zIndex: 3 },
      { ...base.shots[0]!.layers[2]!, id: shot17SisterId, name: '师姐怒', source: { kind: 'character' as const, characterId: sisterCharId, expressionId: sisterAngryId }, x: 1377, y: 544, zIndex: 4 },
    ],
  };
  shot17.backgroundLayerId = shot17.layers[0]!.id;

  const project = ProjectSchema.parse({
    ...base,
    assets,
    characters,
    voiceProfiles,
    shots: [shot15, shot16, shot17],
    activeEditorialSequenceId: seqId,
    editorialSequences: [{
      id: seqId,
      name: '第15至17镜',
      occurrences: [
        { id: occ15, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
        { id: occ16, shotId: shot16Id, sourceInMs: 0, sourceOutMs: 1000 },
        { id: occ17, shotId: shot17Id, sourceInMs: 0, sourceOutMs: 1000 },
      ],
    }],
  });

  return {
    project, seqId, occ15, occ16, occ17,
    doorAssetId, sackAssetId, sisterCharId,
    shot16Id, shot17Id, shot16DoorId, shot17DoorId, shot16SackId, shot17SackId, shot16ExtraId,
  };
}

it('inspects hard-cut continuity across Shots 15-17, approves one intentional jump, expires only related changes, and marks unmatched/ambiguous layers unknown (#2250)', () => {
  const f = buildShots15to17Fixture();
  const report16to17 = inspectEditorialCutContinuity(f.project, f.seqId, f.occ16, f.occ17);
  expect(report16to17.status).toBe('ready');
  if (report16to17.status !== 'ready') throw Error(report16to17.reason);

  // Exact cut boundary clocks: Shot 16 ends at output F47 (1958ms, source 958ms), Shot 17 starts at output F48 (2000ms, source 0ms).
  expect(report16to17.left).toMatchObject({ occurrenceId: f.occ16, shotId: f.shot16Id, frame: 47, timeMs: 1958, sourceTimeMs: 958 });
  expect(report16to17.right).toMatchObject({ occurrenceId: f.occ17, shotId: f.shot17Id, frame: 48, timeMs: 2000, sourceTimeMs: 0 });

  const byKey = (key: string) => report16to17.subjects.find(row => row.key === key);
  const camera = byKey('camera')!;
  const door = byKey(`asset:${f.doorAssetId}`)!;
  const sack = byKey(`asset:${f.sackAssetId}`)!;
  const hero = byKey(`character:${IDS.character}`)!;
  const sister = byKey(`character:${f.sisterCharId}`)!;
  const extra = report16to17.subjects.find(row => row.label.includes('砰'))!;

  expect(camera).toMatchObject({ kind: 'camera', status: 'difference', approvalStatus: 'none' });
  expect(camera.metrics?.zoomDelta).toBeCloseTo(0.31, 2);
  expect(door).toMatchObject({
    kind: 'asset', status: 'difference', approvalStatus: 'none',
    leftTarget: { shotId: f.shot16Id, layerId: f.shot16DoorId, sourceTimeMs: 958, editable: true },
    rightTarget: { shotId: f.shot17Id, layerId: f.shot17DoorId, sourceTimeMs: 0, editable: true },
  });
  expect(sack).toMatchObject({
    kind: 'asset', status: 'difference', approvalStatus: 'none',
    leftTarget: { shotId: f.shot16Id, layerId: f.shot16SackId },
    rightTarget: { shotId: f.shot17Id, layerId: f.shot17SackId },
  });
  expect(hero).toMatchObject({ kind: 'character', status: 'difference', metrics: { expressionChanged: true } });
  expect(sister).toMatchObject({ kind: 'character', status: 'difference', metrics: { expressionChanged: true } });
  expect(extra).toMatchObject({ kind: 'unmatched', status: 'unknown', leftTarget: { layerId: f.shot16ExtraId } });
  expect(extra.rightTarget).toBeUndefined();

  // Cannot approve an unknown/unmatched subject as an intentional jump.
  expect(() => approveEditorialCutContinuity(f.project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: extra.key, reason: '不应通过',
  })).toThrow();

  // Approve camera jump and door jump independently; source shots must stay completely untouched!
  let approved = approveEditorialCutContinuity(f.project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: 'camera', reason: '刻意切近景强调藏麻袋', expectedScopeDigest: camera.scopeDigest,
  });
  approved = approveEditorialCutContinuity(approved, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: door.key, reason: '门板倒地后构图有意重摆', expectedScopeDigest: door.scopeDigest,
  });
  expect(approved.shots).toEqual(f.project.shots);

  const afterApprove = inspectEditorialCutContinuity(approved, f.seqId, f.occ16, f.occ17);
  expect(afterApprove.status).toBe('ready');
  if (afterApprove.status !== 'ready') throw Error(afterApprove.reason);
  expect(afterApprove.subjects.find(s => s.key === 'camera')).toMatchObject({ approvalStatus: 'approved', approvalReason: '刻意切近景强调藏麻袋' });
  expect(afterApprove.subjects.find(s => s.key === door.key)).toMatchObject({ approvalStatus: 'approved', approvalReason: '门板倒地后构图有意重摆' });
  expect(afterApprove.subjects.find(s => s.key === sack.key)).toMatchObject({ approvalStatus: 'none' });

  // Save/reopen roundtrip preserves approvals verbatim.
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(approved)));
  const afterReopen = inspectEditorialCutContinuity(reopened, f.seqId, f.occ16, f.occ17);
  if (afterReopen.status !== 'ready') throw Error(afterReopen.reason);
  expect(afterReopen.subjects.find(s => s.key === 'camera')).toMatchObject({ approvalStatus: 'approved', approvalReason: '刻意切近景强调藏麻袋' });
  expect(afterReopen.subjects.find(s => s.key === door.key)).toMatchObject({ approvalStatus: 'approved', approvalReason: '门板倒地后构图有意重摆' });

  // Stale expectedScopeDigest is rejected when approving against an outdated view.
  expect(() => approveEditorialCutContinuity(f.project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: 'camera', reason: '旧摘要', expectedScopeDigest: '0'.repeat(64),
  })).toThrow(/重新核对/);

  // Editing an UNRELATED object (砰 on Shot 16) does NOT invalidate camera or door approvals!
  const editedUnrelated = ProjectSchema.parse({
    ...approved,
    shots: approved.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== f.shot16ExtraId ? layer : { ...layer, x: layer.x + 50 }),
    }),
  });
  const afterUnrelated = inspectEditorialCutContinuity(editedUnrelated, f.seqId, f.occ16, f.occ17);
  if (afterUnrelated.status !== 'ready') throw Error(afterUnrelated.reason);
  expect(afterUnrelated.subjects.find(s => s.key === 'camera')).toMatchObject({ approvalStatus: 'approved' });
  expect(afterUnrelated.subjects.find(s => s.key === door.key)).toMatchObject({ approvalStatus: 'approved' });

  // Editing the DOOR on Shot 16 expires ONLY the door approval (stale), keeping camera approval valid!
  const editedDoor = ProjectSchema.parse({
    ...editedUnrelated,
    shots: editedUnrelated.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== f.shot16DoorId ? layer : { ...layer, x: layer.x + 30 }),
    }),
  });
  const afterDoorEdit = inspectEditorialCutContinuity(editedDoor, f.seqId, f.occ16, f.occ17);
  if (afterDoorEdit.status !== 'ready') throw Error(afterDoorEdit.reason);
  expect(afterDoorEdit.subjects.find(s => s.key === door.key)).toMatchObject({ approvalStatus: 'stale', approvalReason: '门板倒地后构图有意重摆' });
  expect(afterDoorEdit.subjects.find(s => s.key === 'camera')).toMatchObject({ approvalStatus: 'approved' });

  // Duplicate assetId on the same shot marks the asset ambiguous -> status 'unknown' and omits arbitrary jump targets.
  const dupSack = ProjectSchema.parse({
    ...f.project,
    shots: f.project.shots.map(shot => shot.id !== f.shot17Id ? shot : {
      ...shot,
      layers: [...shot.layers, { ...shot.layers.find(l => l.id === f.shot17SackId)!, id: randomUUID(), name: '麻袋2', zIndex: 99 }],
    }),
  });
  const afterDup = inspectEditorialCutContinuity(dupSack, f.seqId, f.occ16, f.occ17);
  if (afterDup.status !== 'ready') throw Error(afterDup.reason);
  const dupRow = afterDup.subjects.find(s => s.key === sack.key)!;
  expect(dupRow).toMatchObject({ status: 'unknown' });
  expect(dupRow.leftTarget).toBeUndefined();
  expect(dupRow.rightTarget).toBeUndefined();

  // Trimming an unrelated earlier shot (Shot 15: 1000ms -> 500ms) shifts output frames on Shot 16->17
  // WITHOUT expiring downstream Shot 16->17 approvals ("不全盘作废").
  const trimmedEarlier = replaceEditorialOccurrences(
    approved,
    f.seqId,
    approved.editorialSequences![0]!.occurrences.map(occ => occ.id !== f.occ15 ? occ : { ...occ, sourceOutMs: 500 }),
  );
  const afterTrimEarlier = inspectEditorialCutContinuity(trimmedEarlier, f.seqId, f.occ16, f.occ17);
  if (afterTrimEarlier.status !== 'ready') throw Error(afterTrimEarlier.reason);
  expect(afterTrimEarlier.left.frame).toBe(35);
  expect(afterTrimEarlier.right.frame).toBe(36);
  expect(afterTrimEarlier.subjects.find(s => s.key === 'camera')).toMatchObject({ approvalStatus: 'approved' });
  expect(afterTrimEarlier.subjects.find(s => s.key === door.key)).toMatchObject({ approvalStatus: 'approved' });

  // Removing an occurrence prunes approvals whose seam is no longer adjacent.
  const removedRight = replaceEditorialOccurrences(
    approved,
    f.seqId,
    approved.editorialSequences![0]!.occurrences.filter(occ => occ.id !== f.occ17),
  );
  expect(removedRight.editorialSequences![0]!.cutContinuityApprovals).toBeUndefined();

  // Idempotent repeat approve returns exact same project reference (net-zero).
  const repeated = approveEditorialCutContinuity(approved, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: 'camera', reason: '刻意切近景强调藏麻袋', expectedScopeDigest: camera.scopeDigest,
  });
  expect(repeated).toBe(approved);

  // Stale expectedScopeDigest throws typed EditorialCutContinuityConflictError.
  expect(() => approveEditorialCutContinuity(f.project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: 'camera', reason: '旧摘要', expectedScopeDigest: '0'.repeat(64),
  })).toThrow(EditorialCutContinuityConflictError);

  // Revoke removes approval cleanly.
  const revoked = revokeEditorialCutContinuityApproval(approved, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17, subjectKey: 'camera',
  });
  const afterRevoke = inspectEditorialCutContinuity(revoked, f.seqId, f.occ16, f.occ17);
  if (afterRevoke.status !== 'ready') throw Error(afterRevoke.reason);
  expect(afterRevoke.subjects.find(s => s.key === 'camera')).toMatchObject({ approvalStatus: 'none' });
});

it('reads authored frame switches at an outgoing 541ms sample without moving it past the trim (#2250)', () => {
  const f = buildShots15to17Fixture();
  const project = ProjectSchema.parse({
    ...f.project,
    shots: f.project.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot,
      timelineEvents: [
        { id: randomUUID(), type: 'expression', layerId: shot.layers[3]!.id, startMs: 542, endMs: 542,
          expressionId: IDS.expressionAngry, switchClock: 'frame' },
        { id: randomUUID(), type: 'visibility', layerId: f.shot16DoorId, startMs: 542, endMs: 542,
          visible: false, switchClock: 'frame' },
      ],
    }),
    editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq, occurrences: seq.occurrences.map(occ => occ.id !== f.occ16 ? occ : { ...occ, sourceOutMs: 542 }),
    })),
  });
  const report = inspectEditorialCutContinuity(project, f.seqId, f.occ16, f.occ17);
  if (report.status !== 'ready') throw Error(report.reason);
  expect(report.left.sourceTimeMs).toBe(541);
  expect(report.subjects.find(s => s.key === `character:${IDS.character}`)).toMatchObject({
    leftState: { expressionId: IDS.expressionAngry }, metrics: { expressionChanged: false },
  });
  expect(report.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({
    leftState: { visible: false }, metrics: { visibilityChanged: true },
  });
});

it('keeps approval on a label-only edit and treats unverifiable character artwork as unknown (#2250)', () => {
  const f = buildShots15to17Fixture();
  const approved = approveEditorialCutContinuity(f.project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: `asset:${f.doorAssetId}`, reason: '故意换构图',
  });
  const changed = ProjectSchema.parse({
    ...approved,
    assets: approved.assets.map(a => a.id === IDS.assetChar2 ? { ...a, sha256: undefined } : a),
    shots: approved.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot, layers: shot.layers.map(l => l.id === f.shot16DoorId ? { ...l, name: '左门板' } : l),
    }),
  });
  const report = inspectEditorialCutContinuity(changed, f.seqId, f.occ16, f.occ17);
  if (report.status !== 'ready') throw Error(report.reason);
  expect.soft(report.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({ approvalStatus: 'approved' });
  expect(report.subjects.find(s => s.key === `character:${IDS.character}`)).toMatchObject({ status: 'unknown' });
});

it('pairs two props using the same image by their shared scene members, even after a local adjustment (#2250)', () => {
  const f = buildShots15to17Fixture();
  const source = f.project.shots[0]!;
  const sack = source.layers.find(l => l.source.kind === 'asset' && l.source.assetId === f.sackAssetId)!;
  const second = { ...sack, id: randomUUID(), x: sack.x + 65, name: '第二袋', zIndex: 4 };
  const extracted = extractSharedSceneFromShot(ProjectSchema.parse({
    ...f.project, shots: [{ ...source, layers: [...source.layers, second] }, ...f.project.shots.slice(1)],
  }), source.id, { name: '两袋', layerIds: [sack.id, second.id], linkSourceShot: true });
  const next = createShotFromSharedScene(extracted.project, extracted.sharedScene.id, { name: '反打' });
  const project = ProjectSchema.parse({
    ...next.project, editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq, occurrences: [seq.occurrences[0], { ...seq.occurrences[1], shotId: next.shot.id }],
    })),
  });
  const report = inspectEditorialCutContinuity(project, f.seqId, f.occ15, f.occ16);
  if (report.status !== 'ready') throw Error(report.reason);
  const members = report.subjects.filter(s => s.kind === 'member');
  expect(members).toHaveLength(2);
  for (const member of extracted.sharedScene.members) {
    const row = members.find(s => s.key === `member:${extracted.sharedScene.id}:${member.memberId}`)!;
    expect(row).toMatchObject({
      leftTarget: { layerId: project.shots[0]!.sharedSceneLink!.memberLayerIds[member.memberId] },
      rightTarget: { layerId: next.shot.sharedSceneLink!.memberLayerIds[member.memberId] },
    });
  }
  expect(report.subjects.some(s => s.key === `asset:${f.sackAssetId}`)).toBe(false);
  const moved = new LayerMotionService().applyTransform(project, {
    shotId: next.shot.id, layerId: members[1]!.rightTarget!.layerId!, timeMs: 0, autoKey: false,
  }, { x: 1300 });
  const saved = approveEditorialCutContinuity(moved, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ15, rightOccurrenceId: f.occ16,
    subjectKey: members[1]!.key, reason: '只移第二袋',
  });
  const reopened = inspectEditorialCutContinuity(ProjectSchema.parse(saved), f.seqId, f.occ15, f.occ16);
  if (reopened.status !== 'ready') throw Error(reopened.reason);
  expect(reopened.subjects.find(s => s.key === members[1]!.key)?.approvalStatus).toBe('approved');
  expect(reopened.subjects.find(s => s.key === members[0]!.key)?.approvalStatus).toBe('none');
});

it('keeps faint layers, reports near-plane clipping, and expires only a re-registered image (#2250)', () => {
  const f = buildShots15to17Fixture();
  const camera = { mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 2, rotationDeg: 0, interpolationToNext: 'linear' }] };
  const project = ProjectSchema.parse({
    ...f.project, shots: f.project.shots.map(shot => ({
      ...shot, ...(shot.id === f.shot17Id ? { camera } : {}),
      layers: shot.layers.map(l => l.id === f.shot16SackId || l.id === f.shot17SackId ? { ...l, depth: -500, opacity: 0.01 } : l),
    })),
  });
  const report = inspectEditorialCutContinuity(project, f.seqId, f.occ16, f.occ17);
  if (report.status !== 'ready') throw Error(report.reason);
  expect.soft(report.subjects.find(s => s.key === `asset:${f.sackAssetId}`)).toMatchObject({
    leftState: { visible: true }, rightState: { visible: false, display: null }, metrics: { visibilityChanged: true },
  });
  const approved = approveEditorialCutContinuity(project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: `asset:${f.doorAssetId}`, reason: '平移门板',
  });
  const changed = ProjectSchema.parse({
    ...approved, shots: approved.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot, layers: shot.layers.map(l => l.id !== f.shot16DoorId ? l : {
        ...l, source: { ...l.source, artworkRegistration: { scale: 1, x: -180, y: -430, rotationDeg: 0 } },
      }),
    }),
  });
  const after = inspectEditorialCutContinuity(changed, f.seqId, f.occ16, f.occ17);
  if (after.status !== 'ready') throw Error(after.reason);
  expect(after.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({
    approvalStatus: 'stale', metrics: { artworkTransformChanged: true },
  });
});

it('handles Shot 15->16 within-tolerance cut, unavailable transitions, finalized/locked/shared targets, foreign project copy, and orphaned approvals (#2250)', () => {
  const f = buildShots15to17Fixture();

  // Shot 15 -> Shot 16: camera/door/sack/hero match within tolerance; sister/bang only on Shot 16 -> unknown.
  const report15to16 = inspectEditorialCutContinuity(f.project, f.seqId, f.occ15, f.occ16);
  expect(report15to16.status).toBe('ready');
  if (report15to16.status !== 'ready') throw Error(report15to16.reason);
  expect(report15to16.subjects.find(s => s.key === 'camera')).toMatchObject({ status: 'within-tolerance' });
  expect(report15to16.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({ status: 'within-tolerance' });
  expect(report15to16.subjects.find(s => s.key === `asset:${f.sackAssetId}`)).toMatchObject({ status: 'within-tolerance' });
  expect(report15to16.subjects.find(s => s.key === `character:${IDS.character}`)).toMatchObject({ status: 'within-tolerance' });
  expect(report15to16.subjects.find(s => s.label === '师姐疑惑')).toMatchObject({ kind: 'unmatched', status: 'unknown' });

  // Non-hard-cut dissolve transition and reverse occurrence report explicit unavailable.
  const withDissolve = ProjectSchema.parse({
    ...f.project,
    editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: seq.occurrences.map(occ => occ.id !== f.occ17 ? occ : {
        ...occ,
        transitionIn: { kind: 'dissolve' as const, durationMs: 250 },
      }),
    })),
  });
  expect(inspectEditorialCutContinuity(withDissolve, f.seqId, f.occ16, f.occ17)).toMatchObject({ status: 'unavailable' });

  const withReverse = ProjectSchema.parse({
    ...f.project,
    editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: seq.occurrences.map(occ => occ.id !== f.occ17 ? occ : { ...occ, reverse: true as const }),
    })),
  });
  expect(inspectEditorialCutContinuity(withReverse, f.seqId, f.occ16, f.occ17)).toMatchObject({ status: 'unavailable' });

  // Trailing sub-frame occurrence (no delivered output frame on right side) returns unavailable.
  const subFrameRight = ProjectSchema.parse({
    ...f.project,
    editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: [
        { id: f.occ16, shotId: f.shot16Id, sourceInMs: 0, sourceOutMs: 990 },
        { id: f.occ17, shotId: f.shot17Id, sourceInMs: 0, sourceOutMs: 10 },
      ],
    })),
  });
  expect(inspectEditorialCutContinuity(subFrameRight, f.seqId, f.occ16, f.occ17)).toMatchObject({ status: 'unavailable' });

  // 24fps k % 3 === 1 frame-snapped outgoing trim (13f = 542ms, outgoing sample = 541ms) must evaluate cleanly without throwing out-of-range.
  const trimKMod3Eq1 = ProjectSchema.parse({
    ...f.project,
    editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: [
        { id: f.occ16, shotId: f.shot16Id, sourceInMs: 0, sourceOutMs: 542 },
        { id: f.occ17, shotId: f.shot17Id, sourceInMs: 0, sourceOutMs: 1000 },
      ],
    })),
  });
  const report542 = inspectEditorialCutContinuity(trimKMod3Eq1, f.seqId, f.occ16, f.occ17);
  expect(report542.status).toBe('ready');
  if (report542.status !== 'ready') throw Error(report542.reason);
  expect(report542.left.sourceTimeMs).toBe(541);
  expect(report542.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({
    status: 'difference', leftTarget: { editable: true, sourceTimeMs: 541 },
  });
  expect(report542.subjects.find(s => s.key === `character:${IDS.character}`)).toMatchObject({
    status: 'difference', leftTarget: { editable: true, sourceTimeMs: 541 },
  });

  // Parented prop detects inherited parent rotation change and expires approval; character artwork sha256 change expires approval.
  const parentedProject = ProjectSchema.parse({
    ...f.project,
    shots: f.project.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== f.shot16SackId ? layer : { ...layer, parentLayerId: f.shot16DoorId }),
    }),
  });
  const approvedParented = approveEditorialCutContinuity(parentedProject, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: `asset:${f.sackAssetId}`, reason: '父级带动麻袋',
  });
  const approvedWithHero = approveEditorialCutContinuity(approvedParented, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: `character:${IDS.character}`, reason: '狗蛋表情切换',
  });
  const rotatedParent = ProjectSchema.parse({
    ...approvedWithHero,
    shots: approvedWithHero.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== f.shot16DoorId ? layer : { ...layer, rotationDeg: 25 }),
    }),
  });
  const afterParentRot = inspectEditorialCutContinuity(rotatedParent, f.seqId, f.occ16, f.occ17);
  if (afterParentRot.status !== 'ready') throw Error(afterParentRot.reason);
  expect(afterParentRot.subjects.find(s => s.key === `asset:${f.sackAssetId}`)).toMatchObject({ approvalStatus: 'stale' });
  expect(afterParentRot.subjects.find(s => s.key === `character:${IDS.character}`)).toMatchObject({ approvalStatus: 'approved' });

  const swappedHeroAsset = ProjectSchema.parse({
    ...approvedWithHero,
    assets: approvedWithHero.assets.map(asset => asset.id !== IDS.assetChar2 ? asset : { ...asset, sha256: '9'.repeat(64) }),
  });
  const afterHeroArtSwap = inspectEditorialCutContinuity(swappedHeroAsset, f.seqId, f.occ16, f.occ17);
  if (afterHeroArtSwap.status !== 'ready') throw Error(afterHeroArtSwap.reason);
  expect(afterHeroArtSwap.subjects.find(s => s.key === `character:${IDS.character}`)).toMatchObject({ approvalStatus: 'stale' });

  // Finalized shot, locked layer, and multi-occurrence reuse are exposed on jump targets.
  const occ16Repeat = randomUUID();
  const constrained = ProjectSchema.parse({
    ...f.project,
    shotFinals: [{ shotId: f.shot17Id, shot: '1'.repeat(64), assets: '2'.repeat(64), cast: '3'.repeat(64), dialogue: '4'.repeat(64), scene: '5'.repeat(64) }],
    shots: f.project.shots.map(shot => shot.id !== f.shot16Id ? shot : {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== f.shot16DoorId ? layer : { ...layer, locked: true }),
    }),
    editorialSequences: f.project.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: [...seq.occurrences, { id: occ16Repeat, shotId: f.shot16Id, sourceInMs: 0, sourceOutMs: 500 }],
    })),
  });
  const constrainedReport = inspectEditorialCutContinuity(constrained, f.seqId, f.occ16, f.occ17);
  if (constrainedReport.status !== 'ready') throw Error(constrainedReport.reason);
  const doorTarget = constrainedReport.subjects.find(s => s.key === `asset:${f.doorAssetId}`)!;
  expect(doorTarget.leftTarget).toMatchObject({ editable: false, editBlockReason: '该图层已锁定', sharedOccurrenceCount: 2 });
  expect(doorTarget.rightTarget).toMatchObject({ editable: false, editBlockReason: '该镜头已定稿', sharedOccurrenceCount: 1 });

  // Foreign project copy never retains another project's approval as approved.
  const approved = approveEditorialCutContinuity(f.project, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
    subjectKey: `asset:${f.doorAssetId}`, reason: '原项目认可',
  });
  const foreignCopy = ProjectSchema.parse({ ...approved, id: randomUUID() });
  const foreignReport = inspectEditorialCutContinuity(foreignCopy, f.seqId, f.occ16, f.occ17);
  if (foreignReport.status !== 'ready') throw Error(foreignReport.reason);
  expect(foreignReport.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({ approvalStatus: 'stale' });

  // Removing a previously approved layer surfaces the orphaned approval as stale and still revocable.
  const doorRemoved = ProjectSchema.parse({
    ...approved,
    shots: approved.shots.map(shot => shot.id !== f.shot17Id ? shot : {
      ...shot,
      layers: shot.layers.filter(layer => layer.id !== f.shot17DoorId),
    }),
  });
  const orphanReport = inspectEditorialCutContinuity(doorRemoved, f.seqId, f.occ16, f.occ17);
  if (orphanReport.status !== 'ready') throw Error(orphanReport.reason);
  expect(orphanReport.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toMatchObject({
    status: 'unknown', approvalStatus: 'stale', approvalReason: '原项目认可',
  });
  const cleaned = revokeEditorialCutContinuityApproval(doorRemoved, {
    sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17, subjectKey: `asset:${f.doorAssetId}`,
  });
  const cleanedReport = inspectEditorialCutContinuity(cleaned, f.seqId, f.occ16, f.occ17);
  if (cleanedReport.status !== 'ready') throw Error(cleanedReport.reason);
  expect(cleanedReport.subjects.find(s => s.key === `asset:${f.doorAssetId}`)).toBeUndefined();
});

it('executes editorial.cut-continuity inspect, jump, approve (1-undo/redo), stale rejection, and revoke via desktop automation (#2250)', () => {
  const f = buildShots15to17Fixture();
  editorProjectStore.open('cut-continuity-test.pandastage', f.project);
  try {
    const session = {
      sessionId: randomUUID(),
      projectId: f.project.id,
      instanceId: editorProjectStore.getProjectInstanceId()!,
    };
    let lastPreview: { shotId: string; startTimeMs?: number } | undefined;
    const run = (action: unknown) => executeDesktopAutomation(
      DesktopAutomationRendererRequestSchema.parse({
        sessionId: session.sessionId,
        requestId: randomUUID(),
        deadlineMs: Date.now() + 5000,
        appVersion: 'test',
        command: { name: 'editorial.cut-continuity', session, action },
      }),
      (_proj, shotId, _range, geometry) => {
        lastPreview = { shotId, startTimeMs: geometry?.startTimeMs };
        return true;
      },
    );

    // 1. Inspect with preview: 'left'
    const inspected = run({ kind: 'inspect', sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17, preview: 'left' });
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) throw Error(inspected.message);
    const report = inspected.data.report as ReturnType<typeof inspectEditorialCutContinuity>;
    expect(report.status).toBe('ready');
    if (report.status !== 'ready') throw Error(report.reason);
    expect(inspected.data.previewed).toBe(true);
    expect(lastPreview).toEqual({ shotId: f.shot16Id, startTimeMs: 1958 });
    const doorSubject = report.subjects.find(s => s.key === `asset:${f.doorAssetId}`)!;
    const revBefore = editorProjectStore.getSnapshot()!.revision;
    const historyBefore = editorProjectStore.history.getSnapshot();

    // 2. Read-only jump selects target shot/layer/time without mutating project or history
    const jumped = run({
      kind: 'jump', sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
      side: 'left', subjectKey: doorSubject.key,
    });
    expect(jumped.ok).toBe(true);
    expect(shotStore.getCurrentShotId()).toBe(f.shot16Id);
    expect(selectionStore.getSelectedLayerId()).toBe(f.shot16DoorId);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(958);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);
    expect(editorProjectStore.history.getSnapshot()).toEqual(historyBefore);

    // 3. Stale revision and stale digest are rejected cleanly
    const staleRev = run({
      kind: 'approve', expectedRevision: revBefore + 99, sequenceId: f.seqId,
      leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
      subjectKey: doorSubject.key, reason: '旧修订', expectedScopeDigest: doorSubject.scopeDigest,
    });
    expect(staleRev).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });

    const staleDigest = run({
      kind: 'approve', expectedRevision: revBefore, sequenceId: f.seqId,
      leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
      subjectKey: doorSubject.key, reason: '旧摘要', expectedScopeDigest: '0'.repeat(64),
    });
    expect(staleDigest).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });

    // 4. Approve commits in 1 undo step without touching shots; repeat approve is net-zero
    const approved = run({
      kind: 'approve', expectedRevision: revBefore, sequenceId: f.seqId,
      leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
      subjectKey: doorSubject.key, reason: '门板倒地后构图重摆', expectedScopeDigest: doorSubject.scopeDigest,
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) throw Error(approved.message);
    expect(approved.data.changed).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(f.project.shots);

    const revAfterApprove = editorProjectStore.getSnapshot()!.revision;
    const historyAfterApprove = editorProjectStore.history.getSnapshot();
    const repeatApprove = run({
      kind: 'approve', expectedRevision: revAfterApprove, sequenceId: f.seqId,
      leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
      subjectKey: doorSubject.key, reason: '门板倒地后构图重摆', expectedScopeDigest: doorSubject.scopeDigest,
    });
    expect(repeatApprove.ok).toBe(true);
    if (!repeatApprove.ok) throw Error(repeatApprove.message);
    expect(repeatApprove.data.changed).toBe(false);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revAfterApprove);
    expect(editorProjectStore.history.getSnapshot()).toEqual(historyAfterApprove);

    // 1x Undo restores unapproved state; 1x Redo restores approved state
    expect(editorProjectStore.undo()).toBe(true);
    const afterUndo = inspectEditorialCutContinuity(editorProjectStore.getSnapshot()!.project, f.seqId, f.occ16, f.occ17);
    if (afterUndo.status !== 'ready') throw Error(afterUndo.reason);
    expect(afterUndo.subjects.find(s => s.key === doorSubject.key)).toMatchObject({ approvalStatus: 'none' });

    expect(editorProjectStore.redo()).toBe(true);
    const afterRedo = inspectEditorialCutContinuity(editorProjectStore.getSnapshot()!.project, f.seqId, f.occ16, f.occ17);
    if (afterRedo.status !== 'ready') throw Error(afterRedo.reason);
    expect(afterRedo.subjects.find(s => s.key === doorSubject.key)).toMatchObject({ approvalStatus: 'approved', approvalReason: '门板倒地后构图重摆' });

    // 5. Revoke clears approval in 1 undo step
    const revAfterRedo = editorProjectStore.getSnapshot()!.revision;
    const revoked = run({
      kind: 'revoke', expectedRevision: revAfterRedo, sequenceId: f.seqId,
      leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17, subjectKey: doorSubject.key,
    });
    expect(revoked.ok).toBe(true);
    const afterRevoke = inspectEditorialCutContinuity(editorProjectStore.getSnapshot()!.project, f.seqId, f.occ16, f.occ17);
    if (afterRevoke.status !== 'ready') throw Error(afterRevoke.reason);
    expect(afterRevoke.subjects.find(s => s.key === doorSubject.key)).toMatchObject({ approvalStatus: 'none' });

    // A pinned preview is still available, but the active take must not be selected for editing.
    editorProjectStore.editProject(project => {
      const next = editShotTake(project, f.shot16Id, { kind: 'fork', name: '另一个版本' });
      const takeId = next.shotTakes!.find(set => set.shotId === f.shot16Id)!.takes[0]!.id;
      return {
        ...next,
        editorialSequences: next.editorialSequences!.map(seq => ({
          ...seq, occurrences: seq.occurrences.map(occ => occ.id === f.occ16 ? { ...occ, takeId } : occ),
        })),
      };
    }, '固定原演法');
    shotStore.select(f.shot17Id);
    selectionStore.clear();
    const beforePinJump = editorProjectStore.getSnapshot();
    const pinned = run({
      kind: 'jump', sequenceId: f.seqId, leftOccurrenceId: f.occ16, rightOccurrenceId: f.occ17,
      side: 'left', subjectKey: doorSubject.key,
    });
    expect(pinned).toMatchObject({ ok: true, data: {
      jumped: false, requiresTakeSwitch: true, target: { editable: false, layerId: f.shot16DoorId },
    } });
    expect(shotStore.getCurrentShotId()).toBe(f.shot17Id);
    expect(editorProjectStore.getSnapshot()).toBe(beforePinJump);
  } finally {
    editorProjectStore.clear();
  }
});
