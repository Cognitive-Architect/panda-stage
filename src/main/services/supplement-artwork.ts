import { createHash, randomUUID } from 'node:crypto';
import type { ImageAsset } from '../../domain/models/asset';
import { ProjectSchema } from '../../domain/models/project';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { frameTimeMs } from '../../domain/timeline/frame-grid';
import { LayerService } from '../../domain/services/LayerService';
import { gapPatchDerivedSource, inspectGapTarget, stageGapPatch, type SupplementGapPatch } from '../../domain/services/LocalGapPatchService';
import { recordPartSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import type { GenesisVisualPlanRequest } from '../../shared/genesis-visual-api';
import type { SupplementCandidate, SupplementPiece } from '../../shared/part-supplement-api';
import type { RgbaImageData } from './autorig/RgbaImageCodec';
import { cropLocalPropPng, readLocalPropPng, type LocalPropPngPin } from './local-prop-raster';
import { pasteSupplement } from './supplement-candidates';

type Input = { piece:SupplementPiece; candidate:SupplementCandidate; source?:RgbaImageData;
  patch:RgbaImageData; pins:LocalPropPngPin[]; check():void };

// Use the same alpha bounds as native FLA parts so transparent margins don't
// move the point of contact or count towards the director's requested width.
function artworkBounds({width,height,data}:RgbaImageData) {
  let x=width, y=height, right=-1, bottom=-1;
  for (let i=3; i<data.length; i+=4) if (data[i]) {
    const index=(i-3)/4, px=index%width, py=Math.floor(index/width);
    x=Math.min(x,px); y=Math.min(y,py); right=Math.max(right,px); bottom=Math.max(bottom,py);
  }
  return {x,y,width:right-x+1,height:bottom-y+1};
}

export async function prepareSupplementArtwork(request: GenesisVisualPlanRequest, token: string, input: Input) {
  const { candidate, piece, patch, pins, source } = input;
  const { brief, pose, dx, dy, feather } = piece;
  const { shotId, target } = brief;
  const service = new LayerService(), id = randomUUID();
  assertShotEditable(request.project,shotId);
  const shot = request.project.shots.find(row=>row.id===shotId)!;
  let gap: SupplementGapPatch | undefined;
  let pixels=patch, crop=artworkBounds(patch);
  if (target.kind === 'backdrop' && source) {
    const scope=inspectGapTarget(request.project,shotId,target.layerId,true);
    if (!scope || scope.original.width!==source.width || scope.original.height!==source.height)
      throw new Error('请核对地面缺口与当前背景的原图登记。');
    // A previously extracted table may have moved. Keep the *current* clean
    // plate in protected areas instead of copying the table back there.
    const current=scope.original.id===target.assetId ? source :
      await readLocalPropPng(request.projectRoot,scope.original,pin=>pins.push(pin));
    crop=target.crop;
    pixels=pasteSupplement(current,patch,candidate.layout,crop,brief.protect,piece);
    gap={ kind:'gap-patch',shotId,layerId:target.layerId,sourceSha256:scope.original.sha256!,crop,
      fill:{kind:'supplement',candidateId:candidate.id,candidateSha256:candidate.sha256} };
  } else if (target.kind!=='new' || !pose) throw new Error('请指定道具的尺寸和接触位置。');
  const bytes=cropLocalPropPng(pixels,crop);
  const image:ImageAsset={kind:'image',id,name:gap?'地面补件':'新道具',relativePath:'assets/supplement-'+id+'.png',
    mimeType:'image/png',width:crop.width,height:crop.height,sha256:createHash('sha256').update(bytes).digest('hex'),
    usage:gap?'background':'prop',keywords:[],...(gap ? {derivedSource:gapPatchDerivedSource(request.project,gap)} : {})};
  let project={...request.project,assets:[...request.project.assets,image]};
  if (gap) {
    project=stageGapPatch(project,gap,image,token).project;
  } else if (pose) {
    const scale=pose.width/crop.width;
    const position={x:pose.x,y:pose.y-(pose.anchor==='bottom' ? crop.height*scale/2 : 0)};
    const created=service.createFromAsset(project,shotId,{type:'asset-image',version:2,assetId:id,position},token);
    project=service.updateTransform(created.project,shotId,token,{...position,scale,rotationDeg:0,opacity:1,flipX:false});
  }
  const start=frameTimeMs(brief.first,project.fps), end=frameTimeMs(brief.last+1,project.fps);
  if (start>0) {
    project=service.setVisibilityAtTime(project,shotId,token,0,false);
    project=service.setVisibilityAtTime(project,shotId,token,start,true);
  }
  if (end<shot.durationMs) project=service.setVisibilityAtTime(project,shotId,token,end,false);
  const visibilityEvents=project.shots.find(row=>row.id===shotId)!.timelineEvents.filter(event=>event.layerId===token).map(event=>event.id);
  project=recordPartSourceEvidence(project,id,image.sha256!,{use:'project-use',decision:'allowed',basis:'已核对本镜补件的工程使用许可'});
  input.check();
  project=ProjectSchema.parse({...project,supplementArtwork:[...project.supplementArtwork ?? [],{
    id:token,shotId,layerId:token,assetId:id,sha256:image.sha256,candidate,applied:brief,pose,dx,dy,feather,visibilityEvents,
  }]});
  return {project,layerId:token,candidates:[candidate],staged:[{image,bytes}],pins};
}
