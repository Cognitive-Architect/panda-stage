import { existsSync, readFileSync } from 'node:fs';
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
    const left = readSource('src/renderer/shell/LeftWorkspace.tsx');
    const inspector = readSource('src/renderer/shell/RightInspector.tsx');
    const assemblySurface = readSource(
      'src/renderer/styles/shell/layout/s17-02--character-assembly-surface.css',
    );

    expect(shell.match(/<CanvasWorkspace/gu)).toHaveLength(1);
    expect(shell.match(/<RightInspector/gu)).toHaveLength(1);
    expect(shell.match(/<LeftWorkspace/gu)).toHaveLength(1);
    expect(shell.match(/<TimelineDock/gu)).toHaveLength(1);
    expect(shell).not.toContain('<BottomWorkspace');
    expect(shell).toContain('data-editor-device-mode="desktop"');
    expect(shell).toContain('data-editor-shell-layout="desktop"');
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

    // The Cloud Touch switcher, its orientation store and the device-mode
    // options are retired together; only the shared layout-mode type remains.
    expect(
      existsSync('src/renderer/shell/AdaptiveWorkspaceSwitcher.tsx'),
    ).toBe(false);
    expect(existsSync('src/renderer/shell/adaptiveEditorShell.ts')).toBe(false);
    expect(readSource('src/renderer/shell/shellMode.ts')).toContain(
      "export type EditorShellLayoutMode = 'desktop' | 'landscape' | 'portrait';",
    );
    expect(left).toContain("from './shellMode'");
    expect(inspector).toContain("from './shellMode'");
    expect(left).toContain('shellMode?: EditorShellLayoutMode');
    expect(inspector).toContain('shellMode?: EditorShellLayoutMode');
    expect(inspector).toContain('compact?: boolean');
  });

  it('keeps layout memory and responsive state outside Project, History, and IPC', () => {
    const shell = readSource('src/renderer/shell/EditorShell.tsx');
    const workbench = readSource('src/renderer/shell/EditorWorkbench.tsx');
    const preference = readSource('src/renderer/shell/editorWorkbenchLayout.ts');

    expect(workbench).toContain(
      'createPortal(panels[id], mounts.nodes[id], id)',
    );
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
    expect(styles).toContain('.editor-workspace-slot[hidden]');
    expect(styles).toContain('.editor-workspace-slot-canvas');
  });
});
