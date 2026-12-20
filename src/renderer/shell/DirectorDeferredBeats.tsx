import { useEffect, useState } from 'react';
import { z } from 'zod';
import type { DesktopDirectorCommandSchema } from '../../shared/desktop-automation-director-api';
import { RehearsalDeferredBeatsSchema, type RehearsalDeferredBeat } from '../../shared/desktop-automation-rehearsal-api';
import { Button } from '../ui';

type Session = z.infer<typeof DesktopDirectorCommandSchema>['session'];
const Summary = z.object({
  reviewId: z.uuid(), shotIds: z.array(z.uuid()),
  deferredRehearsalBeats: RehearsalDeferredBeatsSchema,
});

export function DirectorDeferredBeats({ session, shotId, reviewId, revision, blocked, locate }: {
  session: Session; shotId: string; reviewId: string; revision: number; blocked: boolean;
  locate?: (beat: RehearsalDeferredBeat, revision: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<RehearsalDeferredBeat[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let current = true;
    void window.pandaStage.desktopAutomation.rehearsal({
      name: 'director.review', session, expectedRevision: revision,
      action: { kind: 'detail', reviewId, receiptMode: 'brief' },
    }).then(result => {
      if (!current) return;
      const summary = result.ok && result.data.receiptMode === 'brief' && Summary.safeParse(result.data.summary).data;
      if (!summary || summary.reviewId !== reviewId || !summary.shotIds.includes(shotId) ||
          summary.deferredRehearsalBeats.some(beat => !summary.shotIds.includes(beat.shotId))) {
        setError('未能核对这条采纳记录的待补项。'); return;
      }
      setNotes(summary.deferredRehearsalBeats.filter(beat => beat.shotId === shotId));
    }, () => { if (current) setError('暂时读不到这条采纳记录。'); });
    return () => { current = false; };
  }, [open, session, shotId, reviewId, revision]);

  return <section>
    <Button variant="secondary" disabled={blocked} aria-expanded={open} onClick={() => {
      setOpen(!open); setNotes(undefined); setError('');
    }}>查看当时待补项</Button>
    {open && <>
      <p>这是当时明确留下的说明，不表示现在仍缺，也不替代必要对白或音效核验。</p>
      {error ? <p role="alert">{error}</p> : !notes ? <p role="status">正在核对原采纳记录。</p>
        : notes.length === 0 ? <p>这份记录没有本镜头的待补项。</p>
        : <ul>{notes.map((beat, index) => <li key={index}>
          {beat.kind === 'decoration' ? '装饰' : '次要音效'} · {beat.label} · 源镜 {beat.startMs}–{beat.endMs} ms
          <p>当时留下的理由：{beat.reason}</p>
          {locate && <Button variant="secondary" disabled={blocked} onClick={() => locate(beat, revision)}>
            {beat.location ? '定位当前剪法的这次出镜' : '定位当前源镜时段'}
          </Button>}
        </li>)}</ul>}
    </>}
  </section>;
}
