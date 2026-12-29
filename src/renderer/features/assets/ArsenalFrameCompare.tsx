import { useState } from 'react';
import type { FlaLibraryCandidate } from '../../../shared/fla-library-api';
import { Button } from '../../ui';
import type { GuardedMotionItem, useArsenalMotion } from './useArsenalMotion';
import type { Invoke } from './FlaPictureGrid';
import { ArsenalAudition } from './ArsenalAudition';

type Pair = [GuardedMotionItem, GuardedMotionItem];
type Mode = 'relative' | 'time' | 'individual';
type Motion = ReturnType<typeof useArsenalMotion>;

// Native frame sampling uses the existing board, not a continuous player.
// The comparison only claims observations of the explicitly requested frames.
export function ArsenalFrameCompare({ pairs, motion, disabled, pauseGroundPicking, onLocate, invoke }: {
  pairs: Pair[]; motion: Motion; disabled: boolean; pauseGroundPicking(): void;
  invoke?: Invoke;
  onLocate?(candidate: FlaLibraryCandidate, frameIndex: number, digest: string): void;
}) {
  const [choice, setChoice] = useState(0);
  const [mode, setMode] = useState<Mode>('relative');
  const [relative, setRelative] = useState(0);
  const [timeMs, setTimeMs] = useState(0);
  const [individual, setIndividual] = useState<[number, number]>([0, 0]);
  const pair = pairs[choice];
  if (!pair) return null;
  const manual = motion.manual;
  const active = manual?.cards[0].id === pair[0].id && manual.cards[1].id === pair[1].id;
  const samples = [motion.samples?.get(pair[0].id), motion.samples?.get(pair[1].id)];
  const rates = samples.map(sample => sample?.fps);
  const timed = active && rates.every(rate => !!rate);
  const timeLimit = timed ? Math.floor(Math.min(...pair.map((card, i) => 1000 * (card.frameCount - 1) / rates[i]!))) : 0;
  const master = Math.max(pair[0].frameCount, pair[1].frameCount) - 1;
  const busy = disabled || !!manual?.pending;
  function reset() {
    motion.stop();
    setMode('relative'); setRelative(0); setTimeMs(0); setIndividual([0, 0]);
  }
  function run(requested: [number, number]) {
    pauseGroundPicking();
    void motion.compareFrames(pair!, requested);
  }
  function relativeAt(frame: number) {
    setRelative(frame);
    const ratio = Math.max(0, Math.min(1, frame / Math.max(1, master)));
    run([Math.round(ratio * (pair![0].frameCount - 1)), Math.round(ratio * (pair![1].frameCount - 1))]);
  }
  function timeAt(ms: number) {
    if (!timed || ms < 0 || ms > timeLimit) return;
    setTimeMs(ms);
    // Use each source's authored clock, only over their shared available span.
    run(pair!.map((card, index) => Math.min(card.frameCount - 1, Math.floor(ms * rates[index]! / 1000))) as [number, number]);
  }
  const name = (card: GuardedMotionItem) => card.candidate.relativePath + ' / ' + card.candidate.libraryItemName;
  return <section aria-label="精确双候选抽帧">
    <label>候选对<select aria-label="逐帧抽查候选对" value={choice} disabled={busy}
      onChange={event => { reset(); setChoice(Number(event.target.value)); }}>
      {pairs.map((rows, index) => <option key={rows.map(row => row.id).join(':')} value={index}>{rows.map(name).join(' ↔ ')}</option>)}
    </select></label>
    {invoke && <ArsenalAudition key={choice} cards={pair} invoke={invoke} disabled={busy}
      onStart={() => { reset(); pauseGroundPicking(); }}
      onLocate={onLocate && ((card, frame) => onLocate(card.candidate, frame, card.expectedDigest!))} />}
    {!active ? <Button disabled={busy} variant="secondary" onClick={() => { reset(); run([0, 0]); }}>开始精确逐帧抽查</Button> : <>
      <Button variant="secondary" onClick={reset}>结束逐帧抽查</Button>
      <label>对照方式<select aria-label="逐帧对照方式" value={mode} disabled={busy}
        onChange={event => setMode(event.target.value as Mode)}>
        <option value="relative">同步相对进度</option>
        <option value="time" disabled={!timed}>各自源帧率 · 同一时点抽查</option>
        <option value="individual">指定各自帧号</option>
      </select></label>
      {mode === 'relative' && <>
        <Button variant="secondary" disabled={busy || relative <= 0} onClick={() => relativeAt(relative - 1)}>上一同步帧</Button>
        <Button variant="secondary" disabled={busy || relative >= master} onClick={() => relativeAt(relative + 1)}>下一同步帧</Button>
        <input type="range" aria-label="同步抽帧进度" min={0} max={master} step={1} value={relative} disabled={busy}
          onChange={event => relativeAt(Number(event.target.value))} />
      </>}
      {mode === 'time' && <>
        <label>共同有效时点（毫秒）<input type="number" aria-label="共同有效时点" min={0} max={timeLimit}
          disabled={busy || !timed} value={timeMs} step={1} onChange={event => setTimeMs(Number(event.target.value))} /></label>
        <Button variant="secondary" disabled={busy || !timed || !Number.isSafeInteger(timeMs) || timeMs < 0 || timeMs > timeLimit}
          onClick={() => timeAt(timeMs)}>核对同一时点</Button>
      </>}
      {mode === 'individual' && <>
        {pair.map((card, index) => <label key={card.id}>候选{index + 1}帧号
          <input type="number" aria-label={'候选' + (index + 1) + '帧号'} value={individual[index]! + 1} min={1} max={card.frameCount}
            step={1} disabled={busy} onChange={event => {
              const value = Number(event.target.value) - 1;
              setIndividual(old => index === 0 ? [value, old[1]] : [old[0], value]);
            }} />
        </label>)}
        <Button variant="secondary" disabled={busy || individual.some((frame, index) =>
          !Number.isSafeInteger(frame) || frame < 0 || frame >= pair[index]!.frameCount)} onClick={() => run(individual)}>核对指定帧</Button>
      </>}
      {manual.pending ? <p role="status">原生采样核对中，暂不显示旧帧。</p> :
        pair.map((card, index) => <p key={card.id}>候选{index + 1}：第{manual.requested[index]! + 1}/{card.frameCount}帧 ·
          {samples[index] ? (rates[index] ? `源帧率 ${rates[index]} · ${(1000 * manual.requested[index]! / rates[index]!).toFixed(1)}ms` : '源帧率未知') : '该帧样本不可用；没有用封面冒充'}
          {onLocate && samples[index] && <Button variant="secondary" disabled={busy} onClick={() => {
            const frame = manual.requested[index]!;
            reset();
            onLocate(card.candidate, frame, card.expectedDigest);
          }}>精查候选{index + 1}此帧</Button>}
        </p>)}
      {!manual.pending && samples[0] && samples[1] && <p>{samples[0].pngBase64 === samples[1].pngBase64 ? '本次缩略 PNG 字节相同' : '本次缩略 PNG 字节不同'}；非像素完整、姿势或接触等价证明。</p>}
    </>}
  </section>;
}
