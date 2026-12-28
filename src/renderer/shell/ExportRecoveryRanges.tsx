import type { EditorialSegmentConservativeReason, ExportSegmentEvidence, ExportCaptureWork, ExportDeliveryTiming, ExportFrameWork, RasterDecisions, SegmentRecoveryRange } from '../../shared/export-production-check';

export const segmentRedrawLabels: Record<string, string> = {
  'no-indexed-match': '没有匹配的留存片段', 'unverified-mixed-media': '混合媒体片段未证明可复用', 'unverified-editorial-transition': '转场片段未证明可复用', 'slot-budget': '缓存额度不足',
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

const segmentRetentionLabels: Record<string, string> = {
  'retained-read': '已读取留存', 'retained-written': '本次留存成功', 'same-job-only': '本次相同片段，不另占槽',
  'slot-budget': '没有持久槽', 'write-budget': '写入预算不足', 'size-limit': '片段超出字节上限',
  'cache-unavailable': '缓存目录不可用', 'write-failed': '留存写入失败', 'not-eligible': '未证明可留存',
};
const segmentDifferenceLabels: Record<string, string> = {
  'output-specification': '输出编码或画幅规格变化', 'camera-declaration': '运镜声明变化', 'output-cut-position': '输出或源剪辑时钟位置变化',
  'segment-boundary-clock': '片段边界时间槽变化', 'boundary-drawing': '边界画格求值依据变化',
  'previous-not-retained': '前次已知未留存', 'previous-retained-not-indexed': '前次已留存，本次未找到索引',
};
const editorialConservativeLabels: Record<EditorialSegmentConservativeReason, string> = {
  'sequence-captions': '作品字幕', presentation: '交付构图', 'unresolved-occurrence': '出场范围未核实',
  'unresolved-take': '演法未核实', dialogue: '对白', 'shared-scene': '共享场景', 'effect-cue': '接点绑定',
  'recurring-rule': '重复规则', 'retained-duration': '保留的镜头内容', camera: '运镜',
  'complex-timeline-event': '复杂动作', 'complex-layer': '复杂图层', 'audio-driven-particle': '音频驱动粒子',
  'visual-manifest-unavailable': '画面依赖未核实',
};
export function SegmentEvidenceList({ evidence }: { evidence: ExportSegmentEvidence }) {
  const conservative = evidence.segments.filter(row => row.editorial?.identityBasis === 'conservative-document');
  const exclusions = [...new Set(conservative.flatMap(row => row.editorial!.conservativeReasons))];
  const target = evidence.targetVideoBitrateKbps === undefined ? '自动质量' : evidence.targetVideoBitrateKbps + ' kbps';
  return <><p>编码目标：{target} · 成片探测视频流均值：{evidence.outputAverageVideoBitrateKbps?.toFixed(1) ?? '未知'} {evidence.outputAverageVideoBitrateKbps !== undefined && 'kbps'}</p>
    {conservative.length > 0 && <p>部分片段采用整份作品核对{exclusions.length > 0 &&
      '（' + exclusions.map(reason => editorialConservativeLabels[reason]).join('、') + '）'}，这不代表画面实际变化。</p>}
    <ul>{evidence.segments.map(row => <li key={row.fromFrame}>
      {row.shotName ?? '输出区间'} · {exportFrameRange(row.fromFrame, row.endFrameExclusive)} ·
      {' '}{row.estimated === 'retained' ? '预计复用留存' : row.estimated === 'same-job' ? '预计本次复用' : segmentRedrawLabels[row.estimated]} ·
      {' '}{row.outcome === 'encoded' ? '实编：' + segmentRedrawLabels[row.redrawReason ?? 'no-indexed-match'] : row.outcome === 'retained' ? '实际读取复用' : '实际本次复用'} ·
      {' '}{row.bytes?.toLocaleString() ?? '未知'} 字节 · 视频流均值 {row.averageVideoBitrateKbps?.toFixed(1) ?? '未知'} {row.averageVideoBitrateKbps !== undefined && 'kbps'} · {segmentRetentionLabels[row.retention]}
      {row.legacyMigration && ' · 旧键迁移：' + ({ written: '成功', 'write-budget': '写入预算不足', 'write-failed': '写入失败' }[row.legacyMigration])}
      {row.history && row.history.differences.length > 0 && <div>同范围前次实际回执：{row.history.differences.map(reason => segmentDifferenceLabels[reason]).join('、')}
        {row.history.previousTargetVideoBitrateKbps !== undefined && row.history.previousTargetVideoBitrateKbps !== evidence.targetVideoBitrateKbps &&
          '（前次目标 ' + row.history.previousTargetVideoBitrateKbps + ' kbps）'}</div>}
    </li>)}</ul>
    <p>前次已完成的同工程、同镜头起始源时刻回执才可提供已知变化，不把变化猜作唯一重算原因；未列出的历史原因仍未知。</p>
  </>;
}
export function ExportRecoveryRanges({ ranges, evidence }: { ranges: SegmentRecoveryRange[]; evidence?: ExportSegmentEvidence }) {
  const reused = ranges.reduce((count, range) => count + (range.outcome === 'reused' ? range.endFrameExclusive - range.fromFrame : 0), 0);
  const encoded = ranges.reduce((count, range) => count + (range.outcome === 'encoded' ? range.endFrameExclusive - range.fromFrame : 0), 0);
  return <details className="export-task-message">
    <summary>实际复用 {reused.toLocaleString()} 帧 · 补编码 {encoded.toLocaleString()} 帧</summary>
    {evidence ? <SegmentEvidenceList evidence={evidence} /> : <SegmentRecoveryRangeList ranges={ranges} />}
  </details>;
}

const rasterLabels: Record<string, string> = {
  'same-job-held': '同次相邻已核实画格', 'matching-raster': '匹配画格缓存', 'checkpoint-raster': '已核实检查点',
  'cache-miss': '无匹配画格（素材、构图、时刻、尺寸或精度签名可能不同）',
  'scope-unverified': '当前输出范围未证明可直接复用',
  'placeholder': '占位图只在本次输出内复用',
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

const captureStageLabels: Record<keyof ExportCaptureWork['stages'], string> = {
  evaluationMs: '正式姿态求值', primaryDrawMs: '主画面同步绘制', outgoingDrawMs: '过渡前镜同步绘制',
  stageCaptureMs: '舞台画面合成读取', outputCompositionMs: '输出画幅合成', pixelReadbackMs: '像素读回',
  rgbPackMs: 'RGB 打包', rgbReadbackAndPackMs: '原生 RGB 读回及打包（合计）',
  pngCaptureEncodeMs: 'PNG 取图及编码（合计）',
};
const intervalLabels: Record<string, string> = {
  prepareMs: '开始输出准备', mediaPreparationMs: '音视频素材准备', renderAndStreamMs: '绘制与流式送编',
  independentSegmentsMs: '独立片段处理', encoderTailMs: '编码收尾等待', encodeMs: '帧序列编码',
  mixSoundtrackMs: '独立混音', muxMs: '音画处理合计', composeSoundtrackMs: '独立声轨封装', audioCompositionMs: '混音和封装（未单独计时）', probeMs: '成片探测',
  cleanupAndPublishMs: '收尾与发布',
};
const durationLabel = (ms: number) => (ms / 1000).toFixed(2) + ' 秒';
export function ExportTimingDetails({ captureWork, deliveryTiming, frameWork, intervals }: {
  captureWork?: ExportCaptureWork; deliveryTiming?: ExportDeliveryTiming; frameWork?: ExportFrameWork;
  intervals?: Record<string, number>;
}) {
  if (!captureWork && !deliveryTiming && !frameWork && !Object.keys(intervals ?? {}).length) return null;
  return <div>
    {deliveryTiming?.preparation && <div>预检 {durationLabel(deliveryTiming.preparation.preflightMs)} · 冻结 {durationLabel(deliveryTiming.preparation.freezeMs)}</div>}
    {deliveryTiming && <p>提交到已探测并发布：{deliveryTiming.submittedToPublishedMs === undefined ? '未知' : durationLabel(deliveryTiming.submittedToPublishedMs)}
      {' · '}提交到完成：{deliveryTiming.submittedToCompletedMs === undefined ? '未知' : durationLabel(deliveryTiming.submittedToCompletedMs)}
      {' · '}实际播放器打开未验证</p>}
    {captureWork?.acceptedCaptures === 0 && <div>本次没有接受的新绘制帧；复用情况见画格与编码回执。</div>}
    {!!captureWork?.acceptedCaptures && <ul>{(Object.keys(captureStageLabels) as (keyof ExportCaptureWork['stages'])[]).map(key => {
      const row = captureWork.stages[key];
      return <li key={key}>{captureStageLabels[key]}：{row ? durationLabel(row.elapsedMs) + '（' + row.measured + '/' + captureWork.acceptedCaptures + ' 帧实测）' : '未单独测得'}</li>;
    })}</ul>}
    {frameWork && <div>帧往返 {durationLabel(frameWork.renderRoundTripMs)} · 写入等待 {durationLabel(frameWork.sinkBackpressureMs)}
      {' · '}帧流收尾 {durationLabel(frameWork.finalDrainMs)} · 渲染装载 {durationLabel(frameWork.loadMs)}
      {' · '}媒体供帧 {durationLabel(frameWork.mediaSupplyMs)}</div>}
    {intervals && <ul>{Object.entries(intervalLabels).filter(([key]) => intervals[key] !== undefined).map(([key, label]) =>
      <li key={key}>{label}：{durationLabel(intervals[key]!)}</li>)}</ul>}
    <p>阶段可能并行或嵌套，不能相加；帧往返包含多个阶段，不是单独传输时间。未单独测得的时间不算零。</p>
  </div>;
}
