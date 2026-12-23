import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { readMuseAdaptation } from '../../src/domain/scene/museAdaptation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { queryDesktopProject } from '../../src/renderer/shell/desktopAutomationQuery';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject } from '../unit/domain/testProject';

it('converts one legacy shot in a disposable disk copy and reopens without changing the original or reapplying', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'muse-rule-upgrade-'));
  try {
    const projects = new ProjectService();
    const originalRoot = path.join(dir, '原版.pandastage');
    const copyRoot = path.join(dir, '试录.pandastage');
    const empty = (await projects.create(originalRoot, { name: '旧剧本' })).project;
    const planned = planScriptPerformance({ ...buildProject(), id: empty.id, shots: [] },
      '镜头：第六场\n对白：旁白：她踢空了。\n---\n镜头：后镜\n对白：旁白：故意停了一下。');
    const captured = captureGenesisScriptSource(planned)!;
    const [first, second] = captured.shots;
    const source = captured.genesisScriptSources![0]!;
    const at = { chapter: '六', start: 1, end: 1 };
    const legacy = ProjectSchema.parse({ ...captured, genesisScriptSources: [{
      ...source, adaptation: { workId: randomUUID(), version: '旧版', title: '旧剧本', readThrough: at,
        excerpts: [{ key: 'kick', at, text: '她踢空了。' }],
        links: [{ block: 1, sourceKeys: ['kick'], action: 'keep', reason: '原剧情',
          actionOutcome: { label: '踢击', original: 'miss', candidate: 'miss' } }] },
      adaptationBindings: [{ shotId: first!.id, index: 0 }],
    }] });
    await projects.save(originalRoot, legacy);
    const original = (await projects.openReadOnly(originalRoot)).project;
    await cp(originalRoot, copyRoot, { recursive: true });
    editor.open(copyRoot, (await projects.openReadOnly(copyRoot)).project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID();
    const session = { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId()! };
    const ruleUpgrade = { mode: 'compressed' as const, shotIds: [first!.id, second!.id] };
    const answer = queryDesktopProject(sessionId, { kind: 'script-source', sourceId: source.id, ruleUpgrade },
      { ...session, revision: before.revision });
    expect(answer).toMatchObject({ ok: true, data: { ruleUpgrade: { applied: false, rows: [
      { status: 'review', currentMode: null }, { status: 'needs-evidence' },
    ] } } });
    expect(editor.getSnapshot()).toBe(before);
    const apply = (revision: number) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'script.rule-upgrade.apply', session, sourceId: source.id, expectedRevision: revision, ruleUpgrade },
    }), () => false);
    expect(apply(before.revision)).toMatchObject({ ok: true, data: { appliedShotIds: [first!.id] } });
    const adopted = editor.getSnapshot()!;
    expect(apply(adopted.revision)).toMatchObject({ ok: true, data: { appliedShotIds: [] } });
    expect(editor.getSnapshot()).toBe(adopted);
    await projects.save(copyRoot, adopted.project);
    editor.clear();
    const reopened = (await projects.openReadOnly(copyRoot)).project;
    editor.open(copyRoot, reopened);
    expect(reopened.shots).toEqual(original.shots);
    expect(reopened.genesisScriptSources![0]!.adaptation).toEqual(original.genesisScriptSources![0]!.adaptation);
    expect(readMuseAdaptation(reopened, { kind: 'script-source', sourceId: source.id, shotId: first!.id })?.mode).toBe('compressed');
    expect(readMuseAdaptation(reopened, { kind: 'script-source', sourceId: source.id, shotId: second!.id })?.mode).toBeUndefined();
    expect(editor.getSnapshot()!.dirty).toBe(false);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    expect((await projects.openReadOnly(originalRoot)).project).toEqual(original);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
