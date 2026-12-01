import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { migrateProject } from '../../src/domain';
import {
  getEditorShellRecoveryCandidate,
  getEditorShellPage,
  getEditorShellState,
  getEditorShellSessionRegion,
  shouldRenderProductSurface,
} from '../../src/renderer/shell/EditorShell';
import { parseEditorShellFlags } from '../../src/renderer/shell/useDebugFlag';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import exampleProject from '../../demo-project/project-v1.example.json';

describe('EditorShell state boundary', () => {
  it('selects no-project when the editor store has no snapshot', () => {
    const state = getEditorShellState(null);

    expect(state).toBe('no-project');
    expect(getEditorShellSessionRegion(state)).toBe('start-screen');
  });

  it('selects editor when the editor store has a snapshot', () => {
    const store = new EditorProjectStore();
    store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );

    const state = getEditorShellState(store.getSnapshot());

    expect(state).toBe('editor');
    expect(getEditorShellSessionRegion(state)).toBe(
      'editor-layout',
    );
  });

  it('starts in the project center and only permits editor with an open project', () => {
    expect(getEditorShellPage('project-center', null)).toBe('project-center');
    expect(getEditorShellPage('editor', null)).toBe('project-center');

    const store = new EditorProjectStore();
    store.open(
      'D:\\projects\\shell.pandastage',
      migrateProject(exampleProject),
    );

    expect(getEditorShellPage('project-center', store.getSnapshot())).toBe(
      'project-center',
    );
    expect(getEditorShellPage('editor', store.getSnapshot())).toBe('editor');
  });

  it('keeps debug and gateA orthogonal to the no-project/editor state', () => {
    expect(parseEditorShellFlags('')).toEqual({
      debug: false,
      gateA: false,
    });
    expect(parseEditorShellFlags('?debug=1')).toEqual({
      debug: true,
      gateA: false,
    });
    expect(parseEditorShellFlags('?gateA=1')).toEqual({
      debug: false,
      gateA: true,
    });
    expect(parseEditorShellFlags('?debug=1&gateA=1')).toEqual({
      debug: true,
      gateA: true,
    });
    expect(getEditorShellSessionRegion('no-project')).toBe(
      'start-screen',
    );
    expect(getEditorShellSessionRegion('editor')).toBe('editor-layout');
    expect(shouldRenderProductSurface(false)).toBe(true);
    expect(shouldRenderProductSurface(true)).toBe(false);

    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    expect(shell).toContain(
      "!renderProductSurface ? null : page === 'project-center'",
    );
    expect(shell).toContain('data-testid="gate-preview-overlay"');
  });

  it('owns the secure create flow in the shell and keeps the entry presentational', () => {
    const sources = [
      'src/renderer/shell/EditorShell.tsx',
      'src/renderer/shell/StartScreen.tsx',
      'src/renderer/shell/NewProjectEntry.tsx',
      'src/renderer/shell/NewProjectDialog.tsx',
    ].map((path) => readFileSync(path, 'utf8'));
    const [shellSource, ...presentationalSources] = sources;
    const source = sources.join('\n');
    const startScreenSource = presentationalSources.join('\n');

    // The legacy "coming soon" placeholder is gone; creation is real now.
    expect(source).not.toContain('新建项目（后续阶段启用）');
    expect(source).not.toMatch(
      /data-testid="new-project-button"[^>]*\sdisabled\s*(?:>|\/>)/u,
    );
    // The shell is the only owner of the creation IPC call.
    expect(shellSource).toContain('window.pandaStage.project.createAt');
    expect(shellSource).not.toMatch(/\.project\.create\s*\(/u);
    // The Renderer submits parts only and never assembles the project root.
    expect(source).not.toMatch(/\+\s*['"`]\.pandastage/u);
    expect(source).not.toMatch(/\$\{[^}]*\}\.pandastage/u);
    expect(source).not.toMatch(/\bjoin\s*\(/u);
    // Presentational surfaces stay free of session, store, and IPC ownership.
    expect(startScreenSource).not.toContain('recoveryCandidate');
    expect(startScreenSource).not.toContain('editorProjectStore');
    expect(startScreenSource).not.toContain('ProjectSessionController');
    expect(startScreenSource).not.toContain('window.pandaStage');
  });

  it('opens a created project through the one session, never the store directly', () => {
    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );

    expect(shell).toContain('session.switchProject(projectRoot)');
    expect(shell).not.toContain('editorProjectStore.open(');
    expect(shell.match(/<NewProjectDialog/gu)).toHaveLength(1);
    expect(shell.match(/session\.switchProject\(/gu)).toHaveLength(1);
  });

  it('selects one recovery banner only for editor state with a candidate', () => {
    const recoveryCandidate = {
      projectRoot: 'D:\\projects\\shell.pandastage',
      recoveryFilePath:
        'D:\\projects\\shell.pandastage\\recovery\\candidate.json',
      projectId: exampleProject.id,
      savedAtMs: 4_102_444_800_000,
      project: migrateProject(exampleProject),
    };
    const withCandidate = {
      trackedProjectRoot: recoveryCandidate.projectRoot,
      recoveryCandidate,
    };

    expect(
      getEditorShellRecoveryCandidate('no-project', withCandidate),
    ).toBeNull();
    expect(
      getEditorShellRecoveryCandidate('editor', {
        ...withCandidate,
        recoveryCandidate: null,
      }),
    ).toBeNull();
    expect(
      getEditorShellRecoveryCandidate('editor', withCandidate),
    ).toBe(recoveryCandidate);
    expect(
      getEditorShellRecoveryCandidate('editor', {
        ...withCandidate,
        recoveryCandidate: null,
      }),
    ).toBeNull();
  });

  it('keeps candidate state and project/session ownership out of the banner', () => {
    const banner = readFileSync(
      'src/renderer/shell/RecoveryCandidateBanner.tsx',
      'utf8',
    );

    expect(banner).not.toContain('useState');
    expect(banner).not.toContain('editorProjectStore');
    expect(banner).not.toContain('ProjectSessionController');
    expect(banner).not.toContain('window.pandaStage');
    expect(banner).not.toContain('recovery-open-row');
    expect(banner).not.toContain('editor-save-button');
    expect(banner).not.toContain('recovery-status-row');
  });

  it('keeps Project Center presentational and reuses the shell-owned lifecycle callbacks', () => {
    const projectCenter = readFileSync(
      'src/renderer/shell/ProjectCenterScreen.tsx',
      'utf8',
    );

    expect(projectCenter).toContain('<StartScreen');
    expect(projectCenter).not.toContain('editorProjectStore');
    expect(projectCenter).not.toContain('ProjectSessionController');
    expect(projectCenter).not.toContain('window.pandaStage');
    expect(projectCenter).toContain('data-testid="project-center-screen"');
  });

  it('selects the command bar for every editor candidate state and never for no-project', () => {
    expect(getEditorShellSessionRegion('no-project')).toBe(
      'start-screen',
    );
    expect(getEditorShellSessionRegion('editor')).toBe(
      'editor-layout',
    );

    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    expect(shell.indexOf('<ProjectCenterScreen')).toBeGreaterThan(-1);
    expect(shell.indexOf('<WorkbenchCommandBar')).toBeGreaterThan(-1);
    expect(shell.indexOf('<CanvasWorkspace')).toBeGreaterThan(-1);
    expect(shell).toContain(
      "page === 'project-center'",
    );
    expect(shell).toContain('data-testid="editor-top-region"');
    expect(shell).not.toContain('<EditorTopBar');
  });

  it('selects only ProjectCenterScreen for no-project and one fixed layout for editor', () => {
    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    const projectCenter = readFileSync(
      'src/renderer/shell/ProjectCenterScreen.tsx',
      'utf8',
    );

    expect(shell).not.toContain('CurrentNoProjectLegacySurface');
    expect(projectCenter).toContain('data-testid="project-center-screen"');
    expect(shell).toContain('data-testid="editor-layout"');
    expect(shell).toContain('data-testid="editor-body"');
    expect(shell.match(/<CanvasWorkspace/gu)).toHaveLength(1);
  });

  it('keeps project state, controller, preview, and create behavior out of the Quick Action Drawer', () => {
    const topBar = readFileSync(
      'src/renderer/shell/WorkbenchCommandBar.tsx',
      'utf8',
    );

    expect(topBar).not.toContain('editorProjectStore');
    expect(topBar).not.toContain('ProjectSessionController');
    expect(topBar).not.toContain('window.pandaStage');
    expect(topBar).not.toContain('StagePreview');
    expect(topBar).not.toMatch(/\.project\.create\s*\(/u);
    expect(topBar).not.toContain('createAt');
    // The drawer owns the entry only; the overlay itself lives in the shell.
    expect(topBar).not.toContain('ProductPreviewOverlay');
    expect(topBar).not.toContain('evaluateShotAtTime');
    expect(topBar).toContain('Play');
    expect(topBar).not.toContain('MoreHorizontal');
    expect(topBar).not.toContain('compact-project-menu');
    expect(topBar).toContain('项目中心');
    expect(topBar).toContain('打开项目文件夹');
    expect(topBar).toContain('关闭当前项目');
    expect(topBar).toMatch(
      /onClick=\{onPlaybackToggle \?\? onPreview\}[\s\S]*?data-testid="quick-action-play"/u,
    );
    expect(topBar).toMatch(
      /onSelect=\{onPreview\}[^\n]*data-testid="quick-action-preview"/u,
    );
  });

  it('keeps the product preview read-only and owned by the one shell session', () => {
    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    const overlay = readFileSync(
      'src/renderer/shell/ProductPreviewOverlay.tsx',
      'utf8',
    );

    // The shell passes the already-open project down; no second tree is built.
    expect(shell).toContain('project={projectSnapshot.project}');
    expect(shell).toContain('projectRoot={projectSnapshot.projectRoot}');
    expect(shell).toContain('shotId={currentShotId}');
    expect(shell).toContain('shotStore.getCurrentShotId');
    // Opening the preview must not mutate project/session state.
    expect(shell).toContain('const productPreviewOpenRef = useRef(false)');
    expect(shell).toContain('const productPreviewSessionRef = useRef(0)');
    expect(shell).toContain('const productPreviewOpenerRef = useRef<{');
    expect(shell).toContain('data-preview-surface-active={productPreviewSurfaceActive ?');
    expect(shell).toMatch(
      /const openProductPreview = \(\): void => \{[\s\S]*?setProductPreviewSurfaceActive\(false\);\s*setProductPreviewOpen\(true\);\s*\};/u,
    );
    expect(shell).toMatch(
      /const closeProductPreview = \(\): void => \{[\s\S]*?setProductPreviewSurfaceActive\(false\);\s*setProductPreviewOpen\(false\);[\s\S]*?requestAnimationFrame[\s\S]*?productPreviewSessionRef\.current !== sessionId[\s\S]*?currentIdentity\.projectRoot !== opener\.projectRoot[\s\S]*?opener\.element\.focus\(\{ preventScroll: true \}\);/u,
    );
    expect(shell).toMatch(
      /const commitProductPreviewSurface = useCallback\(\(\): void => \{\s*if \([\s\S]*?!productPreviewOpenRef\.current[\s\S]*?productPreviewSessionRef\.current !== productPreviewSessionId/u,
    );
    expect(shell).toContain('invalidateProductPreviewSession();');
    // The overlay never re-enters the session or store layer.
    expect(overlay).not.toContain('EditorShellSession');
    expect(overlay).not.toContain('ProjectSessionController');
    expect(overlay).not.toContain('switchProject');
    expect(overlay).not.toContain('saveCurrentProject');
  });

  it('keeps the in-app close inside the shell and off the top bar', () => {
    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    const topBar = readFileSync(
      'src/renderer/shell/WorkbenchCommandBar.tsx',
      'utf8',
    );
    const dialog = readFileSync(
      'src/renderer/shell/CloseConfirmDialog.tsx',
      'utf8',
    );

    // The drawer stays presentational: it reports intent, nothing else.
    expect(topBar).toContain('onClose(): void;');
    expect(topBar).toContain('onSelect={onClose}');
    expect(topBar).not.toContain('closeProject(');
    expect(topBar).not.toContain('editorProjectStore');
    expect(topBar).toContain('data-testid="quick-action-close"');
    // The dialog is a pure choice reporter with no lifecycle authority.
    expect(dialog).not.toContain('useState');
    expect(dialog).not.toContain('editorProjectStore');
    expect(dialog).not.toContain('useSyncExternalStore');
    // Only the shell owns the confirmation state and the close consequences.
    expect(shell).toContain(
      'const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);',
    );
    expect(shell).toContain('modalOpen={closeConfirmOpen || newProjectDialogOpen || exportOptionsOpen}');
    expect(shell).toContain('dirty={projectSnapshot.dirty}');
    expect(shell).toContain('projectName={projectSnapshot.project.name}');
    expect(shell).toContain('await session.closeProject()');
    // Closing the project also tears down the preview it was showing.
    const finishBody = shell.slice(
      shell.indexOf('const finishCloseProject'),
      shell.indexOf('const closeProject = async'),
    );
    expect(finishBody).toContain('invalidateProductPreviewSession();');
    expect(finishBody).toContain('setCloseConfirmOpen(false)');
    expect(finishBody).toContain("setOpenCandidatePath('')");
  });

  it('never closes the project before a successful save completes', () => {
    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    const closeBody = shell.slice(
      shell.indexOf('const closeProject = async'),
      shell.indexOf('const restoreRecovery = async'),
    );

    // Both failure branches return before the close runs.
    expect(closeBody).toMatch(
      /if \(!result\.ok\) \{[\s\S]*?closeProjectSaveFailureMessage[\s\S]*?return;/u,
    );
    expect(closeBody).toMatch(
      /if \(result\.acknowledgement === 'stale'\) \{[\s\S]*?return;/u,
    );
    expect(closeBody.indexOf('session.saveCurrentProject()')).toBeLessThan(
      closeBody.indexOf('finishCloseProject(choice, dirtyBeforeClose)'),
    );
    // Cancel short-circuits before any async work.
    expect(closeBody.indexOf("if (choice === 'cancel')")).toBeLessThan(
      closeBody.indexOf('setBusy(true)'),
    );
  });
});
