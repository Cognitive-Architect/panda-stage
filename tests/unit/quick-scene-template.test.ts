import { expect, it } from 'vitest';
import { DialogueService, LayerService, ProjectSchema, ShotService, applyScriptPerformancePlan, planScriptPerformance } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('plans independently remapped template occurrences and a script scene in a single formal batch', () => {
  const service = new ShotService();
  const replacementId = '10000000-0000-4000-8000-000000000010';
  const audioId = '10000000-0000-4000-8000-000000000011';
  let project = buildProject();
  project = ProjectSchema.parse({ ...project, assets: [...project.assets,
    { ...project.assets[0], id: replacementId, name: '新背景', relativePath: 'next.png' },
    { kind: 'audio', id: audioId, name: '音乐', relativePath: 'music.wav', mimeType: 'audio/wav', durationMs: 750, sha256: 'a'.repeat(64) },
  ], shots: project.shots.map(shot => ({ ...shot, audioClips: [{
    id: '10000000-0000-4000-8000-000000000012', assetId: audioId, name: '音乐', role: 'bgm', startMs: 0, endMs: 750,
  }] })) });
  project = new LayerService().setParent(project, IDS.shot, IDS.layerAsset, IDS.layerChar, 0);
  project = new DialogueService().create(project, { shotId: IDS.shot, characterId: IDS.character, text: '旧对白', pointTimeMs: 300 });
  project = service.saveShotTemplate(project, IDS.shot, { name: '酒馆', includeNonDialogueAudio: true });
  const template = project.shotTemplates![0]!;
  expect(template.snapshot.audioClips).toHaveLength(1);
  const shorter = planScriptPerformance(project, '镜头：不截断\n模板：酒馆\n时长：500ms\n---\n镜头：可生成');
  expect(shorter.applicableBlockCount).toBe(1);
  expect(shorter.blocks[0]?.scene.issues.at(-1)?.message).toContain('不能缩短');

  const script = [
    '镜头：第一场\n模板：酒馆\n对白：熊猫：新对白。\n表演：镜头时间=500ms｜淡入｜目标=角色1',
    '镜头：空镜',
    '镜头：第三场\n模板：酒馆',
  ].join('\n---\n');
  const plan = planScriptPerformance(project, script, { overrides: { pendingUnvoiced: true, scene: {
    1: { background: { kind: 'image', assetId: replacementId }, castPositions: { 0: { x: 760, y: 620 } } },
  } } });
  expect(plan.applicableBlockCount).toBe(3);
  const store = new EditorProjectStore();
  store.open('D:/quick-templates', project);
  expect(store.getSnapshot()?.revision).toBe(0);
  const result = applyScriptPerformancePlan(store.getSnapshot()!.project, plan, { allowPartialConfirm: true });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  store.updateProject(result.project, '快速创作');
  const restored = ProjectSchema.parse(JSON.parse(JSON.stringify(store.getSnapshot()?.project)));
  const [, first, middle, third] = restored.shots;
  expect([first?.name, middle?.name, third?.name]).toEqual(['第一场', '空镜', '第三场']);
  expect(first!.layers.find(layer => layer.id === first!.backgroundLayerId)?.source).toEqual({ kind: 'asset', assetId: replacementId });
  const firstRole = first!.layers.find(layer => layer.source.kind === 'character')!;
  const thirdRole = third!.layers.find(layer => layer.source.kind === 'character')!;
  expect(firstRole).toMatchObject({ x: 760, y: 620 });
  expect(firstRole.id).not.toBe(thirdRole.id);
  expect(first!.layers.some(layer => layer.parentLayerId === firstRole.id)).toBe(true);
  expect(third!.layers.some(layer => layer.parentLayerId === thirdRole.id)).toBe(true);
  expect(first!.dialogues.map(line => line.text)).toEqual(['新对白。']);
  expect(third!.dialogues).toHaveLength(0);
  expect(first!.timelineEvents).toHaveLength(1);
  expect(first!.audioClips[0]?.id).not.toBe(third!.audioClips[0]?.id);
  expect(JSON.stringify(restored.shotTemplates?.[0])).toBe(JSON.stringify(template));
  expect(service.deleteShotTemplate(restored, template.id).shots).toEqual(restored.shots);
  expect(store.history.getSnapshot().undoCount).toBe(1);
  store.undo();
  expect(store.getSnapshot()?.project.shots).toHaveLength(1);
  store.redo();
  expect(store.getSnapshot()?.project.shots).toHaveLength(4);
});

