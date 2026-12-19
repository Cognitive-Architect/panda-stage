import { expect, it } from 'vitest';
import { captureEnsembleExchange } from '../../../src/domain/actions/ensemble-exchange';
import { applyEnsembleRecipe } from '../../../src/domain/actions/ensemble-recipe';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../../src/domain/layer-parent-space';
import { ProjectSchema } from '../../../src/domain/models/project';
import { ShotService } from '../../../src/domain/services/ShotService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { ensembleExchangeFixture } from '../../helpers/ensembleExchangeFixture';

it('retargets an approved exchange to new actors and payroll paper, recalculates one impact and preserves the plate beat', () => {
  const f = ensembleExchangeFixture();
  const captured = captureEnsembleExchange(f.project, f.shotId, '争抢配方', f.capture);
  expect(captured.project.shots).toEqual(f.project.shots);
  expect(JSON.stringify(captured.ensemble)).not.toContain('鸡腿');
  const run = { shotId: f.targetId, recipeId: captured.recipeId, startMs: frameTimeMs(1), slotBindings: f.slotBindings,
    tempo: 1, strength: 1, spacing: 1 };
  const original = applyEnsembleRecipe(captured.project, { ...run, exchange: { ...f.config, delayFirstFrames: 0 } });
  const delayed = applyEnsembleRecipe(captured.project, { ...run, exchange: f.config });
  const base = original.exchangeReceipt, later = delayed.exchangeReceipt;
  if (base?.kind !== 'full' || later?.kind !== 'full') throw new Error('missing full receipt');
  expect(later.bodySteps).toBeGreaterThan(0);
  expect(later.firstReleaseFrame - base.firstReleaseFrame).toBe(5);
  expect(later.secondReleaseFrame).toBe(base.secondReleaseFrame);
  expect(later.releaseFrame).toBe(12);
  expect(later.landingFrame).toBe(f.capture.landingFrame);
  expect(later.contactFrame).not.toBe(base.contactFrame + 5);
  expect(later.contactFrame).toBeGreaterThan(later.releaseFrame);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(delayed.project)));
  const target = reopened.shots.find(row => row.id === f.targetId)!;
  expect(target.audioClips).toEqual([expect.objectContaining({ assetId: f.config.soundId, startMs: frameTimeMs(later.contactFrame) })]);
  expect(target.effectCues).toHaveLength(1);
  expect(target.timelineEvents.find(event => event.type === 'character-action')).toMatchObject({
    layerId: f.slotBindings.first, actionId: f.adaptedBodyId,
  });
  expect(target.timelineEvents.filter(event => event.type === 'visibility' && event.visible)).toHaveLength(1);
  const frame = evaluateShotAtTime(target, frameTimeMs(later.landingFrame), reopened);
  const position = (id: string) => evaluatedLayerWorldMatrix(frame.layers.find(row => row.id === id)!);
  expect(position(f.slotBindings.prop).tx).toBeCloseTo(position(f.config.plate.layerId).tx);
  expect(reopened.shots.find(row => row.id === f.shotId)).toEqual(JSON.parse(JSON.stringify(f.project.shots.find(row => row.id === f.shotId))));
  expect(() => applyEnsembleRecipe(captured.project, { ...run, exchange: { ...f.config, first: {
    ...f.config.first, markId: f.config.second.markId,
  } } })).toThrow('两个握点');
});

