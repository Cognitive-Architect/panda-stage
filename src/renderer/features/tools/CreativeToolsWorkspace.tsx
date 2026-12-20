import { EffectCueControls } from './EffectCueControls';
import type { Layer, Project, Shot } from '../../../domain';
import type { DynamicToolGuide } from '../canvas/DynamicToolStageGuide';
import type { RequestStagePick } from '../actions/actionWorkbench';
import type { CurveMotionStageDraft } from '../canvas/CurveMotionStageOverlay';
import type { StaticArrayStageDraft } from '../canvas/StaticArrayStageOverlay';
import { AudioMotionControls } from '../actions/AudioMotionControls';
import { AfterimagePanel } from './AfterimagePanel';
import { BackgroundTilesPanel } from './BackgroundTilesPanel';
import { CurveMotionPanel } from './CurveMotionPanel';
import { GraphicBakePanel } from './GraphicBakePanel';
import { GridArrayPanel } from './GridArrayPanel';
import { RadialBurstPanel } from './RadialBurstPanel';
import { creativeToolLabel, type CreativeToolId } from './creativeToolCatalog';
import { Button } from '../../ui';

export interface CreativeToolSession {
  token: number;
  tool: CreativeToolId;
  shotId: string;
  instanceId: number;
  layerId: string;
  startMs: number;
}

export function CreativeToolsWorkspace({ session, shot, layer, suspended, onClose, onPreview,
  onCurveDraft, onArrayDraft, onApplied, onPickStage, onDynamicGuideChange }: {
  session: CreativeToolSession;
  shot: Shot;
  layer: Layer;
  suspended: boolean;
  onClose: () => void;
  onPreview: (project: Project, timeMs: number) => void;
  onCurveDraft: (draft: CurveMotionStageDraft | null) => void;
  onArrayDraft: (draft: StaticArrayStageDraft | null) => void;
  onApplied: (layers: readonly Layer[]) => void;
  onPickStage: RequestStagePick;
  onDynamicGuideChange: (guide: DynamicToolGuide | undefined) => void;
}) {
  const shared = { onCancel: onClose, suspended, targetLayerId: layer.id, initialTimeMs: session.startMs, onPreview, onApplied };
  const dynamic = { ...shared, onPickStage, onDynamicGuideChange };
  const tool = session.tool;
  return <section className="workbench-scroll creative-tools-workspace" data-testid="creative-tools-workspace"
    data-active-tool={tool} inert={suspended || undefined}>
    <header className="creative-tools-heading"><strong>{creativeToolLabel(tool)}</strong><span title={layer.name}>{layer.name}</span>
      <Button variant="secondary" onClick={onClose}>退出工具</Button></header>
    <EffectCueControls shot={shot} onPreview={onPreview} />
    {tool === 'grid-array' ? <GridArrayPanel {...shared} onStageDraft={onArrayDraft} />
      : tool === 'background-tiles' ? <BackgroundTilesPanel {...shared} />
      : tool === 'curve-motion' ? <CurveMotionPanel {...shared} onStageDraft={onCurveDraft} />
      : tool === 'audio-motion' ? <AudioMotionControls shot={shot} layer={layer} embedded suspended={suspended}
        onPreview={(project, startMs) => onPreview(project, startMs ?? session.startMs)} onApplied={onClose} />
      : tool === 'afterimage' ? <AfterimagePanel {...dynamic} />
      : tool === 'radial-burst' ? <RadialBurstPanel {...dynamic} />
      : <GraphicBakePanel mode={tool} {...dynamic} />}
  </section>;
}
