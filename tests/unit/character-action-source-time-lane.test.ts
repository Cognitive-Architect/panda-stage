// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  duplicateCharacterActionForInstance,
  upsertCharacterActionEvent,
  type Project,
} from '../../src/domain';
import { CharacterMotionLane } from '../../src/renderer/features/timeline/CharacterMotionLane';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000220';
const COPY_ID = '71000000-0000-4000-8000-000000000221';
const EVENT_ID = '71000000-0000-4000-8000-000000000222';

function laneRig(): { project: Project; layerId: string; partId: string } {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const partId = parts[0]!.partId;
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Lane source rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const layer = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, { x: 650, y: 450 });
  const project = ProjectSchema.parse({
    ...layer.project,
    characters: layer.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_ID,
        name: '招手',
        kind: 'layered' as const,
        tracks: [{
          partId,
          property: 'transform.rotationDeg' as const,
          keys: [0, 250, 500, 1000].map((timeMs) => ({
            timeMs, value: timeMs / 50, interpolationToNext: 'linear' as const,
          })),
        }],
      }],
    }),
  });
  const withEvent = upsertCharacterActionEvent(project, IDS.shot, layer.layer.id, {
    actionId: ACTION_ID, startMs: 2000, endMs: 3000,
  }, () => EVENT_ID);
  const copied = duplicateCharacterActionForInstance(withEvent, {
    shotId: IDS.shot, layerId: layer.layer.id, eventId: EVENT_ID,
  }, () => COPY_ID).project;
  const mapped = applyCharacterActionEventSourceMapping(copied, {
    shotId: IDS.shot, layerId: layer.layer.id, eventId: EVENT_ID,
  }, { sourceStartMs: 250, sourceEndMs: 1000, playbackRate: 2 });
  return { project: mapped, layerId: layer.layer.id, partId };
}

it('shows instance-copy source keys on the lane mapped through trim and 2x rate', async () => {
  const { project, layerId, partId } = laneRig();
  editorProjectStore.open('D:/source-mapping-lane-test', project);
  shotStore.select(IDS.shot);
  selectionStore.select(layerId);
  selectionStore.selectCharacterPart(partId);
  timelineUiStore.seek(2100, 3000);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const render = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    root.render(createElement(CharacterMotionLane, {
      project: snapshot.project,
      shot: snapshot.project.shots[0]!,
      layerId,
      currentTimeMs: timelineUiStore.getSnapshot().currentTimeMs,
      pixelsPerMs: 0.2,
    }));
  };
  try {
    await act(async () => render());
    const markerTimes = [...element.querySelectorAll<HTMLButtonElement>('.character-motion-keys button[data-time-ms]')]
      .map((marker) => Number(marker.dataset.timeMs));
    // Source keys 250/500 inside the window map to Shot 2000/2125 at 2x. The
    // non-loop terminal frame 1000ms is the reachable hold (Shot 2375) and, per
    // #1506 F8, stays editable instead of being dropped by a theoretical floor.
    expect(markerTimes).toEqual([2000, 2125, 2375]);
    // Moving the playhead out of the segment falls back to the untouched Layer
    // clip, which has no authored keys for this Part.
    await act(async () => timelineUiStore.seek(1500, 3000));
    await act(async () => render());
    expect(element.querySelectorAll('.character-motion-keys button[data-time-ms]')).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    selectionStore.clear();
    editorProjectStore.clear();
  }
});
