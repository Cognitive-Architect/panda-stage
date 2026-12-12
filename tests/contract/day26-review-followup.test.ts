import { describe, expect, it } from 'vitest';
import { bindTimelineRulerScroll } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../unit/domain/testProject';

describe('Timeline viewport on shot change (#195)', () => {
  it('moves the bound ruler to the new shot origin without changing the project or History', () => {
    const project = buildProject();
    const first = project.shots[0]!;
    const second = { ...first, id: '00000000-0000-4000-8000-000000000195', name: 'Second shot' };
    editorProjectStore.open('D:/timeline-shot-switch', { ...project, shots: [first, second] });
    shotStore.select(IDS.shot);
    timelineUiStore.setZoom(4);
    timelineUiStore.seek(1_000, first.durationMs);
    timelineUiStore.setScrollPx(240);
    const ruler = { scrollLeft: 0 };
    const unbind = bindTimelineRulerScroll(ruler);
    const beforeProject = editorProjectStore.getSnapshot();
    const beforeHistory = editorProjectStore.history.getSnapshot();
    try {
      expect(ruler.scrollLeft).toBe(240);
      shotStore.select(second.id);
      expect(shotStore.getCurrentShotId()).toBe(second.id);
      expect(timelineUiStore.getSnapshot()).toMatchObject({ currentTimeMs: 0, scrollPx: 0 });
      expect(ruler.scrollLeft).toBe(0);
      expect(editorProjectStore.getSnapshot()).toBe(beforeProject);
      expect(editorProjectStore.history.getSnapshot()).toBe(beforeHistory);
    } finally {
      unbind();
      editorProjectStore.clear();
      timelineUiStore.setZoom(1);
    }
  });
});