it('uses native spacer and independent cut when borrowing only timing, without importing performers, props or sound', () => {
  const f = ensembleExchangeFixture();
  const captured = captureEnsembleExchange(f.project, f.shotId, '节拍配方', f.capture);
  const withShot = new ShotService().create(captured.project, { name: '自己拍的下一段', durationMs: 4000 });
  const shot = withShot.shots.at(-1)!;
  const target = withShot.shots.find(row => row.id === f.targetId)!;
  const availableImage = target.layers.find(row => row.id === f.config.table.layerId)!;
  const own = { ...availableImage, id: crypto.randomUUID(), name: '原有窗帘', contactMarks: undefined };
  const event = { id: crypto.randomUUID(), type: 'opacity' as const, layerId: own.id,
    startMs: 1600, endMs: 1800, from: 0.5, to: 1, easing: 'linear' as const };
  const ready = ProjectSchema.parse({ ...withShot, shots: withShot.shots.map(row => row.id !== shot.id ? row : {
    ...row, layers: [...row.layers, own], timelineEvents: [event],
  }) });
  const { project, exchangeReceipt } = applyEnsembleRecipe(ready, { shotId: shot.id, recipeId: captured.recipeId, startMs: 0,
    slotBindings: {}, tempo: 1, strength: 1, spacing: 1, exchange: { kind: 'timing', pause: true, cut: true } });
  if (exchangeReceipt?.kind !== 'timing' || !exchangeReceipt.cutShotId) throw new Error('expected timing receipt');
  expect(exchangeReceipt.pauseFrames).toBe(2);
  const right = project.shots.find(row => row.id === exchangeReceipt.cutShotId)!;
  const left = project.shots.find(row => row.id === shot.id)!;
  expect(left.durationMs).toBe(frameTimeMs(22));
  const cutOnly = applyEnsembleRecipe(ready, { shotId: shot.id, recipeId: captured.recipeId, startMs: 0,
    slotBindings: {}, tempo: 1, strength: 1, spacing: 1, exchange: { kind: 'timing', pause: false, cut: true } });
  expect(cutOnly.project.shots.find(row => row.id === shot.id)?.durationMs).toBe(frameTimeMs(22));
  const pauseOffset = captured.ensemble.exchange!.pauseFrame;
  expect(right.timelineEvents[0]!.startMs + left.durationMs).toBe(
    event.startMs + frameTimeMs(pauseOffset + 2) - frameTimeMs(pauseOffset));
  expect(right.layers.filter(layer => layer.id !== right.backgroundLayerId).map(layer => layer.name)).toEqual(['原有窗帘']);
  expect(right.audioClips).toEqual([]);
  expect(project.shots.find(row => row.id === f.shotId)).toEqual(ready.shots.find(row => row.id === f.shotId));
});

it('does not claim an outgoing reversed shot or a synthetic gap as a sourced native cut', () => {
  const f = ensembleExchangeFixture();
  for (const kind of ['reverse', 'successor-reverse', 'outgoing-gap', 'incoming-gap'] as const) {
    const bad = ProjectSchema.parse({ ...f.project, editorialSequences: f.project.editorialSequences?.map(sequence => ({
      ...sequence, occurrences: sequence.occurrences.map((item, i) => kind === 'reverse' && i === 0 || kind === 'successor-reverse' && i === 1
        ? { ...item, reverse: true } : (kind === 'outgoing-gap' && i === 0 || kind === 'incoming-gap' && i === 1)
          ? { ...item, exchange: { gap: true } } : item),
    })) });
    expect(() => captureEnsembleExchange(bad, f.shotId, '错范围', f.capture)).toThrow('原速、正放');
  }
  expect(captureEnsembleExchange(f.project, f.shotId, '正向剪辑', f.capture).sourceCut)
    .toMatchObject({ outgoingOccurrenceId: f.project.editorialSequences![0]!.occurrences[0]!.id });
});

it('rejects a stale source lock that slips mid-grip even when the overlap and release endpoints still match', () => {
  const f = ensembleExchangeFixture();
  const dirty = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => shot.id !== f.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== f.capture.first.actorId ? layer : {
      ...layer, endEffectorLocks: layer.endEffectorLocks?.map(lock => ({ ...lock,
        targetSamples: lock.targetSamples?.map(sample => sample.timeMs === frameTimeMs(4)
          ? { ...sample, point: { ...sample.point, x: sample.point.x + 80 } } : sample),
      })),
    }),
  }) });
  expect(() => captureEnsembleExchange(dirty, f.shotId, '不能冒充已认可表演', f.capture)).toThrow('手部没有实际接触');
});
