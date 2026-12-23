import type { SegmentRecoveryRange } from '../../shared/export-production-check';

export const segmentRedrawLabels: Record<string, string> = {
  'no-indexed-match': '没有匹配的留存片段', 'slot-budget': '缓存额度不足',
  'checkpoint-unavailable': '留存片段无法读取或已失效', 'checkpoint-verification': '留存片段未通过核对',
  'repeat-link-unavailable': '同版片段无法直接连接',
};

export function exportFrameRange(from: number, endExclusive: number): string {
  return 'F' + from + (endExclusive > from + 1 ? '–F' + (endExclusive - 1) : '');
}

export function SegmentRecoveryRangeList({ ranges }: { ranges: SegmentRecoveryRange[] }) {
  return <ul>{ranges.map(range => <li key={range.fromFrame}>
    {range.shotName ?? '输出区间'} · {exportFrameRange(range.fromFrame, range.endFrameExclusive)} · {
      range.outcome === 'reused' ? range.source === 'retained' ? '复用留存片段' : '复用本次相同片段'
        : '补编码：' + segmentRedrawLabels[range.reason]
    }
  </li>)}</ul>;
}

export function ExportRecoveryRanges({ ranges }: { ranges: SegmentRecoveryRange[] }) {
  const reused = ranges.reduce((count, range) => count + (range.outcome === 'reused' ? range.endFrameExclusive - range.fromFrame : 0), 0);
  const encoded = ranges.reduce((count, range) => count + (range.outcome === 'encoded' ? range.endFrameExclusive - range.fromFrame : 0), 0);
  return <details className="export-task-message">
    <summary>实际复用 {reused.toLocaleString()} 帧 · 补编码 {encoded.toLocaleString()} 帧</summary>
    <SegmentRecoveryRangeList ranges={ranges} />
  </details>;
}
