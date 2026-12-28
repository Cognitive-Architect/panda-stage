import { DirectorPreferenceBackupSchema, DirectorPreferenceEditSchema, DirectorPreferenceFamilySchema,
  DirectorPreferencePatchSchema, DirectorPreferenceScopeSchema, DirectorSavedPreferencesSchema,
  type DirectorPreferenceBackup, type DirectorPreferenceEdit, type DirectorPreferenceFamily, type DirectorPreferencePatch,
  type DirectorPreferenceScope, type DirectorSavedPreferences, type DirectorStyle, type ScriptDirection } from '../models/directorStyle';
import { ProjectSchema, type Project } from '../models/project';

type Scope = 'current' | 'shot' | 'episode' | 'series' | 'personal' | 'system';
const families = DirectorPreferenceFamilySchema.options;
const fromStyle = (style: DirectorStyle): DirectorPreferencePatch => ({
  performance: { intensity: style.intensity }, rhythm: { pace: style.pace, reactionMs: style.reactionMs },
  role: { spacing: style.spacing }, camera: { mode: 'style', cameraZoom: style.cameraZoom, composition: style.composition },
  soundFx: { mode: 'keep-native' }, editing: { tailMs: style.tailMs },
});

/** Camera is the only sparse preference family. Compose its defined
 * fields within one priority tier before looking for inherited values. */
function cameraInTier(...patches: DirectorPreferencePatch['camera'][]): DirectorPreferencePatch['camera'] {
  let result: DirectorPreferencePatch['camera'];
  for (const patch of patches) {
    if (!patch) continue;
    result = {
      mode: patch.mode,
      cameraZoom: patch.cameraZoom ?? result?.cameraZoom,
      composition: patch.composition ?? result?.composition,
    };
  }
  return result;
}

function commitPreferences(project: Project, draft: DirectorSavedPreferences) {
  const compact: DirectorSavedPreferences = {};
  for (const scope of DirectorPreferenceScopeSchema.options) {
    const values = draft[scope];
    if (!values || !Object.values(values).some(value => value !== undefined)) continue;
    compact[scope] = values;
    const inactive = Object.fromEntries(families.flatMap(family => {
      const state = draft.inactive?.[scope]?.[family];
      return values[family] && state ? [[family, state]] : [];
    }));
    if (Object.keys(inactive).length) (compact.inactive ??= {})[scope] = inactive;
  }
  const preferences = Object.keys(compact).length ? DirectorSavedPreferencesSchema.parse(compact) : undefined;
  if (JSON.stringify(preferences) === JSON.stringify(project.directorPreferences)) return project;
  return ProjectSchema.parse({ ...project, directorPreferences: preferences });
}

export function saveDirectorPreferences(project: Project, scope: DirectorPreferenceScope, values: DirectorPreferencePatch | null) {
  // A legacy whole-scope save never silently reactivates an explicitly stopped
  // or withdrawn family. A dedicated resume/recognize action is required.
  return commitPreferences(project, { ...project.directorPreferences,
    [scope]: values === null ? undefined : DirectorPreferencePatchSchema.parse(values) });
}

export function directorPreferenceState(saved: DirectorSavedPreferences | undefined, scope: DirectorPreferenceScope,
  family: DirectorPreferenceFamily): DirectorPreferenceBackup['state'] {
  return saved?.inactive?.[scope]?.[family] ?? 'active';
}

export function backupDirectorPreference(project: Project, scope: DirectorPreferenceScope, family: DirectorPreferenceFamily): DirectorPreferenceBackup {
  const value = project.directorPreferences?.[scope]?.[family];
  if (!value) throw Error('此范围没有这项偏好。');
  return DirectorPreferenceBackupSchema.parse({ format: 'director-preference', version: 1, projectId: project.id,
    scope, family, values: { [family]: value }, state: directorPreferenceState(project.directorPreferences, scope, family) });
}

