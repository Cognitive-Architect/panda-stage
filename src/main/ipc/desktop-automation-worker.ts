import { randomInt } from 'node:crypto';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { AutosaveService, EditorSaveOwner } from '../services/AutosaveService';
import type { ProjectService } from '../services/ProjectService';
import type { RecoveryService } from '../services/RecoveryService';

type Command = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'project.open' | 'project.close' | 'project.save' | 'query' | 'dialogue.update' | 'undo' | 'redo';
}>;
type Failure = Extract<DesktopAutomationResult, { ok: false }>;
const fail = (code: Failure['code'], message: string): Failure => ({ ok: false, code, message });

/** Metadata only. AutosaveService owns the one accepted snapshot, history and
 * dirty baseline. A foreground handoff disables worker writes before loading. */
export function createEpisodeEditorCommands(options: {
  projects: ProjectService; autosave: AutosaveService; recovery: RecoveryService; available: () => boolean;
}) {
  const { projects, autosave, recovery } = options;
  let active: { root: string; owner: EditorSaveOwner; instanceId: number } | undefined;
  let busy = false;
  let sequence = randomInt(1_000_000, 1_000_000_000);
  const stale = () => fail('STALE_SESSION', '原后台工程已切换，请重新核对当前工程。');
  return {
    owns: () => !!active || busy,
    handoff() {
      if (busy) return false;
      if (active) {
        if (autosave.borrowSaveOwner(active.root) !== active.owner || autosave.trackedProjectCount() !== 1) return false;
        autosave.disconnectEditor();
        active = undefined;
      }
      return true;
    },
    async invoke(command: Command, sessionId: string, connected: () => boolean): Promise<DesktopAutomationResult> {
      if (busy || !options.available()) return fail('UNAVAILABLE', '后台编辑暂不可用。');
      busy = true;
      try {
        if (command.name === 'project.open') {
          if (!command.background || active || command.sessionId !== sessionId || command.expected !== null ||
              autosave.trackedProjectCount()) return stale();
          const document = projects.offerOpened(await projects.open(command.projectRoot));
          const { projectRoot: root, openToken, project } = document;
          if (document.upgradeSourceVersion || !openToken) return fail('UNAVAILABLE', '请在工作台核对工程版本。');
          const instanceId = ++sequence;
          const opening = projects.claimOpened({ projectRoot: root, projectId: project.id, openInstanceId: instanceId, openToken });
          let unreadable = false;
          const candidate = await recovery.detectOpened(root, project, { onUnreadableOnly: () => { unreadable = true; } });
          if (candidate || unreadable) return fail('UNAVAILABLE', '请先在工作台核对恢复稿。');
          opening.check();
          if (!options.available() || !connected() || autosave.trackedProjectCount()) return stale();
          autosave.trackOpened(root, opening.project, instanceId, openToken);
          const owner = autosave.borrowSaveOwner(root);
          if (!owner?.directory) {
            autosave.cancelOpened({ projectRoot: root, openInstanceId: instanceId, openToken, projectId: project.id });
            return stale();
          }
          active = { root, owner, instanceId };
          return { ok: true, data: { changed: true, project: { id: project.id, root, instanceId, revision: 0, dirty: false } } };
        }
        if (!active) return stale();
        const { root, owner, instanceId } = active;
        const snapshot = autosave.borrowValidatedSnapshot(root);
        if (!snapshot || snapshot.openInstanceId !== instanceId || owner !== autosave.borrowSaveOwner(root)) return stale();
        const { project, revision, dirty } = snapshot;
        const session = { sessionId, projectId: project.id, instanceId };
        const expected = command.name === 'query' ? command.snapshot :
          'session' in command ? { ...command.session, revision: command.expectedRevision } :
            command.expected && { ...command.expected, sessionId: command.sessionId };
        if (expected ? expected.sessionId !== sessionId || expected.projectId !== project.id ||
            expected.instanceId !== instanceId : command.name !== 'query') return stale();
        if (expected && expected.revision !== revision && (command.name !== 'query' || expected.revision !== undefined))
          return fail('REVISION_CONFLICT', '请核对最新修订。');
        const guard = { ...session, revision };
        if (command.name === 'query' && command.target.kind !== 'project') return fail('UNAVAILABLE', '请接回工作台查询。');
        if (command.name === 'undo' && command.correctionOf) return fail('REVISION_CONFLICT', '该后台命令不支持自动纠错。');
        const action = command.name === 'dialogue.update' ? { shotId: command.shotId, dialogueId: command.dialogueId, text: command.text }
          : command.name === 'undo' || command.name === 'redo' ? command.name : undefined;
        const result = autosave.workerTurn(root, owner, guard, action);
        if (command.name === 'query') return { ok: true, data: { session, revision, dirty, paused: false,
          project: { id: project.id, root, name: project.name, schemaVersion: project.schemaVersion,
            fps: project.fps, width: project.width, height: project.height, shotCount: project.shots.length,
            assetCount: project.assets.length, characterCount: project.characters.length, currentShotId: null },
          desktopAvailability: { hasProject: true, dirty, paused: false, busy: false,
            navigationBlocked: true, lifecycleAvailable: true, visualAvailable: false } } };
        if (command.name === 'project.close') {
          if (dirty) return fail('UNSAVED_CHANGES', '请先正式保存或接回工作台。');
          await autosave.stop(root);
          active = undefined;
          return { ok: true, data: { changed: true, project: null } };
        }
        if (command.name === 'project.save') {
          if (!dirty) return { ok: true, data: { changed: false, status: 'clean', revision, dirty } };
          const proof = { projectRoot: root, projectId: project.id, revision, openInstanceId: instanceId,
            updateToken: result.updateToken, receiptOnly: true as const };
          const saved = await projects.saveTracked(proof);
          if (!saved.nextUpdateToken || saved.nextUpdateToken !== autosave.getSavedUpdateToken(proof))
            return { ...fail('COMMAND_FAILED', '请核对原保存结果。'), outcomeUnknown: true };
          return { ok: true, data: { changed: true, status: 'saved', savedRevision: revision,
            ...(saved.savedPerformanceIssues?.length && { savedPerformanceIssues: saved.savedPerformanceIssues }),
            revision, dirty: false, editorSynced: true } };
        }
        return { ok: true, data: { command: command.name, changed: result.changed, revision: result.revision, dirty: result.dirty,
          ...(typeof action === 'string' ? { [action === 'undo' ? 'undone' : 'redone']: result.label } : action) } };
      } catch (error) {
        const failure = fail('COMMAND_FAILED', error instanceof Error ? error.message : '请重新核对工程版本。');
        return command.name === 'project.save' ? { ...failure, outcomeUnknown: true } : failure;
      } finally {
        busy = false;
      }
    },
  };
}
