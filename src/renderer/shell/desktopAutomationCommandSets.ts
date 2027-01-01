import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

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

export const AUTORIG_COMMAND_NAMES: ReadonlySet<string> = new Set(AUTORIG_COMMANDS);
