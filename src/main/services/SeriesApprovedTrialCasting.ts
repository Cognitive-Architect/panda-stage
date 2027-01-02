import { ProjectSchema, type Project } from '../../domain/models/project';
import type { ProjectDocument } from '../../shared/project-api';
import type { ProjectService } from './ProjectService';
import type { LocalResourceLibraryService } from './LocalResourceLibraryService';
import { ProjectResourceImportService } from './ProjectResourceImportService';

/** Single-episode creation can select a newly recognized assembly, without
 * upgrading an old installed actor, modifying a template, or affecting a
 * queued batch. Reuse the verified library import transaction on the new
 * unopened project and preserve the old definition for retained content. */
export async function castApprovedTrials(document: ProjectDocument, template: Project,
  projects: ProjectService, library: LocalResourceLibraryService, recognizedDefault = false): Promise<ProjectDocument> {
  const state = document.project.seriesTemplate;
  if (state?.kind !== 'episode' || !state.episode || (state.episode.resourceMode !== 'follow' && !recognizedDefault)) return document;
  const targets = state.spec.slots.flatMap(slot => {
    if (slot.kind !== 'actor' || state.episode?.bindings?.[slot.id] || !slot.defaultId) return [];
    const actor = template.characters.find(row => row.id === slot.defaultId);
    const link = actor?.importProvenance?.library;
    return actor && link?.mode === 'follow' ? [{ slot, actor, link }] : [];
  });
  if (!targets.length) return document;
  const directory = await library.knownDirectory();
  if (!directory) throw Error('未找到可信的系列资源库，无法核对跟随角色的新认可版本。可选择冻结模板版本。');
  let latest = document.project, revision = 0;
  const snapshot = () => ({ project: latest, revision, projectRoot: document.projectRoot });
  const scope = () => ({ project: latest, baseRevision: revision, projectRoot: document.projectRoot });
  const resources = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: snapshot });
  const entries = await library.list(directory, { includeRetired: true });
  const usedEntries = new Set<string>();
  for (const { slot, actor, link } of targets) {
    const entry = entries.find(row => row.id === link.entryId);
    if (!entry || entry.kind !== 'character' || entry.definitionId !== actor.importProvenance!.sourceDefinitionId)
      throw Error('模板绑定的角色库条目不可核对，请选择冻结模板版本。');
    if (entry.retired) continue;
    // A full reviewed actor and a selected-parts trial share the same
    // package seal. A newer ordinary release is not director approval.
    const oldIndex = entry.versions.findIndex(row => row.id === link.versionId);
    if (oldIndex < 0) throw Error('模板角色的原库版本已不可核对，请选择冻结模板版本。');
    const approved = entry.versions.slice(oldIndex + 1).filter(row => row.review === 'approved').at(-1);
    if (!approved) continue;
    const available = await library.resolveVersion(directory, entry.id, approved.id);
    if (available.entry.retired || available.characterId !== entry.definitionId ||
        available.version.review !== 'approved' || available.version.reviewedDigest !== approved.reviewedDigest)
      throw Error('认可角色版本已变化，请重新选角。');
    if (link.localOverrideSlots?.length || Object.keys(link.pendingSlots ?? {}).length)
      throw Error('模板角色含本地选件或待恢复历史，请显式选角或冻结模板版本。');
    const selected = await resources.selectSourceProject(scope(),
      available.projectRoot, false, false, { entryId: entry.id, versionId: available.version.id,
        characterId: available.characterId, mode: state.episode.resourceMode, reviewedDigest: available.version.reviewedDigest,
        resource: { kind: 'character', id: available.characterId } });
    if (!selected.ok || selected.status !== 'selected') throw Error('新认可角色包不可导入，请选择冻结模板版本。');
    const imported = await resources.importResources({ ...scope(), sourceToken: selected.sourceToken,
      resources: [{ kind: 'character', id: available.characterId }] });
    const chosen = imported.importedCharacters.find(row => row.importProvenance?.library?.versionId === available.version.id);
    if (!chosen) throw Error('无法核对新集实际角色装配。');
    latest = imported.project; revision = imported.savedRevision;
    // Retain the template's old actor for any existing intro/outro, composition
    // or action reference. Only the new episode slot owns the new cast alias.
    let priorName = actor.name + '（模板旧版）';
    for (let suffix = 2; latest.characters.some(row => row.id !== actor.id && row.name === priorName); suffix++)
      priorName = actor.name + '（模板旧版' + suffix + '）';
    const revised = ProjectSchema.parse({ ...latest,
      characters: latest.characters.map(row => row.id === actor.id ? { ...row, name: priorName } : row.id === chosen.id ? { ...row, name: slot.label } : row),
      seriesTemplate: { ...latest.seriesTemplate!, resolved: { ...latest.seriesTemplate!.resolved, [slot.id]: chosen.id } },
    });
    latest = (await projects.save(document.projectRoot, revised)).project;
    revision++;
    usedEntries.add(entry.id);
  }
  for (const id of usedEntries) await library.rememberProject(id, document.projectRoot);
  return { ...document, project: latest };
}
