import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { BUILTIN_DIRECTOR_STYLES } from '../../src/domain/scene/director-style-pass';
import { planSeriesEpisode, planSeriesTemplate } from '../../src/domain/services/SeriesTemplateService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { buildProject, IDS } from '../unit/domain/testProject';

it('freezes a versioned template with actor and delivery slots; copies two standalone episodes without editing the pilot', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'panda-series-template-'));
  try {
    const service = new ProjectService();
    const origin = await service.createAt(parent, '试播集', { name: '试播集' });
    const assetSvg = encodeRgbaPng({ width: 1, height: 1, data: Uint8Array.from([255, 0, 0, 255]) });
    const base = buildProject();
    const sequenceId = randomUUID();
    const fixture = ProjectSchema.parse({ ...base, id: origin.project.id, name: '试播集',
      assets: base.assets.map(asset => ({ ...asset, relativePath: `assets/${asset.id}.png` })),
      directorStyles: [{ ...BUILTIN_DIRECTOR_STYLES[0]!, id: 'series-house', name: '系列风格' }],
      editorialSequences: [{ id: sequenceId, name: '正片', occurrences: [],
        presentations: [{ id: randomUUID(), name: '竖版', width: 1080, height: 1920, fit: 'cover' }] }],
    });
    await Promise.all(fixture.assets.map(asset => writeFile(path.join(origin.projectRoot, asset.relativePath), assetSvg)));
    await service.save(origin.projectRoot, fixture);
    const source = (await service.openReadOnly(origin.projectRoot)).project;
    const slotId = randomUUID();
    const series = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 2,
      retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
      slots: [{ id: slotId, label: '当班门卫', kind: 'actor' as const, required: true }],
    };
    const preview = planSeriesTemplate(source, series);
    expect(preview.issues).toEqual([]);
    expect(preview.missing).toMatchObject([{ id: slotId, kind: 'actor' }]);
    expect(preview.dependencies).toMatchObject({ director: [{ id: 'series-house' }], deliveries: [{ name: '竖版' }] });
    const template = await service.saveAsTemplate({ projectRoot: origin.projectRoot, project: source, revision: 0,
      templateName: '系列库-v2', parentDirectory: parent, series });
    const frozen = await service.readSeriesTemplate(template.projectRoot);
    expect(frozen.id).not.toBe(source.id);
    expect(frozen.shots).toEqual([]);
    expect((await service.inspectTemplate(template.projectRoot)).series?.spec.version).toBe(2);
    const makeEpisode = (order: number) => ({ episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: series.versionId,
      productionOrder: order, storyStart: 12 - order, storyEnd: 13 - order, resourceMode: 'frozen' as const });
    const first = makeEpisode(1);
    expect(planSeriesEpisode(frozen, first)).toMatchObject({ project: null, missing: [{ id: slotId }] });
    const firstEpisode = await service.createAt(parent, '第一集', { name: '第一集' }, template.projectRoot,
      { ...first, bindings: { [slotId]: IDS.character } });
    const secondEpisode = await service.createAt(parent, '第二集', { name: '第二集' }, template.projectRoot,
      { ...makeEpisode(2), resourceMode: 'independent', bindings: { [slotId]: IDS.character } });
    expect(new Set([source.id, frozen.id, firstEpisode.project.id, secondEpisode.project.id]).size).toBe(4);
    const reopened = (await service.openReadOnly(firstEpisode.projectRoot)).project;
    expect(reopened.characters[0]?.name).toBe('当班门卫');
    expect(reopened.seriesTemplate?.episode).toMatchObject({ productionOrder: 1, storyStart: 11, resourceMode: 'frozen' });
    const file = reopened.assets[0]!;
    expect(await readFile(path.join(firstEpisode.projectRoot, file.relativePath))).toEqual(Buffer.from(assetSvg));
    await service.save(firstEpisode.projectRoot, ProjectSchema.parse({ ...reopened, name: '本集专用名称' }));
    // A reflink and a fallback copy must both remain independent, unlike
    // hardlinks. Edit in-place, then take the first episode offline.
    await writeFile(path.join(firstEpisode.projectRoot, file.relativePath), 'changed locally');
    await rename(firstEpisode.projectRoot, path.join(parent, 'offline'));
    expect(await readFile(path.join(secondEpisode.projectRoot, file.relativePath))).toEqual(Buffer.from(assetSvg));
    expect(await readFile(path.join(template.projectRoot, file.relativePath))).toEqual(Buffer.from(assetSvg));
    expect((await service.openReadOnly(secondEpisode.projectRoot)).project.name).toBe('第二集');
    expect(await service.readSeriesTemplate(template.projectRoot)).toEqual(frozen);
    expect((await service.openReadOnly(origin.projectRoot)).project).toEqual(source);
  } finally { await rm(parent, { recursive: true, force: true }); }
});
