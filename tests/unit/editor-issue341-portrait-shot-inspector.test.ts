import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps formal Shot mutations on the shared, explicit-target Shot store', () => {
  const source = readFileSync('src/renderer/features/shots/ShotManager.tsx', 'utf8');
  for (const command of [
    'shotStore.create(', 'shotStore.select(', 'shotStore.move',
    'shotStore.rename(shotId, name)', 'shotStore.setDuration(shotId, durationMs, { nonDestructive: true })',
    'shotStore.duplicate(shotId, options, selection)', 'shotStore.remove(shotId)',
  ]) {
    expect(source).toContain(command);
  }
});
