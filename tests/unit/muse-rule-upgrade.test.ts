import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { ProjectSchema, ShotService, type Project } from '../../src/domain';
import { MuseAdaptationReportQuerySchema, MuseAdaptationSchema } from '../../src/domain/models/museAdaptation';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { queryDesktopProject } from '../../src/renderer/shell/desktopAutomationQuery';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => { editorProjectStore.clear(); });

function sourceFixture() {
  const project = buildProject();
  const shot = project.shots[0]!;
  const sourceId = randomUUID();
  const source = { id: sourceId, name: '旧任务', shots: [{
    shotId: shot.id, scriptName: '旧剧本', name: shot.name, durationMs: shot.durationMs, stagingIntent: '旧走位',
    layerIds: shot.layers.map(layer => layer.id), dialogues: [], performances: [], snapshot: stableReceiptJson(shot),
  }] };
  return { project, source, shot };
}

function preview(project: Project, sourceId: string, shotIds: string[]) {
  editorProjectStore.open('C:/test/preview.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const sessionId = randomUUID();
  const target = MuseAdaptationReportQuerySchema.parse({
    kind: 'script-source', sourceId, ruleUpgrade: { mode: 'compressed', shotIds },
  });
  const guard = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()!, revision: snapshot.revision };
  expect(queryDesktopProject(sessionId, target)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(queryDesktopProject(sessionId, target, { ...guard, revision: guard.revision + 1 }))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  const answer = queryDesktopProject(sessionId, target, guard);
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  return answer;
}

it('leaves legacy source intent unknown after reopen and never upgrades on preview or cancel', () => {
  const { project, source, shot } = sourceFixture();
  const reloaded = ProjectSchema.parse(JSON.parse(JSON.stringify({ ...project, genesisScriptSources: [source] })));
  expect(preview(reloaded, source.id, [shot.id, randomUUID()])).toMatchObject({ ok: true, data: { dirty: false, ruleUpgrade: {
    applied: false, currentMode: null, currentProtection: null, proposedMode: 'compressed',
    proposedProtection: { originalDialogue: false, declaredResults: true, explicitlyRequired: true },
    rows: [{ shotId: shot.id, status: 'needs-evidence', outcomes: [] }, { status: 'not-in-source', outcomes: [] }],
  } } });
  expect(reloaded.genesisScriptSources![0]!.adaptation).toBeUndefined();
  expect(editorProjectStore.getSnapshot()!.project).toEqual(reloaded);
  expect(MuseAdaptationReportQuerySchema.safeParse({ kind: 'script-source', sourceId: source.id,
    ruleUpgrade: { mode: 'compressed', shotIds: [shot.id, shot.id] } }).success).toBe(false);
});

it('preserves evidence without inventing an old intent while new requests still default', () => {
  const { project, source, shot } = sourceFixture();
  const at = { chapter: '第六场', start: 1, end: 1 };
  const adaptation = { workId: randomUUID(), version: 'legacy-evidence', title: '旧任务', readThrough: at,
    excerpts: [{ key: 'kick', at, text: '她本来踢空。' }], links: [{ block: 1, sourceKeys: ['kick'], action: 'adapt',
      reason: '旧档未记录改编模式', actionOutcome: { label: '踢击', original: 'miss', candidate: 'hit' } }] };
  const loaded = ProjectSchema.parse({ ...project, genesisScriptSources: [{
    ...source, adaptation, adaptationBindings: [{ index: 0, shotId: shot.id }],
  }] });
  const reloaded = ProjectSchema.parse(JSON.parse(JSON.stringify(loaded)));
  expect(preview(reloaded, source.id, [shot.id])).toMatchObject({ ok: true, data: { dirty: false, ruleUpgrade: {
    applied: false, sourceVersion: 'legacy-evidence', currentMode: null, currentProtection: null,
    proposedMode: 'compressed', rows: [{ status: 'needs-choice', outcomes: [{
      original: 'miss', retainedCandidate: 'hit', beforeProtected: null, afterProtected: true, requiresChoice: true,
    }] }],
  } } });
  expect(reloaded.genesisScriptSources![0]!.adaptation).not.toHaveProperty('mode');
  expect(editorProjectStore.getSnapshot()!.project).toEqual(reloaded);
  expect(MuseAdaptationSchema.parse(adaptation).mode).toBe('compressed');
  expect(MuseAdaptationSchema.parse({ ...adaptation, mode: 'free' }).mode).toBe('free');
});

it('compares only retained declared source results and protects final and independently edited shots', () => {
  const { project, source, shot } = sourceFixture();
  const at = { chapter: '第六场', start: 1, end: 1 };
  const annotated = ProjectSchema.parse({ ...project, genesisScriptSources: [{
    ...source, adaptation: { workId: randomUUID(), version: 'old-v1', title: '旧任务', mode: 'free', readThrough: at,
      excerpts: [{ key: 'kick', at, text: '她本来踢空。' }], links: [{ block: 1, sourceKeys: ['kick'], action: 'adapt',
        reason: '原版导演选择', actionOutcome: { label: '踢击', original: 'miss', candidate: 'hit' } }] },
    adaptationBindings: [{ index: 0, shotId: shot.id }],
  }] });
  const result = preview(annotated, source.id, [shot.id]);
  expect(result).toMatchObject({ ok: true, data: { ruleUpgrade: { applied: false, currentMode: 'free', sourceVersion: 'old-v1',
    rows: [{ shotId: shot.id, status: 'needs-choice', outcomes: [{
      original: 'miss', retainedCandidate: 'hit', beforeProtected: false, afterProtected: true, requiresChoice: true,
    }] }],
  } } });
  const final = editShotApproval(annotated, shot.id, 'finalize');
  expect(preview(final, source.id, [shot.id])).toMatchObject({ ok: true, data: {
    ruleUpgrade: { rows: [{ status: 'keep-final' }] },
  } });
  const manual = ProjectSchema.parse({ ...annotated, shots: [{ ...shot, name: '后来手修' }] });
  expect(preview(manual, source.id, [IDS.shot])).toMatchObject({ ok: true, data: {
    ruleUpgrade: { rows: [{ status: 'keep-manual' }] },
  } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('后来手修');
});

it('explicitly applies the compared mode to only the selected evidenced shot, retaining legacy and protected shots on reopen', () => {
  const original = sourceFixture();
  const withSecond = new ShotService().create(original.project, { name: '旧镜二', durationMs: 1000 });
  const withThird = new ShotService().create(withSecond, { name: '定稿镜', durationMs: 1000 });
  const [shot, second, third] = withThird.shots;
  const at = { chapter: '一场', start: 1, end: 1 };
  const source = {
    ...original.source,
    shots: [shot!, second!, third!].map(row => ({ ...original.source.shots[0]!, shotId: row.id, name: row.name,
      durationMs: row.durationMs, layerIds: row.layers.map(layer => layer.id), snapshot: stableReceiptJson(row) })),
    adaptation: { workId: randomUUID(), version: '旧稿', title: '作品', readThrough: at,
      excerpts: [{ key: 'kick', at, text: '踢空。' }],
      links: [1, 2, 3].map(block => ({ block, sourceKeys: ['kick'], action: 'keep' as const,
        reason: '已记录的剧情结果', actionOutcome: { label: '踢击', original: 'miss' as const, candidate: 'miss' as const } })) },
    adaptationBindings: [shot!, second!, third!].map((row, index) => ({ index, shotId: row.id })),
  };
  const project = editShotApproval(ProjectSchema.parse({ ...withThird, genesisScriptSources: [source] }), third!.id, 'finalize');
  editorProjectStore.open('C:/test/legacy-rule.pandastage', project);
  const run = (shotIds: string[], expectedRevision = editorProjectStore.getSnapshot()!.revision) => {
    const sessionId = randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId,
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: {
        name: 'script.rule-upgrade.apply', session, expectedRevision, sourceId: source.id,
        ruleUpgrade: { mode: 'faithful', shotIds },
      } }), () => false);
  };
  const before = editorProjectStore.getSnapshot()!;
  expect(run([shot!.id], before.revision + 1)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(run([shot!.id, third!.id])).toMatchObject({ ok: true, data: {
    appliedShotIds: [shot!.id], rows: [{ status: 'review' }, { status: 'keep-final' }],
  } });
  const adopted = editorProjectStore.getSnapshot()!;
  expect(adopted.project.shots).toEqual(project.shots);
  expect(adopted.project.genesisScriptSources![0]!.adaptation).not.toHaveProperty('mode');
  expect(adopted.project.genesisScriptSources![0]!.shots.map(row => row.adaptationMode)).toEqual(['faithful', undefined, undefined]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(run([shot!.id])).toMatchObject({ ok: true, data: { appliedShotIds: [] } });
  expect(editorProjectStore.getSnapshot()).toBe(adopted);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted.project)));
  expect(preview(reopened, source.id, [shot!.id, second!.id, third!.id])).toMatchObject({ ok: true, data: {
    ruleUpgrade: { currentMode: null, sourceMode: null, mixedModes: true, rows: [{ currentMode: 'faithful' }, { currentMode: null }, { status: 'keep-final' }] },
  } });
});
