import type { FlaGraphicSourceLayerEvidence } from '../../../domain/models/flaGraphicSourceEvidence';

export function FlaGraphicSourceEvidencePanel({ evidence, currentSourceFrame, canJump, onJump }: {
  evidence: FlaGraphicSourceLayerEvidence;
  currentSourceFrame?: number;
  canJump(frame: number): boolean;
  onJump(frame: number): void;
}) {
  return <details className="graphic-source-evidence" aria-label="原件导入记录">
    <summary>原件导入记录 · {evidence.rows.length} 段</summary>
    <p>仅记录当时已核对的直接源层与采样范围，不代表当前编辑画面，也不判断其他缺失。</p>
    <div className="graphic-source-evidence-rows">
      {evidence.rows.map((row, index) => <div key={index}>
        <button type="button" className="graphic-internal-btn" disabled={!canJump(row.startFrame)}
          aria-current={currentSourceFrame !== undefined && row.startFrame <= currentSourceFrame &&
            currentSourceFrame < row.endFrameExclusive ? 'true' : undefined}
          onClick={() => onJump(row.startFrame)}>
          源层 {row.layerIndex + 1} · {row.layerName} · 原件第 {row.startFrame + 1}–{row.endFrameExclusive} 帧
        </button>
        <small>{row.kind === 'authored-hidden' ?
          (row.reason === 'layer-flag' ? '作者隐藏此层' : '作者隐藏上级文件夹') + '；按原件可见性处理，不是导入丢失。' :
          '此层形状补间未能按原样求值，导入时局部保留第 ' + (row.fallbackFrame + 1) + ' 帧起始画稿；需核对原补间，未推断其他层损失。'}</small>
      </div>)}
    </div>
    {evidence.omitted > 0 && <small>另有 {evidence.omitted} 条采样记录未列出。</small>}
  </details>;
}
