import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { CharacterAction } from '../models/character';

export const actionDefinitionHash = (action: CharacterAction): string => bytesToHex(sha256(JSON.stringify(action)));

export function borrowedActionContentHash(action: CharacterAction): string {
  const { id: _id, name: _name, borrowedAction: _borrowedAction, ...content } = action;
  void _id; void _name; void _borrowedAction;
  return bytesToHex(sha256(JSON.stringify(content)));
}

export function actionBindingHash(parts: Readonly<Record<string, string>>, bones: Readonly<Record<string, string>>): string {
  return bytesToHex(sha256(JSON.stringify([Object.entries(parts).sort(), Object.entries(bones).sort()])));
}
