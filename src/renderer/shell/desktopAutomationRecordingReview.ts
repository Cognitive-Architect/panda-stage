import { DIALOGUE_SPEAKER_NARRATOR, type Project } from '../../domain';
import { effectiveMuseAdaptationMode } from '../../domain/scene/museAdaptation';
import { matchesGenesisDialogueBaseline } from '../../domain/scene/genesisScriptUpdate';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { locateDialogueRecording } from './desktopAutomationDialogueAlignment';

type Review = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.recording-review' }>;

export function reviewDialogueRecording(project: Project, command: Review) {
  const { rows, recordingEpisodeStartMs, scriptSourceId } = command;
  const { asset, span, startMs, endMs } = locateDialogueRecording(project, command);
  const source = project.genesisScriptSources?.find(item => item.id === scriptSourceId);
  const origin = source?.shots.find(item => item.shotId === span.shot.id);
  if (!source || !origin) throw new Error('已保存的剧本来源不归属该镜头。');
  if (new Set(rows.map(item => item.rowId)).size !== rows.length ||
      new Set(rows.flatMap(item => item.dialogueId ? [item.dialogueId] : [])).size !== rows.filter(item => item.dialogueId).length)
    throw new Error('复核条目或剧本对白身份重复。');

  const adaptationMode = effectiveMuseAdaptationMode(source, span.shot.id) ?? 'unknown';
  return { scriptSourceId, shotId: span.shot.id, recordingAssetId: asset.id, shotStartMs: span.startMs, adaptationMode,
    evidence: 'human-supplied-transcript', scriptBasis: 'saved-authored-baseline', recognized: false, changesProject: false,
    rows: rows.map(({ rowId, dialogueId, heard }) => {
      const script = origin.dialogues.find(item => item.dialogueId === dialogueId);
      const live = span.shot.dialogues.find(item => item.id === dialogueId);
      const authoredLinks = source.adaptationBindings?.filter(item => item.shotId === span.shot.id && item.dialogueId === dialogueId)
        .flatMap(item => source.adaptation?.links[item.index] ?? []) ?? [];
      const range = heard && heard.sourceStartMs >= startMs && heard.sourceEndMs <= endMs && heard.sourceEndMs > heard.sourceStartMs
        ? { startMs: recordingEpisodeStartMs + heard.sourceStartMs, endMs: recordingEpisodeStartMs + heard.sourceEndMs } : undefined;
      const textDifference = !script ? 'no-script-line' : !heard ? 'no-recorded-line'
        : script.text === heard.text ? 'exact' : 'changed';
      const speaker = !script || !heard || heard.speaker.kind === 'unknown' ? 'unknown' :
        (script.speakerType === DIALOGUE_SPEAKER_NARRATOR ? heard.speaker.kind === 'narrator'
          : heard.speaker.kind === 'character' && heard.speaker.characterId === script.characterId) ? 'same' : 'different';
      const layer = live && resolveDialogueSpeakerLayer(span.shot, live);
      const keep = !!script && !!live && (Boolean(script.confirmationReceipt || script.creationReceipt) ||
        !matchesGenesisDialogueBaseline(span.shot, live, script) ||
        Boolean(project.shotFinals?.some(item => item.shotId === span.shot.id)) || Boolean(layer?.locked) ||
        authoredLinks.some(item => item.action === 'keep'));
      const status = dialogueId ? !script || !live ? 'unknown-target' : !heard ? 'missing' : !range ? 'outside-shot'
        : speaker === 'different' ? 'different-speaker' : speaker === 'unknown' ? 'speaker-unverified'
        : heard.judgment?.meaning === 'changed' ? 'meaning-changed'
        : textDifference === 'exact' ? 'same-text' : keep || adaptationMode === 'faithful' ? 'keep-script'
        : heard.judgment?.meaning !== 'unchanged' || adaptationMode === 'unknown' ? 'meaning-unverified'
        : 'may-review-for-adoption' : heard ? range ? 'extra' : 'outside-shot' : 'no-input';
      return { rowId, dialogueId, status, textDifference, speaker, protected: keep || adaptationMode === 'faithful',
        script: script && { text: script.text, characterId: script.characterId, speakerType: script.speakerType,
          sourceKeys: [...new Set(authoredLinks.flatMap(item => item.sourceKeys))],
          sourceVersion: script.sourceRevision?.version ?? source.adaptation?.version },
        heard, recordingRange: range, currentText: script ? live?.text : undefined };
    }),
  };
}
