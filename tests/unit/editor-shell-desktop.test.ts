import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function readSource(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

describe('Desktop EditorShell contract', () => {
  it('keeps one production owner per docked panel and retires the adaptive shell', () => {
    const shell = readSource('src/renderer/shell/EditorShell.tsx');
    const bar = readSource('src/renderer/shell/WorkbenchCommandBar.tsx');
    const inspector = readSource('src/renderer/shell/RightInspector.tsx');
    const assemblySurface = readSource(
      'src/renderer/styles/shell/layout/character-assembly-surface.css',
    );

    expect(shell.match(/<CanvasWorkspace/gu)).toHaveLength(1);
    expect(shell.match(/<RightInspector/gu)).toHaveLength(1);
    expect(shell.match(/<ResourceActivityDock/gu)).toHaveLength(1);
    expect(shell.match(/<TimelineDock/gu)).toHaveLength(1);
    expect(shell).not.toContain('<BottomWorkspace');
    expect(shell).toContain('<EditorWorkbench');
    expect(shell).not.toContain('<AdaptiveWorkspaceSwitcher');
    expect(shell).toContain('className="character-assembly-canvas-owner"');
    expect(shell).toContain(
      'inert={Boolean(characterFloatMode) || assemblyActive || undefined}',
    );
    expect(assemblySurface).toContain(
      ".editor-workspace-slot-canvas[data-character-assembly-active='true']",
    );
    expect(assemblySurface).toContain('visibility: hidden;');
    expect(bar).not.toContain('EDITOR_DEVICE_MODE_OPTIONS');
    expect(bar).not.toContain('editor-device-mode-selector');
    expect(bar).not.toContain('editor-device-mode-');

    expect(inspector).not.toContain("from './shellMode'");
  });

  it('keeps layout memory and responsive state outside Project, History, and IPC', () => {
    const shell = readSource('src/renderer/shell/EditorShell.tsx');
    const workbench = readSource('src/renderer/shell/EditorWorkbench.tsx');
    const preference = readSource('src/renderer/shell/editorWorkbenchLayout.ts');

    expect(workbench).toContain('createPortal(');
    expect(workbench).toContain('{panels[id]}</RetainedPanel>');
    expect(workbench).toContain('mounts.nodes[id], id');
    expect(preference).toContain('panda-stage:editor-workbench:v1');
    for (const layoutSource of [workbench, preference]) {
      expect(layoutSource).not.toMatch(
        /updateProject|editorProjectStore|historyStore|window\.pandaStage/u,
      );
    }
    expect(shell).not.toContain('localStorage');
    expect(shell).not.toContain('sessionStorage');
  });

  it('keeps the real workbench slot rules after the adaptive layout is retired', () => {
    const styles = readSource('src/renderer/styles.css');

    expect(styles).toMatch(
      /\.editor-workspace-slot\s*\{[\s\S]*?display:\s*grid;/u,
    );
    expect(styles).toContain('.editor-workspace-slot-canvas');
  });
});
