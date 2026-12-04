// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.restoreAllMocks();
});

describe('issue #1590 docked character, part, bone, and background context isolation', () => {
  it('isolates docked character part and bone contexts, suspends edits during playback, and returns cleanly to character root', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const fixture = buildLegPairFixture();
    editorProjectStore.open('D:/issue1590-part-bone', fixture.project);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, fixture.project.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (editingSuspended = false) =>
      root.render(
        createElement<RightInspectorProps>(RightInspector, {
          embedded: true,
          shellMode: 'landscape',
          layerListDocked: true,
          editingSuspended,
        }),
      );

    try {
      await act(async () => render(false));
      // Character root context shows root transform and professional tools
      expect(host.querySelector('[data-testid="right-inspector-drawer"]')?.getAttribute('data-compact-inspector')).toBe('character');
      expect(host.querySelector('[data-testid="layer-transform-panel"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-professional-tools"]')).not.toBeNull();

      // Selecting a Part isolates part identity + part transform and hides unrelated full-character tools
      await act(async () => selectionStore.selectCharacterPart(fixture.partIds[2]!));
      expect(host.querySelector('[data-testid="right-inspector-part-context"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-part-transform-panel"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-professional-tools"]')).toBeNull();
      expect(host.querySelector('[data-testid="layer-transform-panel"]')).toBeNull();

      // Suspended playback disables part transform inputs cleanly
      await act(async () => render(true));
      const partInputs = [...host.querySelectorAll<HTMLInputElement>('[data-testid="character-part-transform-panel"] input')];
      expect(partInputs.length).toBeGreaterThan(0);
      expect(partInputs.every((input) => input.disabled)).toBe(true);
      await act(async () => render(false));

      // Selecting a Bone shows bone identity + bone controls, and suspended disables bone controls
      await act(async () => selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot));
      expect(host.querySelector('[data-testid="right-inspector-bone-context"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-bone"]')).not.toBeNull();
      await act(async () => render(true));
      expect(host.querySelector<HTMLSelectElement>('[data-testid="character-bone"] select')!.disabled).toBe(true);
      await act(async () => render(false));

      // Back button returns cleanly to character root with full character tools restored
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="right-inspector-bone-context"] button')!.click());
      expect(selectionStore.getSelectedBoneId()).toBeNull();
      expect(host.querySelector('[data-testid="character-professional-tools"]')).not.toBeNull();
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('remembers per-context group expansion and scroll position for character, background, and ordinary image without writing Project', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const project = buildProject();
    editorProjectStore.open('D:/issue1590-memory', project);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(0, 3000);
    selectionStore.selectBackground();

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {
            embedded: true,
            shellMode: 'landscape',
            layerListDocked: true,
          }),
        ),
      );
      const drawer = () => host.querySelector<HTMLDivElement>('[data-testid="right-inspector-drawer"]')!;
      // Background defaults: appearance open, transform closed
      expect(drawer().getAttribute('data-compact-inspector')).toBe('background');
      const bgTransform = host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-transform-section"]')!;
      const bgAppearance = host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-appearance-section"]')!;
      expect(bgAppearance.open).toBe(true);
      expect(bgTransform.open).toBe(false);

      // Expand background transform and scroll to 42
      await act(async () => {
        bgTransform.open = true;
        bgTransform.dispatchEvent(new Event('toggle'));
        drawer().scrollTop = 42;
        drawer().dispatchEvent(new Event('scroll'));
      });

      // Switch to ordinary image: image has its own independent defaults (transform open, scroll 0)
      await act(async () => selectionStore.select(IDS.layerAsset));
      expect(drawer().getAttribute('data-compact-inspector')).toBe('image');
      expect(drawer().scrollTop).toBe(0);
      await act(async () => {
        drawer().scrollTop = 18;
        drawer().dispatchEvent(new Event('scroll'));
      });

      // Switch back to background: background remembers its expanded transform group and scrollTop=42!
      await act(async () => selectionStore.selectBackground());
      expect(host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-transform-section"]')!.open).toBe(true);
      expect(drawer().scrollTop).toBe(42);
      // Zero Project mutations
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
