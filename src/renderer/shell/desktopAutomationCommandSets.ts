import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import type { DesktopAutomationAsyncEditorState } from './desktopAutomationAsyncHandlers';

/** Single source of truth for AutoRig / Universal Motion desktop automation command names. */
export const AUTORIG_COMMANDS = [
  'character.autorig.import.psd',
  'character.autorig.prepare',
  'character.autorig.inspect',
  'character.autorig.edit',
  'character.autorig.apply',
  'character.skin.mesh.generate',
  'motion.universal.list',
  'motion.universal.capture',
  'motion.universal.retarget.plan',
  'motion.universal.retarget.apply',
  'motion.universal.batch',
  'motion.universal.delete',
] as const satisfies readonly DesktopAutomationRendererRequest['command']['name'][];

export type AutoRigDesktopCommand = Extract<
  DesktopAutomationRendererRequest['command'],
  { name: (typeof AUTORIG_COMMANDS)[number] }
>;

const AUTORIG_COMMAND_NAMES: ReadonlySet<string> = new Set(AUTORIG_COMMANDS);

export function isAutoRigDesktopCommand(
  command: DesktopAutomationRendererRequest['command'],
): command is AutoRigDesktopCommand {
  return AUTORIG_COMMAND_NAMES.has(command.name);
}

function hasFaceBindingOperation(command: DesktopAutomationRendererRequest['command']): boolean {
  if (command.name === 'character.definition.edit') {
    return command.edit.kind === 'face.binding' && Boolean(command.edit.binding);
  }
  if (command.name === 'batch' || command.name === 'sequence') {
    return command.operations.some(
      (step) => step.name === 'character.definition.edit' && step.edit.kind === 'face.binding' && Boolean(step.edit.binding),
    );
  }
  if (command.name === 'rehearsal') {
    if (command.action.kind === 'derive') {
      return command.action.variant.operations.some(
        (step) => step.name === 'character.definition.edit' && step.edit.kind === 'face.binding' && Boolean(step.edit.binding),
      );
    }
    if (command.action.kind === 'start') {
      return command.action.variants.some((variant) =>
        variant.operations.some(
          (step) => step.name === 'character.definition.edit' && step.edit.kind === 'face.binding' && Boolean(step.edit.binding),
        ),
      );
    }
  }
  return false;
}

/** Both queue admission and dispatch use this route. Resolve it again after
 * loading to bind only the current editor's services. */
export function resolveAsyncDesktopCommand(
  command: DesktopAutomationRendererRequest['command'],
  { syncAssetImport, lifecycle, genesisScript }: DesktopAutomationAsyncEditorState,
) {
  if ((command.name === 'episode.compile' && command.sheet.version === 1) || command.name === 'episode.retake' ||
      (command.name === 'dialogue.edit' && command.edit.kind === 'voice.bind') ||
      ((command.name === 'dialogue.schedule.plan' || command.name === 'dialogue.schedule.apply') &&
        command.recordingFit === 'existing-gaps')) {
    return { kind: 'episodeAudio', command } as const;
  }
  if (command.name === 'rehearsal') {
    const { action } = command;
    if (action.kind === 'confirm' && action.observeAfter && syncAssetImport) {
      return { kind: 'confirmAndObserve', command, action, syncAssetImport } as const;
    }
    if (action.kind === 'occurrence-sound-start' || action.kind === 'occurrence-sound-preview' ||
        action.kind === 'occurrence-sound-accept') return { kind: 'occurrenceSound', command, action } as const;
    if (action.kind === 'artwork-return-impact') return { kind: 'artwork', command, action } as const;
    if (action.kind === 'voice-audition') return { kind: 'voiceAudition', command, action } as const;
  }
  switch (command.name) {
    case 'audio.mix.preview': case 'audio.mix.apply': case 'audio.marker.remove':
    case 'audio.search': case 'audio.event.preview': case 'audio.event.apply':
      return { kind: 'recording', command } as const;
    case 'audio.onset': return { kind: 'onset', command } as const;
    case 'dialogue.recording-review.decide': return { kind: 'recordingDecision', command } as const;
    case 'dialogue.script-line.voice.preview': case 'dialogue.script-line.voice.apply':
      return { kind: 'scriptLineVoice', command } as const;
    case 'dialogue.voice.splice.analyze': return { kind: 'analyzeSplice', command } as const;
    case 'dialogue.voice.splice.preview': return { kind: 'splice', command } as const;
    case 'dialogue.edit':
      if (command.edit.kind === 'voice.splice' || command.edit.kind === 'voice.splice.restore') {
        return { kind: 'splice', command } as const;
      }
      return;
    case 'review.occlusion.check': return { kind: 'occlusion', command } as const;
    case 'graphic.palette.plan': case 'graphic.palette.apply': return { kind: 'palette', command } as const;
    case 'graphic.native.trace.plan': case 'graphic.native.trace.apply': return { kind: 'trace', command } as const;
    case 'graphic.native.boolean': case 'graphic.native.svg.inspect': case 'graphic.native.svg.import':
      return { kind: 'geometry', command } as const;
    case 'graphic.shape.edit': return { kind: 'shape', command } as const;
    case 'fla.parts.import.status': return { kind: 'partsStatus', command } as const;
    case 'character.knee-audition.apply': return { kind: 'knee', command } as const;
    case 'character.appearance.plan': case 'character.appearance.apply': case 'character.appearance.source':
      return { kind: 'appearance', command } as const;
    case 'arrangement.apply': case 'arrangement.plan': return { kind: 'arrangement', command } as const;
    case 'completion.plan': case 'completion.apply': return { kind: 'completion', command } as const;
    case 'project.create': case 'project.open': case 'project.close': case 'project.save':
      return lifecycle ? { kind: 'project', command, lifecycle } as const : undefined;
    case 'script.plan': case 'script.apply': case 'script.compare':
      return genesisScript ? { kind: 'script', command, genesisScript } as const : undefined;
    case 'visual.plan': case 'visual.apply': case 'visual.supplement':
      return genesisScript ? { kind: 'visual', command, genesisScript } as const : undefined;
  }
  if (syncAssetImport) {
    switch (command.name) {
      case 'asset.import': return { kind: 'importAsset', command, syncAssetImport } as const;
      case 'asset.delete': return { kind: 'deleteAsset', command, syncAssetImport } as const;
      case 'resource.source': case 'resource.preview': case 'resource.apply':
        return { kind: 'resource', command, syncAssetImport } as const;
      case 'fla.raster.import': return { kind: 'raster', command, syncAssetImport } as const;
      case 'fla.sound.import': return { kind: 'sound', command, syncAssetImport } as const;
      case 'fla.snapshot.import': return { kind: 'snapshot', command, syncAssetImport } as const;
      case 'fla.video.import': return { kind: 'video', command, syncAssetImport } as const;
      case 'fla.sequence.import': return { kind: 'sequence', command, syncAssetImport } as const;
      case 'fla.graphic.import': return { kind: 'graphic', command, syncAssetImport } as const;
      case 'fla.parts.import': return { kind: 'parts', command, syncAssetImport } as const;
    }
  }
  if (isAutoRigDesktopCommand(command)) return { kind: 'autoRig', command } as const;
  if (hasFaceBindingOperation(command)) return { kind: 'faceBinding', command } as const;
}
