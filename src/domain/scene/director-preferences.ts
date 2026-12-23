import { DirectorPreferenceFamilySchema, DirectorPreferencePatchSchema, DirectorSavedPreferencesSchema,
  type DirectorPreferenceFamily, type DirectorPreferencePatch, type DirectorStyle, type ScriptDirection } from '../models/directorStyle';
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

export function saveDirectorPreferences(project: Project, scope: 'personal' | 'series' | 'episode', values: DirectorPreferencePatch | null) {
  const saved = DirectorSavedPreferencesSchema.parse({
    ...project.directorPreferences, [scope]: values === null ? undefined : DirectorPreferencePatchSchema.parse(values),
  });
  const compact = Object.fromEntries(Object.entries(saved).filter(([, value]) =>
    value && Object.values(value).some(item => item !== undefined)));
  const preferences = Object.keys(compact).length ? DirectorSavedPreferencesSchema.parse(compact) : undefined;
  if (JSON.stringify(preferences) === JSON.stringify(project.directorPreferences)) return project;
  return ProjectSchema.parse({ ...project, directorPreferences: preferences });
}

/** Only explicit preferences are inputs; a candidate or inferred approval is never a default. */
export function resolveScopedDirectorPreferences(project: Project, direction: ScriptDirection, block: number,
  baseline: DirectorStyle, styleById: (id: string) => DirectorStyle) {
  const patch = direction.preferences;
  const stored = project.directorPreferences;
  if (!patch && !stored) return undefined;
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
  const episode = { ...episodeStyle, ...stored?.episode, ...patch?.episode,
    camera: cameraInTier(episodeStyle?.camera, stored?.episode?.camera, patch?.episode?.camera, choices?.episode && { mode: choices.episode }) };
  const series = { ...seriesStyle, ...stored?.series, camera: cameraInTier(seriesStyle?.camera, stored?.series?.camera) };
  const ignored = [...new Set(patch?.ignore?.find(row => row.block === block)?.families ?? [])];
  const tiers: [Scope, DirectorPreferencePatch][] = [
    ['current', current], ['shot', shot], ['episode', episode], ['series', series],
    ['personal', stored?.personal ?? {}], ['system', fromStyle(inherited ? styleById('restrained') : baseline)],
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
