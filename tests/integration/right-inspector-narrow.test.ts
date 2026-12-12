import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const inspector = readFileSync(
  'src/renderer/shell/RightInspector.tsx',
  'utf8',
);
const shell = readFileSync('src/renderer/shell/EditorShell.tsx', 'utf8');
describe('Dockview Properties ownership', () => {
  it('embeds the shared inspector in the formal Properties dock', () => {
    expect(inspector).toContain('<PortraitPropertiesSections');
    expect(inspector).toContain('data-testid="right-inspector"');
    expect(shell).toContain('<RightInspector layerListDocked');
    expect(shell).toContain('props: <div className="workbench-properties"');
    expect(shell).not.toContain('<AdaptiveWorkspaceSwitcher');
  });

  it('never marks the project dirty when the drawer opens or closes', () => {
    expect(inspector).toContain('editorProjectStore.getSnapshot');
    expect(inspector).not.toContain('editorProjectStore.update');
    expect(inspector).not.toContain('editorProjectStore.replace');
    expect(inspector).not.toContain('history');
  });

});
