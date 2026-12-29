import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { planSoundMix, removeSoundMarker } from '../../domain/services/ShotSoundMixService';
import type { ShotSoundMix } from '../../domain/models/shotSoundMix';
import { planEventSound, type EventSound } from '../../domain/services/EventSoundService';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import type { GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { verifyCreativeIntentAudio } from '../features/timeline/verifyCreativeIntentAudio';
import { readRecording, searchRecordings } from '../features/assets/recordingSearch';

export async function stageEventSound(
  snapshot:EditorProjectSnapshot,shotId:string,input:EventSound|ShotSoundMix, apply:boolean,
  preview:GenesisScriptActions['preview'], live:()=>boolean,
) {
  const instance=editorProjectStore.getProjectInstanceId();
  const current=()=>live() && editorProjectStore.getProjectInstanceId()===instance &&
    editorProjectStore.getSnapshot()===snapshot && shotStore.getCurrentShotId()===shotId;
  const stale=()=>Error('镜头、工程或授权已改变，请重新试音。');
  if (!current()) throw stale();
  const plan='assetId' in input ? planEventSound(snapshot.project,shotId,input) : planSoundMix(snapshot.project,shotId,input,!apply);
  if (apply && 'receipts' in plan && !plan.receipts.length) throw Error('请先指定要采用的声案片段。');
  const verify='receipt' in plan?[plan.receipt.assetId]:plan.verify;
  for(const id of verify) {
    if(!current()) throw stale();
    await verifyCreativeIntentAudio(snapshot,id);
  }
  if (!current()) throw stale();
  if (apply) {
    editorProjectStore.editProject(()=>plan.project,{label:'receipt' in plan?'采用事件音效':'整组采用声案',guard:{snapshot,projectInstanceId:instance,onStale:stale}});
  } else if (!preview(plan.project,shotId,'shot',{ width:plan.project.width,height:plan.project.height,fit:'contain',
    startTimeMs:plan.audition.window.startMs,readOnlySource:snapshot.project,soundAudition:plan.audition })) {
    throw Error('请先关闭原有试演。');
  }
  return { ...('receipt' in plan?plan.receipt:{shotId,clips:plan.receipts}), window:plan.audition.window, applied:apply, revision:editorProjectStore.getSnapshot()?.revision };
}

export function removeEventMarker(snapshot:EditorProjectSnapshot,shotId:string,markerId:string) {
  const instance=editorProjectStore.getProjectInstanceId();
  if (shotStore.getCurrentShotId()!==shotId) throw Error('镜头已变化。');
  editorProjectStore.editProject(project=>removeSoundMarker(project,shotId,markerId),
    {label:'移除时间标记，保留声音',guard:{snapshot,projectInstanceId:instance,onStale:()=>Error('工程已变化。')}});
}

type RecordingCommand=Extract<DesktopAutomationRendererRequest['command'],{name:'audio.mix.preview'|'audio.mix.apply'|'audio.marker.remove'|'audio.search'|'audio.event.preview'|'audio.event.apply'}>;

export async function executeRecordingCommand(
  request:DesktopAutomationRendererRequest,command:RecordingCommand,preview:GenesisScriptActions['preview'],allowed:()=>boolean,
):Promise<DesktopAutomationResult> {
  const snapshot=editorProjectStore.getSnapshot();
  const {session,shotId}=command;
  if (!snapshot || request.sessionId!==session.sessionId || session.instanceId!==editorProjectStore.getProjectInstanceId() ||
      session.projectId!==snapshot.project.id) return {ok:false,code:'STALE_SESSION',message:'请重新打开当前工程。'};
  const live=()=>allowed() && Date.now()<request.deadlineMs && editorProjectStore.getSnapshot()===snapshot &&
    shotStore.getCurrentShotId()===shotId;
  if (command.expectedRevision!==snapshot.revision || !live())
    return {ok:false,code:'REVISION_CONFLICT',message:'工程或镜头已变化。'};
  try {
    if (command.name==='audio.search') {
      const report=await searchRecordings(snapshot,command,{live,read:asset=>readRecording(snapshot,asset)});
      return {ok:true,data:{...report,shotId,revision:snapshot.revision}};
    }
    if (command.name==='audio.marker.remove') {
      removeEventMarker(snapshot,shotId,command.markerId);
      return {ok:true,data:{shotId,removed:command.markerId,revision:editorProjectStore.getSnapshot()?.revision}};
    }
    const apply=command.name==='audio.event.apply'||command.name==='audio.mix.apply';
    const result=await stageEventSound(snapshot,shotId,command.input,apply,preview,live);
    return {ok:true,data:result};
  } catch(error) {
    return {ok:false,code:'COMMAND_FAILED',message:error instanceof Error?error.message:'本次试音未完成。'};
  }
}