it('blocks only the missing template, leaving the valid draft available', () => {
  const project = buildProject();
  const withTemplate = new ShotService().saveShotTemplate(project, IDS.shot, { name: '酒馆' });
  const plan = planScriptPerformance(withTemplate, '镜头：缺模板\n模板：未保存\n---\n镜头：合法空镜');
  expect(plan.applicableBlockCount).toBe(1);
  expect(plan.blocks[0]?.scene.issues[0]?.message).toContain('找不到所选模板');
  expect(plan.candidateProject?.shots.at(-1)?.name).toBe('合法空镜');
});

it('replaces only the selected template character occurrence while preserving role identity and parents', () => {
  const source = buildProject();
  const donorId = '20000000-0000-4000-8000-000000000010';
  const artId = '10000000-0000-4000-8000-000000000010';
  const voiceId = '30000000-0000-4000-8000-000000000010';
  const exprId = '20000000-0000-4000-8000-000000000011';
  let project = ProjectSchema.parse({ ...source,
    assets: [...source.assets, { ...source.assets[0], id: artId, name: '访客图片', relativePath: 'visitor.png', sha256: 'a'.repeat(64) }],
    characters: [...source.characters, { ...source.characters[0], id: donorId, name: '访客', baseAssetId: artId, defaultVoiceProfileId: voiceId,
      defaultExpressionId: exprId, expressions: [{ id: exprId, name: '正常', assetId: artId }] }],
    voiceProfiles: [...source.voiceProfiles, { ...source.voiceProfiles[0], id: voiceId, characterId: donorId }],
  });
  project = new LayerService().setParent(project, IDS.shot, IDS.layerAsset, IDS.layerChar, 0);
  project = new ShotService().saveShotTemplate(project, IDS.shot, { name: '结构模板' });
  const plan = planScriptPerformance(project, '镜头：替换演出\n模板：结构模板\n---\n镜头：原结构\n模板：结构模板', {
    overrides: { scene: { 1: { cast: { 0: { characterId: donorId } } } } },
  });
  const changed = plan.candidateProject!.shots.at(-2)!;
  const untouched = plan.candidateProject!.shots.at(-1)!;
  const actor = changed.layers.find(layer => layer.source.kind === 'character')!;
  expect(actor.source).toMatchObject({ characterId: IDS.character });
  expect(actor.characterAppearance?.whole?.assetId).toBe(artId);
  expect(changed.layers.find(layer => layer.parentLayerId)?.parentLayerId).toBe(actor.id);
  expect(untouched.layers.find(layer => layer.source.kind === 'character')?.characterAppearance).toBeUndefined();
  expect(plan.candidateProject?.characters).toEqual(project.characters);
});

it('targets a declared production slot without redirecting its beat to an inherited role', () => {
  const project = new ShotService().saveShotTemplate(buildProject(), IDS.shot, { name: '旧场景' });
  const script = '镜头：续场\n模板：旧场景\n出场：熊猫\n表演：镜头时间=500ms｜淡入｜目标=草稿角色1';
  const plan = planScriptPerformance(project, script);
  const [inherited, declared] = plan.blocks[0]!.scene.cast;
  expect(inherited?.layerId).toBeTruthy();
  expect(declared?.layerId).toBeTruthy();
  expect(plan.performances).toMatchObject([{ status: 'ready', layerId: declared!.layerId }]);
  expect(plan.candidateProject?.shots.at(-1)?.timelineEvents.map(event => event.layerId)).toEqual([declared!.layerId]);
  const skipped = planScriptPerformance(project, script, { overrides: { scene: { 1: { cast: { 1: 'skip' } } } } });
  expect(skipped.performances).toMatchObject([{ status: 'issue', issueCode: 'TARGET_LAYER_UNRESOLVED' }]);
  expect(skipped.candidateProject?.shots.at(-1)?.timelineEvents).toEqual([]);
});
