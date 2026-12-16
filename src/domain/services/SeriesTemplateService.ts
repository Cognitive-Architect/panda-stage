import { BUILTIN_DIRECTOR_STYLES } from '../scene/director-style-pass';
import { ProjectSchema, type Project } from '../models/project';
import { SeriesEpisodeOptionsSchema, SeriesTemplateOptionsSchema, type SeriesEpisodeOptions, type SeriesTemplateOptions,
  type SeriesTemplateSlot } from '../models/seriesTemplate';
import { scanAssetReferences } from '../validators/referenceScanner';

export function seriesSlotValues(project: Project, kind: SeriesTemplateSlot['kind']) {
  switch (kind) {
    case 'actor': return project.characters.map(row => ({ id: row.id, name: row.name }));
    case 'recipe': return (project.actionRecipes ?? []).map(row => ({ id: row.id, name: row.name }));
    case 'director': return [...BUILTIN_DIRECTOR_STYLES, ...(project.directorStyles ?? [])].map(row => ({ id: row.id, name: row.name }));
    default: return project.assets.filter(row => kind === 'voice' ? row.kind === 'audio' : row.kind === 'image')
      .map(row => ({ id: row.id, name: row.name }));
  }
}

export function planSeriesTemplate(project: Project, raw: SeriesTemplateOptions) {
  const spec = SeriesTemplateOptionsSchema.parse(raw);
  const { retain } = spec;
  const slots = new Set<string>(), labels = new Set<string>();
  const issue: string[] = [];
  const profileShots = new Set(retain.delivery ? project.editorialSequences?.flatMap(sequence => sequence.presentations?.flatMap(profile =>
    [profile.introShotId, profile.outroShotId].filter((id): id is string => !!id)) ?? []) ?? [] : []);
  // Keep reusable definitions and required opening/closing artwork, not the pilot's editorial working shots.
  const draft: Project = { ...project, shots: project.shots.filter(shot => profileShots.has(shot.id)),
    shotFinals: undefined, shotTakes: undefined, shotSplitReceipts: undefined, genesisScriptSources: undefined,
    characters: retain.actors ? project.characters : [], voiceProfiles: retain.actors ? project.voiceProfiles : [],
    sharedScenes: retain.sets ? project.sharedScenes : undefined,
    compositions: retain.sets ? project.compositions : undefined,
    shotTemplates: retain.sets ? project.shotTemplates : undefined,
    actionRecipes: retain.recipes ? project.actionRecipes : undefined,
    directorStyles: retain.director ? project.directorStyles : undefined,
    editorialSequences: retain.delivery ? project.editorialSequences?.filter(row => row.presentations?.length)
      .map(row => ({ id: row.id, name: row.name, occurrences: [], presentations: row.presentations })) : undefined,
    activeEditorialSequenceId: undefined,
    exportPreferences: retain.delivery ? project.exportPreferences : undefined,
    libraryInstallations: retain.actors && retain.sets && retain.recipes ? project.libraryInstallations : undefined,
    seriesTemplate: { kind: 'template', spec, source: { projectId: project.id, projectName: project.name, updatedAt: project.updatedAt } },
  };
  if (!retain.subtitles) {
    const baseStyle = draft.subtitleStyles[0]!;
    draft.subtitleStyles = [baseStyle];
    draft.shots = draft.shots.map(shot => ({ ...shot, defaultSubtitleStyleId: baseStyle.id,
      dialogues: shot.dialogues.map(line => ({ ...line, subtitleStyleId: baseStyle.id, subtitleLocalStyle: undefined })) }));
    draft.shotTemplates = draft.shotTemplates?.map(row => ({ ...row, snapshot: { ...row.snapshot, defaultSubtitleStyleId: baseStyle.id } }));
  }
  for (const slot of spec.slots) {
    const label = slot.label.toLocaleLowerCase();
    if (slots.has(slot.id) || labels.has(label)) issue.push(`槽位“${slot.label}”重复。`);
    if (slot.defaultId && !seriesSlotValues(draft, slot.kind).some(row => row.id === slot.defaultId))
      issue.push(`槽位“${slot.label}”选用的模板资源不在保留范围。`);
    slots.add(slot.id); labels.add(label);
  }
  const validated = ProjectSchema.safeParse(draft);
  if (!validated.success) issue.push(...validated.error.issues.slice(0, 20).map(item => `${item.path.join('.')}: ${item.message}`));
  const all = validated.success ? validated.data : draft;
  const dependencies = { actors: all.characters.map(row => ({ id: row.id, name: row.name })), sets: all.shotTemplates?.map(row => ({ id: row.id, name: row.name })) ?? [],
    recipes: all.actionRecipes?.map(row => ({ id: row.id, name: row.name })) ?? [], director: all.directorStyles?.map(row => ({ id: row.id, name: row.name })) ?? [],
    deliveries: all.editorialSequences?.flatMap(row => row.presentations ?? []).map(row => ({ id: row.id, name: row.name })) ?? [],
    subtitleStyles: all.subtitleStyles.map(row => ({ id: row.id, name: row.name })),
    assets: all.assets.map(row => ({ id: row.id, name: row.name, isRequired: scanAssetReferences(all, row.id).length > 0 })),
  };
  // Keep packaged assets available as alternate inputs even when their first use is in a later episode.
  return { project: issue.length ? null : all, issues: issue, dependencies, slots: spec.slots,
    missing: spec.slots.filter(row => row.required && !row.defaultId).map(row => ({ id: row.id, label: row.label, kind: row.kind })) };
}

