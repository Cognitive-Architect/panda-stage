import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';
import { getNextRightActivity } from '../../src/renderer/shell/RightWorkspace';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

describe('Issue #426 unified Right Workspace R1', () => {
  it('keeps the docked resource tabs limited to the three resource activities', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');

    expect(dock).toContain("{ id: 'shots', label: '镜头' }");
    expect(dock).toContain("{ id: 'assets', label: '素材' }");
    expect(dock).toContain("{ id: 'characters', label: '角色' }");
    expect(dock).not.toContain('project-tools');
    expect(dock).not.toContain('项目工具');
  });

  it('defines one right rail with the accepted labels and icon silhouettes', () => {
    const workspace = source('src/renderer/shell/RightWorkspace.tsx');

    expect(workspace).toContain("{ id: 'subtitles', label: '对白', icon: MessageCircleMore }");
    expect(workspace).toContain("{ id: 'tools', label: '工具', icon: Wrench }");
    expect(workspace.match(/className="right-activity-rail"/gu)).toHaveLength(1);
    expect(workspace).toContain('<DialogueSheet');
    expect(workspace).toContain('presentation="right-workspace"');
    expect(workspace).not.toContain('subtitle-workspace-placeholder');
  });

  it('toggles the active surface and replaces it instead of stacking surfaces', () => {
    expect(getNextRightActivity(null, 'subtitles')).toBe('subtitles');
    expect(getNextRightActivity('subtitles', 'properties')).toBe('properties');
    expect(getNextRightActivity('properties', 'tools')).toBe('tools');
    expect(getNextRightActivity('tools', 'tools')).toBeNull();

    const workspace = source('src/renderer/shell/RightWorkspace.tsx');
    expect(workspace.match(/className="right-workspace-surface"/gu)).toHaveLength(1);
    expect(workspace).toContain("event.key === 'Escape' &&");
    expect(workspace).toContain('!event.defaultPrevented');
    expect(workspace).toContain('triggerRefs.current[previousActivity]?.focus()');
    expect(workspace).toContain('surfaceRef.current?.focus()');
  });

  it('keeps embedded Properties scrolling inside the docked surface', () => {
    const workspace = source('src/renderer/shell/RightWorkspace.tsx');
    const styles = source('src/renderer/styles/shell/layout/editor-workbench.css');

    expect(workspace).toContain("data-active-activity={activeActivity ?? 'none'}");
    expect(styles).toMatch(
      /\.workbench-properties \.right-workspace-surface\s*\{[^}]*overflow:\s*auto;/u,
    );
    expect(styles).toMatch(
      /\.workbench-properties :is\(\.right-inspector-embedded, \.right-inspector-drawer-embedded\)\s*\{[^}]*overflow:\s*auto;/u,
    );
  });

  it('reuses the existing Properties and Tools owners in content mode', () => {
    const workspace = source('src/renderer/shell/RightWorkspace.tsx');
    const inspector = source('src/renderer/shell/RightInspector.tsx');
    const tools = source('src/renderer/shell/ProjectToolsDrawer.tsx');

    expect(workspace.match(/<ProjectToolsDrawer/gu)).toHaveLength(1);
    expect(workspace).toContain('{children}');
    expect(inspector).not.toMatch(/new (?:EditorProjectStore|HistoryStore)\b/u);
    expect(tools).toContain('aria-label="创作工具"');
    expect(tools).toContain('data-testid="project-tools-drawer"');
    expect(tools).toContain('useActionWorkbench');
  });
});
