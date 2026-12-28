import { expect, it } from 'vitest';
import { ProjectSchema, planScriptPerformance } from '../../src/domain';
import { planSeriesTemplate } from '../../src/domain/services/SeriesTemplateService';
import { BUILTIN_DIRECTOR_STYLES } from '../../src/domain/scene/director-style-pass';
import { editDirectorPreference, backupDirectorPreference, hasActiveDirectorPreferences, resolveScopedDirectorPreferences, saveDirectorPreferences } from '../../src/domain/scene/director-preferences';
import { buildProject } from './domain/testProject';

it('corrects one record, narrows it, stops future recommendations, withdraws, deletes and restores without changing old decisions', () => {
  const baseline = BUILTIN_DIRECTOR_STYLES.find(style => style.id === 'restrained')!;
  const raw = buildProject();
  const old = resolveScopedDirectorPreferences(saveDirectorPreferences(raw, 'personal', { camera: { mode: 'style', cameraZoom: 1.9 } }),
    { styleId: baseline.id, preferences: { baseStyle: 'inherit' } }, 1, baseline, () => baseline)!;
  const initial = ProjectSchema.parse({ ...raw, directorPreferences: {
    personal: { camera: { mode: 'style', cameraZoom: 1.9 }, editing: { tailMs: 250 } },
    series: { rhythm: { pace: 0.8, reactionMs: 350 } },
  }, shots: raw.shots.map((shot, i) => i ? shot : { ...shot, direction: { style: old.style, sourceKey: 'old-authored',
    preferenceReceipt: old.receipt } }) });
  const run = (project: typeof initial) => {
    const value = resolveScopedDirectorPreferences(project, { styleId: baseline.id, preferences: { baseStyle: 'inherit' } },
      1, baseline, () => baseline)!;
    expect(project.shots).toEqual(initial.shots);
    return value;
  };
  const correct = editDirectorPreference(initial, { kind: 'correct', scope: 'personal', family: 'camera',
    values: { camera: { mode: 'style', cameraZoom: 1.45 } } });
  expect(run(correct).style.cameraZoom).toBe(1.45);
  const narrowed = editDirectorPreference(correct, { kind: 'narrow', scope: 'personal', family: 'camera', to: 'episode' });
  expect(run(narrowed).receipt.source.camera).toBe('episode');
  expect(narrowed.directorPreferences?.personal).toEqual({ editing: { tailMs: 250 } });
  const stopped = editDirectorPreference(narrowed, { kind: 'stop', scope: 'episode', family: 'camera' });
  expect(run(stopped).receipt.source.camera).toBe('system');
  expect(stopped.directorPreferences?.episode?.camera).toEqual({ mode: 'style', cameraZoom: 1.45 });
  expect(backupDirectorPreference(stopped, 'episode', 'camera').state).toBe('stopped');
  const resumed = editDirectorPreference(stopped, { kind: 'resume', scope: 'episode', family: 'camera' });
  expect(run(resumed).receipt.source.camera).toBe('episode');
  const withdrawn = editDirectorPreference(resumed, { kind: 'withdraw', scope: 'episode', family: 'camera' });
  expect(run(withdrawn).receipt.source.camera).toBe('system');
  expect(backupDirectorPreference(withdrawn, 'episode', 'camera').state).toBe('withdrawn');
  const backup = JSON.parse(JSON.stringify(backupDirectorPreference(withdrawn, 'episode', 'camera')));
  expect(saveDirectorPreferences(withdrawn, 'episode', withdrawn.directorPreferences!.episode!)).toBe(withdrawn);
  const removed = editDirectorPreference(withdrawn, { kind: 'delete', scope: 'episode', family: 'camera' });
  expect(removed.directorPreferences?.episode).toBeUndefined();
  const restored = editDirectorPreference(ProjectSchema.parse(JSON.parse(JSON.stringify(removed))),
    { kind: 'restore', scope: 'episode', family: 'camera', backup });
  expect(backupDirectorPreference(restored, 'episode', 'camera')).toEqual(backup);
  expect(run(restored).receipt.source.camera).toBe('system');
  expect(restored.directorPreferences?.series).toEqual(initial.directorPreferences?.series);
  expect(() => editDirectorPreference(restored, { kind: 'restore', scope: 'episode', family: 'camera',
    backup: { ...backup, projectId: crypto.randomUUID() } })).toThrow();
  expect(() => editDirectorPreference(restored, { kind: 'narrow', scope: 'episode', family: 'camera', to: 'series' })).toThrow();
});

it('does not activate a new director-style pass just because the only retained memory is inactive', () => {
  const raw = buildProject();
  const accepted = saveDirectorPreferences(raw, 'personal', { camera: { mode: 'style', cameraZoom: 1.9 } });
  const stopped = editDirectorPreference(accepted, { kind: 'stop', scope: 'personal', family: 'camera' });
  expect(hasActiveDirectorPreferences(stopped)).toBe(false);
  const plan = planScriptPerformance(stopped, '镜头：后续空镜\n时长：3s');
  expect(plan.direction).toBeUndefined();
  const corrected = editDirectorPreference(stopped, { kind: 'correct', scope: 'personal', family: 'camera',
    values: { camera: { mode: 'style', cameraZoom: 1.3 } } });
  expect(backupDirectorPreference(corrected, 'personal', 'camera').state).toBe('stopped');
});

it('retains inactive personal and series records in the official template, without leaking episode preferences', () => {
  let project = saveDirectorPreferences(buildProject(), 'personal', { camera: { mode: 'style', cameraZoom: 1.4 } });
  project = saveDirectorPreferences(project, 'series', { editing: { tailMs: 300 } });
  project = saveDirectorPreferences(project, 'episode', { role: { spacing: 1.2 } });
  project = editDirectorPreference(project, { kind: 'stop', scope: 'personal', family: 'camera' });
  project = editDirectorPreference(project, { kind: 'withdraw', scope: 'series', family: 'editing' });
  project = editDirectorPreference(project, { kind: 'stop', scope: 'episode', family: 'role' });
  const template = planSeriesTemplate(project, { seriesId: crypto.randomUUID(), templateId: crypto.randomUUID(),
    versionId: crypto.randomUUID(), version: 1, slots: [],
    retain: { actors: true, sets: true, recipes: false, director: true, subtitles: true, delivery: false } });
  expect(template.issues).toEqual([]);
  expect(template.project?.directorPreferences).toMatchObject({ personal: { camera: { cameraZoom: 1.4 } },
    series: { editing: { tailMs: 300 } }, inactive: { personal: { camera: 'stopped' }, series: { editing: 'withdrawn' } } });
  expect(template.project?.directorPreferences?.episode).toBeUndefined();
  expect(template.project?.directorPreferences?.inactive?.episode).toBeUndefined();
  expect(hasActiveDirectorPreferences(template.project!)).toBe(false);
});