export function planSeriesEpisode(template: Project, raw: SeriesEpisodeOptions) {
  const episode = SeriesEpisodeOptionsSchema.parse(raw), state = template.seriesTemplate;
  if (!state || state.kind !== 'template') throw new Error('来源不是带版本的系列模板。');
  if (episode.templateVersionId && episode.templateVersionId !== state.spec.versionId)
    throw new Error('所选模板版本已经变化，请重新核对。');
  const missing: { id: string; label: string; kind: string }[] = [];
  const issues: string[] = [];
  const resolved: Record<string, string> = {};
  for (const slot of state.spec.slots) {
    const selected = episode.bindings?.[slot.id] ?? slot.defaultId;
    if (!selected && slot.required) missing.push(slot);
    if (selected && !seriesSlotValues(template, slot.kind).some(row => row.id === selected))
      issues.push(`槽位“${slot.label}”与模板资源类型或 ID 不匹配。`);
    else if (selected) resolved[slot.id] = selected;
  }
  if (Object.keys(episode.bindings ?? {}).some(id => !state.spec.slots.some(row => row.id === id))) issues.push('请求含未知版本的槽位。');
  if (missing.length || issues.length) return { project: null, missing, issues, resolved };
  const aliases = new Map<string, string>();
  for (const slot of state.spec.slots) {
    const target = resolved[slot.id];
    if (!target || slot.kind === 'recipe' || slot.kind === 'director' || slot.kind === 'voice') continue;
    if (aliases.has(target) && aliases.get(target) !== slot.label) {
      issues.push(`同一资源不能同时改为两个不同的本集角色或布景名（${slot.label}）。`);
      continue;
    }
    const existing = seriesSlotValues(template, slot.kind).find(item => item.id !== target && item.name === slot.label);
    if (existing && !Object.values(resolved).includes(existing.id)) {
      issues.push(`槽位名“${slot.label}”已被其他资源占用，请换一个选择或名称。`);
      continue;
    }
    aliases.set(target, slot.label);
  }
  if (issues.length) return { project: null, missing, issues, resolved };
  const adjustLibrary = <T extends { mode: 'follow' | 'frozen' | 'independent' }>(binding?: T): T | undefined =>
    !binding || episode.resourceMode === 'independent' ? undefined : { ...binding, mode: episode.resourceMode };
  const project = ProjectSchema.parse({ ...template,
    characters: template.characters.map(row => ({ ...row, name: aliases.get(row.id) ?? row.name,
      ...(row.importProvenance ? { importProvenance: { ...row.importProvenance, library: adjustLibrary(row.importProvenance.library) } } : {}) })),
    animations: template.animations.map(row => ({ ...row,
      ...(row.importProvenance ? { importProvenance: { ...row.importProvenance, library: adjustLibrary(row.importProvenance.library) } } : {}) })),
    assets: template.assets.map(row => ({ ...row, name: aliases.get(row.id) ?? row.name })),
    libraryInstallations: episode.resourceMode === 'independent' ? undefined : template.libraryInstallations?.map(row => adjustLibrary(row)!),
    seriesTemplate: { ...state, kind: 'episode', episode, resolved },
  });
  return { project, missing, issues, resolved };
}