/** Change precisely one stored preference. No Shot or existing decision receipt
 * participates in this edit. Inactive values remain available as evidence. */
export function editDirectorPreference(project: Project, raw: DirectorPreferenceEdit): Project {
  const action = DirectorPreferenceEditSchema.parse(raw);
  const { scope, family } = action;
  const saved = project.directorPreferences;
  const existing = saved?.[scope]?.[family];
  const state = directorPreferenceState(saved, scope, family);
  const draft: DirectorSavedPreferences = { ...saved };
  const write = (target: DirectorPreferenceScope, values: DirectorPreferencePatch | undefined, status: DirectorPreferenceBackup['state']) => {
    draft[target] = { ...draft[target], [family]: values?.[family] };
    draft.inactive = { ...draft.inactive, [target]: { ...draft.inactive?.[target],
      [family]: status === 'active' || !values ? undefined : status } };
  };
  if (action.kind === 'correct') {
    if (!action.values[family] || Object.values(action.values).filter(value => value !== undefined).length !== 1)
      throw Error('一次仅能纠正指定类别。');
    write(scope, action.values, state);
  } else if (action.kind === 'restore') {
    const backup = action.backup;
    if (backup.projectId !== project.id || backup.scope !== scope || backup.family !== family)
      throw Error('备份不属于此工程的此项偏好。');
    if (existing) throw Error('此项偏好已有记录；请先核对，不覆盖。');
    write(scope, backup.values, backup.state);
  } else {
    if (!existing) throw Error('此范围没有这项偏好。');
    const values = { [family]: existing } as DirectorPreferencePatch;
    switch (action.kind) {
      case 'stop':
        if (state === 'withdrawn') throw Error('此项已撤回认可，不再推荐。');
        write(scope, values, 'stopped'); break;
      case 'resume':
        if (state !== 'stopped') throw Error('仅可恢复已暂停推荐的认可偏好。');
        write(scope, values, 'active'); break;
      case 'withdraw': write(scope, values, 'withdrawn'); break;
      case 'recognize':
        if (state !== 'withdrawn') throw Error('仅可重新认可已撤回的偏好。');
        write(scope, values, 'active'); break;
      case 'delete': write(scope, undefined, 'active'); break;
      case 'narrow':
        if (DirectorPreferenceScopeSchema.options.indexOf(action.to) <= DirectorPreferenceScopeSchema.options.indexOf(scope))
          throw Error('仅可缩小到更具体的范围。');
        if (saved?.[action.to]?.[family]) throw Error('目标范围已有该项偏好；不会覆盖。');
        write(scope, undefined, 'active'); write(action.to, values, state); break;
    }
  }
  return commitPreferences(project, draft);
}

function activePreferences(saved: DirectorSavedPreferences | undefined, scope: DirectorPreferenceScope) {
  return Object.fromEntries(families.flatMap(family => {
    const value = saved?.[scope]?.[family];
    return value && directorPreferenceState(saved, scope, family) === 'active' ? [[family, value]] : [];
  })) as DirectorPreferencePatch;
}

export function hasActiveDirectorPreferences(project: Project): boolean {
  return DirectorPreferenceScopeSchema.options.some(scope => families.some(family =>
    project.directorPreferences?.[scope]?.[family] !== undefined &&
    directorPreferenceState(project.directorPreferences, scope, family) === 'active'));
}

