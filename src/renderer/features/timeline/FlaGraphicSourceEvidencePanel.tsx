import type { FlaGraphicSourceLayerEvidence } from '../../../domain/models/flaGraphicSourceEvidence';

export function FlaGraphicSourceEvidencePanel({ evidence, currentSourceFrame, canJump, onJump }: {
  evidence: FlaGraphicSourceLayerEvidence;
  currentSourceFrame?: number;
  canJump(frame: number): boolean;
  onJump(frame: number): void;
}) {
  return <details className="graphic-source-evidence" aria-label="原件导入记录">
    <summary>原件导入记录 · {evidence.rows.length} 段</summary>
    <p>仅记录当时已核对的直接源层与采样范围，不代表当前编辑画面，也不判断其他缺失。首末帧定位和修法建议只针对已记录的原件范围，不自动更改工程。</p>
    <div className="graphic-source-evidence-rows">
      {evidence.rows.map((row, index) => <div key={index}>
        <button type="button" className="graphic-internal-btn" disabled={!canJump(row.startFrame)}
          aria-current={currentSourceFrame !== undefined && row.startFrame <= currentSourceFrame &&
            currentSourceFrame < row.endFrameExclusive ? 'true' : undefined}
          onClick={() => onJump(row.startFrame)}>
          源层 {row.layerIndex + 1} · {row.layerName} · 原件第 {row.startFrame + 1}–{row.endFrameExclusive} 帧
        </button>
        {row.endFrameExclusive > row.startFrame + 1 && <button type="button" className="graphic-internal-btn"
          disabled={!canJump(row.endFrameExclusive - 1)}
          onClick={() => onJump(row.endFrameExclusive - 1)}>跳至该段末帧 {row.endFrameExclusive}</button>}
        <small>{row.kind === 'authored-hidden' ?
          (row.reason === 'layer-flag' ? '作者隐藏此层' : '作者隐藏上级文件夹') + '；按原件可见性处理，不是导入丢失。无需自动补件。' :
          row.kind === 'shape-tween-held-start' ?
            '此层形状补间未能按原样求值，导入时局部保留第 ' + (row.fallbackFrame + 1) +
            ' 帧起始画稿；可在原件核对两端形状、或单独烘焙此层补间后在同一源帧重新核对。' :
          row.kind === 'mask-dependency-skipped' ?
            '该层因遮罩依赖未能求值而被跳过，不是作者主动隐藏。先核对原层遮罩及父级关系，可单独修复原件或导出获准的已遮罩局部后重新核对。未证明实际透明像素差异。' :
            '该层骨架姿势未能求值而被跳过，不是作者主动隐藏。先核对源骨架及关键帧，可单独烘焙获准的动作局部后重新核对。未证明实际姿势差异。'}</small>
      </div>)}
    </div>
    {evidence.omitted > 0 && <small>另有 {evidence.omitted} 条采样记录未列出。</small>}
  </details>;
}
