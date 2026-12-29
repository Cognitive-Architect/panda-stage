import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { planEventSound, type EventSound } from '../../domain/services/EventSoundService';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import type { GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { verifyCreativeIntentAudio } from '../features/timeline/verifyCreativeIntentAudio';
import { readRecording, searchRecordings } from '../features/assets/recordingSearch';

export async function stageEventSound(
  snapshot:EditorProjectSnapshot,shotId:string,input:EventSound, apply:boolean,
  preview:GenesisScriptActions['preview'], live:()=>boolean,
) {
  const instance=editorProjectStore.getProjectInstanceId();
  const current=()=>live() && editorProjectStore.getProjectInstanceId()===instance &&
    editorProjectStore.getSnapshot()===snapshot && shotStore.getCurrentShotId()===shotId;
  const stale=()=>Error('镜头、工程或授权已改变，请重新试音。');
  if (!current()) throw stale();
  const plan=planEventSound(snapshot.project,shotId,input);
  await verifyCreativeIntentAudio(snapshot,input.assetId);
  if (!current()) throw stale();
  if (apply) {
    editorProjectStore.editProject(()=>plan.project,{label:'采用事件音效',guard:{snapshot,projectInstanceId:instance,onStale:stale}});
  } else if (!preview(plan.project,shotId,'shot',{ width:plan.project.width,height:plan.project.height,fit:'contain',
    startTimeMs:plan.audition.window.startMs,readOnlySource:snapshot.project,soundAudition:plan.audition })) {
    throw Error('请先关闭原有试演。');
  }
  return { ...plan.receipt, window:plan.audition.window, applied:apply, revision:editorProjectStore.getSnapshot()?.revision };
}

type RecordingCommand=Extract<DesktopAutomationRendererRequest['command'],{name:'audio.search'|'audio.event.preview'|'audio.event.apply'}>;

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
    const result=await stageEventSound(snapshot,shotId,command.input,command.name==='audio.event.apply',preview,live);
    return {ok:true,data:result};
  } catch(error) {
    return {ok:false,code:'COMMAND_FAILED',message:error instanceof Error?error.message:'本次试音未完成。'};
  }
}
