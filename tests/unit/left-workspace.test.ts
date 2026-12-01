import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function readSource(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8');
}

describe('Stage 2-B left workspace composition contract', () => {
  it('keeps one resource activity owner and recovery on the Project Center surface', () => {
    const left = readSource('src/renderer/shell/LeftWorkspace.tsx');
    const dock = readSource('src/renderer/shell/ResourceActivityDock.tsx');
    const start = readSource('src/renderer/shell/StartScreen.tsx');

    expect(left).toContain('className="left-workspace"');
    expect(left).toContain('data-testid="left-workspace-scroll"');
    expect(left).not.toContain('<ProjectRecoveryPanel');
    expect(left).not.toContain('auxiliaryContent');
    expect(left).toContain('<ResourceActivityDock');
    expect(dock).toContain("useState<ResourceActivity>(docked ? 'assets' : 'shots')");
    expect(dock).toContain('data-testid="resource-activity-tabs"');
    expect(dock).toContain(
      "{ id: 'shots', label: '镜头', icon: Clapperboard }",
    );
    expect(dock).toContain(
      "{ id: 'assets', label: '素材', icon: Images }",
    );
    expect(dock).toContain(
      "{ id: 'characters', label: '角色', icon: Smile }",
    );
    expect(dock).toContain('<ShotManager');
    expect(dock).toContain('<AssetLibrary');
    expect(dock).toContain('<CharacterManager');
    expect(dock).not.toContain('editorProjectStore');
    expect(start).toContain('<RecentProjectsPanel');
    expect(start).toContain('{recoveryBanner}');
    expect(start).not.toContain('<ShotManager');
    expect(start).not.toContain('<AssetLibrary');
    expect(start).not.toContain('<CharacterManager');
    expect(start).not.toContain('<CanvasStage');
  });

  it('keeps the central canvas separate and hosts action presets directly in Project Tools', () => {
    const left = readSource('src/renderer/shell/LeftWorkspace.tsx');
    const shell = readSource('src/renderer/shell/EditorShell.tsx');
    const tools = readSource('src/renderer/shell/ProjectToolsDrawer.tsx');
    const canvas = readSource('src/renderer/shell/CanvasWorkspace.tsx');
    const styles = readSource('src/renderer/styles.css');

    expect(shell).toContain('<LeftWorkspace');
    expect(shell).not.toContain('left-workspace-placeholder');
    expect(shell).toContain('<CanvasWorkspace');
    expect(left).toContain('key={`resource:${projectSnapshot.projectRoot}`}');
    expect(left).not.toContain('<LegacyCompatibilityActivity');
    expect(left).not.toContain('<ProjectRecoveryPanel');
    expect(tools.match(/<CanvasStage/gu) ?? []).toHaveLength(0);
    expect(tools.match(/<ActionPresetPanel/gu)).toHaveLength(1);
    expect(tools).not.toContain('<LegacyWorkspace');
    expect(tools).not.toContain('<ProjectRecoveryPanel');
    expect(canvas.match(/<CanvasStage/gu)).toHaveLength(1);
    expect(styles).toMatch(
      /\.left-workspace\s*\{[\s\S]*?overflow-y:\s*auto;/u,
    );
    expect(styles).toMatch(
      /\.left-workspace\s*\{[\s\S]*?overflow-x:\s*hidden;/u,
    );
    expect(styles).toMatch(
      /\.canvas-workspace\s*\{[\s\S]*?overflow-y:\s*auto;/u,
    );
  });
});
