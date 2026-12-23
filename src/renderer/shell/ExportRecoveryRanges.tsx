import type { RasterDecisions, SegmentRecoveryRange } from '../../shared/export-production-check';

export const segmentRedrawLabels: Record<string, string> = {
  'no-indexed-match': '没有匹配的留存片段', 'unverified-mixed-media': '混合媒体片段未证明可复用', 'slot-budget': '缓存额度不足',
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

const rasterLabels: Record<string, string> = {
  'same-job-held': '同次相邻已核实画格', 'matching-raster': '匹配画格缓存', 'checkpoint-raster': '已核实检查点',
  'cache-miss': '无匹配画格（素材、构图、时刻、尺寸或精度签名可能不同）',
  'scope-unverified': '当前输出范围未证明可直接复用',
  dimensions: '输出尺寸不一致', precision: '画格精度或数据表示不同', source: '素材来源签名改变',
  framing: '构图或图层签名改变', 'clock-pose': '时刻姿态不同', 'color-or-alpha': '底色或透明条件改变',
  camera: '运镜条件不能证明等价', 'subtitles-or-motion': '字幕或表演条件不能证明等价',
  'effects-or-composition': '效果或合成不能证明等价', 'media-unverified': '素材或占位未证明等价',
  'pose-unverified': '缺少姿态等价证据', 'renderer-changed': '渲染环境已改变',
};

export function RasterDecisionList({ decisions }: { decisions: RasterDecisions }) {
  return <ul>{Object.entries(decisions).map(([reason, frames]) =>
    <li key={reason}>{rasterLabels[reason]} · {frames} 帧</li>)}</ul>;
}
