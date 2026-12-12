import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The actual narrow desktop uses Dockview; right-side activities own temporary
// focus while the Properties content remains resident.
function readSource(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('Dockview Properties and temporary activity contracts', () => {
  const inspector = readSource('src/renderer/shell/RightInspector.tsx');

  it('V-194-01: temporary Properties exposes one inline close entry', () => {
    expect(inspector).not.toContain('inspector-drawer-close');
    expect(inspector).toContain('data-testid="inspector-inline-close"');
    expect(inspector).toContain('onClick={onClose}');
    expect(inspector).toContain('aria-label="关闭属性"');
  });

  it('hands focus to the right activity and returns it to the trigger on close', () => {
    const workspace = readSource('src/renderer/shell/RightWorkspace.tsx');
    expect(workspace).toContain('tabIndex={-1}');
    expect(workspace).toContain('surfaceRef.current?.focus()');
    expect(workspace).toContain('triggerRefs.current[previousActivity]?.focus()');
    expect(workspace).toContain('<RightInspector onClose={closeSurface}');
  });
});