/** Only explicit preferences are inputs; a candidate or inferred approval is never a default. */
export function resolveScopedDirectorPreferences(project: Project, direction: ScriptDirection, block: number,
  baseline: DirectorStyle, styleById: (id: string) => DirectorStyle) {
  const patch = direction.preferences;
  const stored = project.directorPreferences;
  if (!patch && !hasActiveDirectorPreferences(project)) return undefined;
  const slot = project.seriesTemplate?.spec.slots.find(row => row.kind === 'director');
  const seriesId = slot?.defaultId;
  const resolvedId = slot && project.seriesTemplate?.resolved?.[slot.id];
  const seriesStyle = seriesId ? fromStyle(styleById(seriesId)) : undefined;
  const episodeStyle = resolvedId && resolvedId !== seriesId ? fromStyle(styleById(resolvedId)) : undefined;
  const choices = direction.cameraChoices;
  const one = choices?.current?.block === block ? choices.current : undefined;
  const shotChoice = choices?.shots?.find(row => row.block === block);
  // Chosen A/B styles remain deliberate whole-style candidates. The narrow
  // hierarchy is enabled by explicit inherited-base selection. A nominated
  // shot or episode patch can still replace the selected style for that one
  // family, exactly as the original cameraChoices contract did.
  const inherited = patch?.baseStyle === 'inherit';
  const shotPatch = patch?.shots?.find(row => row.block === block)?.values;
  const selectedBase: DirectorPreferencePatch = inherited ? {} : fromStyle(baseline);
  const selectedDefaults = Object.fromEntries(families.flatMap(family =>
    shotPatch?.[family] !== undefined || patch?.episode?.[family] !== undefined ||
    family === 'camera' && (shotChoice || choices?.episode) ? [] :
      [[family, selectedBase[family]]])) as DirectorPreferencePatch;
  const current = { ...selectedDefaults, ...patch?.current,
    camera: cameraInTier(selectedDefaults.camera, patch?.current?.camera, one && { mode: one.mode }) };
  const shot = { ...shotPatch, camera: cameraInTier(shotPatch?.camera, shotChoice && { mode: shotChoice.mode }) };
  const savedEpisode = activePreferences(stored, 'episode'), savedSeries = activePreferences(stored, 'series');
  const episode = { ...episodeStyle, ...savedEpisode, ...patch?.episode,
    camera: cameraInTier(episodeStyle?.camera, savedEpisode.camera, patch?.episode?.camera, choices?.episode && { mode: choices.episode }) };
  const series = { ...seriesStyle, ...savedSeries, camera: cameraInTier(seriesStyle?.camera, savedSeries.camera) };
  const ignored = [...new Set(patch?.ignore?.find(row => row.block === block)?.families ?? [])];
  const tiers: [Scope, DirectorPreferencePatch][] = [
    ['current', current], ['shot', shot], ['episode', episode], ['series', series],
    ['personal', activePreferences(stored, 'personal')], ['system', fromStyle(inherited ? styleById('restrained') : baseline)],
  ];
  const source = {} as Record<DirectorPreferenceFamily, Scope>;
  const resolved = { ...baseline };
  let mode: 'style' | 'keep-native' = 'style';
  for (const family of families) {
    // Ignore all inherited preference tiers for this one shot/family, but
    // keep any expressly current instruction or shot-specific arrangement.
    const row = tiers.find(([scope, values]) => values[family] !== undefined &&
      (!ignored.includes(family) || scope === 'current' || scope === 'shot' || scope === 'system'))!;
    source[family] = row[0];
    switch (family) {
      case 'performance': Object.assign(resolved, row[1].performance); break;
      case 'rhythm': Object.assign(resolved, row[1].rhythm); break;
      case 'role': Object.assign(resolved, row[1].role); break;
      case 'camera': {
        const camera = row[1].camera!;
        mode = camera.mode;
        const eligible = tiers.filter(([scope], index) => index >= tiers.indexOf(row) &&
          (!ignored.includes(family) || scope === 'current' || scope === 'shot' || scope === 'system'));
        resolved.cameraZoom = eligible.find(([, value]) => value.camera?.cameraZoom !== undefined)![1].camera!.cameraZoom!;
        resolved.composition = eligible.find(([, value]) => value.camera?.composition !== undefined)![1].camera!.composition!;
        break;
      }
      case 'editing': Object.assign(resolved, row[1].editing); break;
      case 'soundFx': break; // Existing authored sound and effects stay as-is; no preference generator.
    }
  }
  return { style: resolved, receipt: { block, mode, source, ignored } };
}
