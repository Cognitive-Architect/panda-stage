import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CharacterService } from '../../src/domain/services/CharacterService';
import { LayerService } from '../../src/domain/services/LayerService';
import { ShotService } from '../../src/domain/services/ShotService';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { WorkbenchPerformanceRequestSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';

it('reopens native series identity bindings, separates a mistaken twin by saved evidence, and leaves old assemblies/assets untouched (#1853)', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-series-identity-'));
  try {
    const service = new ProjectService();
    const projectRoot = path.join(folder, 'episode.pandastage');
    let project = (await service.create(projectRoot, { name: '本集' })).project;
    const [oldAsset, stylizedAsset] = [randomUUID(), randomUUID()];
    const svg = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="${color}"/></svg>`;
    for (const [index, assetId] of [oldAsset, stylizedAsset].entries()) {
      const relativePath = `assets/assembly-${index}.svg`;
      await writeFile(path.join(projectRoot, relativePath), svg(index ? 'red' : 'blue'));
      project = { ...project, assets: [...project.assets, {
        id: assetId, name: `手绘部件-${index}`, kind: 'image', relativePath, mimeType: 'image/svg+xml',
        width: 1, height: 1, usage: 'character', keywords: [],
      }] };
    }
    const names = ['成人原画', '童年新画风', '相似的双胞胎'];
    const targets: { characterId: string; shotId: string; layerId: string }[] = [];
    for (const [index, name] of names.entries()) {
      const assetId = index === 1 ? stylizedAsset! : oldAsset!;
      const parts = adaptivePartsFixture(assetId).map((part, partIndex) => ({
        ...part, partId: randomUUID(),
        imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 },
        displayName: partIndex === 0 && index === 1 ? '手工修正头部' : part.displayName,
      }));
      project = new CharacterService().createAdaptiveParts(project, { name, parts });
      const characterId = project.characters.at(-1)!.id;
      project = new ShotService().create(project, { name, durationMs: 1000 });
      const shotId = project.shots.at(-1)!.id;
      const placed = new LayerService().createFromAdaptiveCharacter(project, shotId, characterId, { x: 100 + index * 100, y: 200 });
      project = placed.project;
      targets.push({ characterId, shotId, layerId: placed.layer.id });
    }
    project = new ShotService().create(project, { name: '同装配的另一场', durationMs: 1000 });
    const fallbackShot = project.shots.at(-1)!;
    const fallback = new LayerService().createFromAdaptiveCharacter(project, fallbackShot.id, targets[0]!.characterId, { x: 453, y: 236 });
    project = fallback.project;
    await service.save(projectRoot, project);
    const original = await readFile(path.join(projectRoot, 'project.json'));
    const originalAsset = await readFile(path.join(projectRoot, 'assets', 'assembly-0.svg'));
    const userData = path.join(folder, 'userdata');
    const editor = { projectId: project.id, projectRoot, revision: 7, openInstanceId: 1, episodeId: 'ep' };
    const newSession = () => createDesktopAutomationSeries({ userData, projectService: service,
      readLiveOpeningSnapshot: root => root === projectRoot ? { project, revision: 7, openInstanceId: 1, dirty: false } : null });
    let run = newSession();
    type Spec = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const send = (command: Spec) => run({ name: 'series.continuity', seriesId: 'show', ...command });
    const data = async (command: Spec) => {
      const result = await send(command);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await data({ action: 'link-episode', episode: {
      episodeId: 'ep', projectId: project.id, projectRoot, productionOrder: 1, label: '本集', story: { start: 0, end: 1000 },
    } });
    const bind = (objectId: string) => ({
      name: 'series.continuity' as const, seriesId: 'show', action: 'bind-appearance' as const,
      episodeId: 'ep', identityId: 'lead', label: '江小渔', objectId,
    });
    // Trusted workbench and Agent use the same schema/owner.
    const workbench = WorkbenchPerformanceRequestSchema.parse({ command: bind(targets[0]!.characterId), editor });
    expect(await run(workbench.command, workbench.editor)).toMatchObject({ ok: true, data: { binding: { identityId: 'lead' } } });
    expect(await run(bind(targets[1]!.characterId))).toMatchObject({ ok: true });
    expect(await data({ action: 'identity-list', episodeId: 'ep' })).toMatchObject({
      assemblies: names.map((label, index) => expect.objectContaining({ id: targets[index]!.characterId, label,
        ...(index < 2 ? { identityId: 'lead' } : { identityId: undefined }) })),
      bindings: expect.arrayContaining(targets.slice(0, 2).map(row => expect.objectContaining({ objectId: row.characterId, identityId: 'lead' }))),
    });
    // A resemblance/shared bitmap didn't bind the twin. Simulate one mistaken explicit binding.
    expect(await run(bind(targets[2]!.characterId))).toMatchObject({ ok: true });
    const context = { identityId: 'lead', episodeId: 'ep', topic: 'pose', story: { start: 0, end: 1000 } };
    for (const [index, { shotId, layerId }] of targets.entries()) {
      expect(await send({ action: 'capture', context, factId: `pose-${index}`, evidence: { shotId, layerId, timeMs: 0 } }))
        .toMatchObject({ ok: true });
    }
    await data({ action: 'record', context, factId: 'ambiguous', kind: 'story-declaration', declaredBy: '导演', value: '这句是谁说的？' });
    run = newSession();
    const correction = { episodeId: 'ep', objectId: targets[2]!.characterId, fromIdentityId: 'lead', toIdentityId: 'twin', toLabel: '双胞胎' };
    const preview = await data({ action: 'preview-identity-split', ...correction });
    expect(preview).toMatchObject({ affectsSavedProjects: false, impact: [
      { factId: 'pose-2', status: 'move', evidence: { layerId: targets[2]!.layerId } }, { factId: 'ambiguous', status: 'needs-choice' },
    ] });
    expect((await data({ action: 'query', identityIds: ['lead'] })).facts).toHaveLength(4);
    const apply = { name: 'series.continuity' as const, seriesId: 'show', action: 'apply-identity-split' as const,
      ...correction, expectedImpact: String(preview.expectedImpact) };
    expect(await run(apply, { ...editor, openInstanceId: 99 })).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(await run({ ...apply, expectedImpact: '0'.repeat(64) }, editor)).toMatchObject({ ok: false });
    expect(await run(apply, editor)).toMatchObject({ ok: true });
    run = newSession();
    expect(await run(apply)).toMatchObject({ ok: false });
    expect(await data({ action: 'query', identityIds: ['lead'] })).toMatchObject({ facts: [
      { id: 'pose-0', evidenceStatus: 'verified' }, { id: 'pose-1', evidenceStatus: 'verified' },
    ] });
    expect(await data({ action: 'query', identityIds: ['twin'] })).toMatchObject({ facts: [
      { id: 'pose-2', evidenceStatus: 'verified', state: { evidence: { layerId: targets[2]!.layerId } } },
    ] });
    expect(await data({ action: 'identity-list', episodeId: 'ep' })).toMatchObject({
      unresolved: [{ factId: 'ambiguous', alternativeIds: ['lead', 'twin'], value: '这句是谁说的？' }],
    });
    expect(await send({ action: 'resolve-identity-fact', episodeId: 'ep', factId: 'ambiguous', identityId: 'lookalike' })).toMatchObject({ ok: false });
    await data({ action: 'resolve-identity-fact', episodeId: 'ep', factId: 'ambiguous', identityId: 'twin' });
    expect(await data({ action: 'query', identityIds: ['twin'] })).toMatchObject({ facts: [
      { id: 'ambiguous', evidenceStatus: 'declared' }, { id: 'pose-2', evidenceStatus: 'verified' },
    ] });
    // The last assembly can move while the director explicitly retains the
    // story declaration under its old fictional identity (not engineering proof).
    const finalCorrection = { ...correction, fromIdentityId: 'twin', toIdentityId: 'guest', toLabel: '客串' };
    const finalPreview = await data({ action: 'preview-identity-split', ...finalCorrection });
    await data({ action: 'apply-identity-split', ...finalCorrection, expectedImpact: String(finalPreview.expectedImpact) });
    expect(await data({ action: 'identity-list', episodeId: 'ep' })).toMatchObject({
      unresolved: [{ factId: 'ambiguous', choices: [
        { identityId: 'twin', label: '双胞胎', available: true },
        { identityId: 'guest', label: '客串', available: true },
      ] }],
    });
    await data({ action: 'resolve-identity-fact', episodeId: 'ep', factId: 'ambiguous', identityId: 'twin' });
    run = newSession();
    expect(await data({ action: 'query', identityIds: ['twin'] })).toMatchObject({ facts: [
      { id: 'ambiguous', context: { identityId: 'twin' }, evidenceStatus: 'declared', historicalIdentityLabel: '双胞胎' },
    ] });
    expect(await data({ action: 'query', identityIds: ['guest'] })).toMatchObject({ facts: [
      { id: 'pose-2', evidenceStatus: 'verified' },
    ] });
    expect(await data({ action: 'identity-list', episodeId: 'ep' })).toMatchObject({
      identities: expect.arrayContaining([{ identityId: 'twin', label: '双胞胎' }]), unresolved: [],
    });
    // Old stores can contain the same identity at both levels in either order.
    // Exact occurrence wins regardless of insertion order, and a split only
    // carries saved facts whose effective identity really changed.
    for (const direction of ['appearance', 'assembly'] as const) {
      const seriesId = 'overlap-' + direction;
      const command = async (value: Spec) => {
        const response = await run({ name: 'series.continuity', seriesId, ...value });
        if (!response.ok) throw Error(response.message);
        return response.data;
      };
      await command({ action: 'link-episode', episode: { episodeId: 'ep', projectId: project.id, projectRoot,
        productionOrder: 1, label: '本集', story: { start: 0, end: 1000 } } });
      const first = targets[0]!, objects = [first.characterId, first.layerId];
      if (direction === 'assembly') objects.reverse();
      for (const objectId of objects) {
        await command({ action: 'bind-appearance', episodeId: 'ep', identityId: 'lead', label: '江小渔', objectId });
      }
      const boundFacts = [['exact', first.shotId, first.layerId], ['default', fallbackShot.id, fallback.layer.id]] as const;
      for (const [factId, shotId, layerId] of boundFacts) {
        await command({ action: 'capture', context, factId, evidence: { shotId, layerId, timeMs: 0 } });
      }
      run = newSession();
      const move = { episodeId: 'ep', fromIdentityId: 'lead', toIdentityId: 'guest', toLabel: '来客',
        objectId: direction === 'appearance' ? first.layerId : first.characterId };
      const preview = await command({ action: 'preview-identity-split', ...move });
      const changedFact = direction === 'appearance' ? 'exact' : 'default';
      const preservedFact = direction === 'appearance' ? 'default' : 'exact';
      expect(preview.impact).toEqual([expect.objectContaining({ factId: changedFact, status: 'move' })]);
      await command({ action: 'apply-identity-split', ...move, expectedImpact: String(preview.expectedImpact) });
      run = newSession();
      expect(await command({ action: 'query', identityIds: ['lead'] })).toMatchObject({
        facts: [{ id: preservedFact, evidenceStatus: 'verified' }],
      });
      expect(await command({ action: 'query', identityIds: ['guest'] })).toMatchObject({
        facts: [{ id: changedFact, evidenceStatus: 'verified' }],
      });
      const row = boundFacts.find(([factId]) => factId === changedFact)!;
      expect(await run({ name: 'series.continuity', seriesId, action: 'capture', context, factId: 'wrong-owner',
        evidence: { shotId: row[1], layerId: row[2], timeMs: 0 } })).toMatchObject({ ok: false });
    }

    // If the projector can still read a cached DTO but native file versions
    // cannot be checked, a mutation must not treat two unavailable stamps as equal.
    const filename = path.join(projectRoot, 'project.json');
    await rename(filename, filename + '.version-test');
    try {
      const cached = createDesktopAutomationSeries({ userData,
        projectService: { openReadOnly: async () => ({ project }) as Awaited<ReturnType<ProjectService['openReadOnly']>> } });
      expect(await cached({ ...bind(targets[0]!.characterId), identityId: 'never-assigned' })).toMatchObject({ ok: false,
        message: '当前分集文件不可读或正被修改。' });
    } finally {
      await rename(filename + '.version-test', filename);
    }
    expect(await readFile(path.join(projectRoot, 'project.json'))).toEqual(original);
    expect(await readFile(path.join(projectRoot, 'assets', 'assembly-0.svg'))).toEqual(originalAsset);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
