import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import type { Character, Dialogue, Project, VoiceProfile } from '../models';

export type VoiceSelection = {
  voiceProfileId?: string | null;
  voiceContext?: 'speech' | 'thought';
};

/** An ambiguous imported thought default does not silently select an arbitrary voice. */
export function contextualVoiceProfileId(project: Project, character: Character, thought: boolean): string {
  if (thought) {
    const profiles = project.voiceProfiles.filter(row => row.characterId === character.id && row.thoughtDefault);
    if (profiles.length === 1) return profiles[0]!.id;
  }
  return character.defaultVoiceProfileId;
}

/** Configuration identity, not a claim about the acoustic contents of an asset.
 * Selection-only flags do not change the underlying voice identity. Keep the
 * legacy field order for existing series pins.
 */
export function voiceProfileHash(profile: VoiceProfile): string {
  const { thoughtDefault, settingsEdited, ...identity } = profile;
  void thoughtDefault; void settingsEdited;
  return bytesToHex(sha256(JSON.stringify(identity)));
}

function declaredProfile(project: Project, line: Pick<Dialogue, 'characterId' | 'voiceProfileId'>): VoiceProfile | undefined {
  return project.voiceProfiles.find(row => row.characterId === line.characterId && row.id === line.voiceProfileId);
}

type RecordingEvidence = Pick<Dialogue, 'characterId' | 'voiceProfileId' | 'audioClipId' | 'preparedAudio' | 'recordedVoiceProfileHash'>;

/** Explicitly binding a recording associates its declared voice configuration,
 * without asserting it was synthesized with that profile.
 */
export function newRecordingVoiceProfileHash(project: Project, line: Pick<Dialogue, 'characterId' | 'voiceProfileId'>): Dialogue['recordedVoiceProfileHash'] {
  const profile = declaredProfile(project, line);
  return profile ? voiceProfileHash(profile) : undefined;
}

/** Capture the previously declared association if a line's next voice choice
 * changes while its old recording still exists. Unknown legacy state stays unknown.
 */
export function preserveRecordingVoiceProfile(project: Project, line: RecordingEvidence): Dialogue['recordedVoiceProfileHash'] {
  if (!line.characterId || (!line.audioClipId && !line.preparedAudio)) return undefined;
  if (line.recordedVoiceProfileHash) return line.recordedVoiceProfileHash;
  const profile = declaredProfile(project, line);
  return profile && !profile.settingsEdited ? voiceProfileHash(profile) : 'unknown';
}

export function recordingVoiceProfileMatches(line: RecordingEvidence, profile: VoiceProfile): boolean {
  if (line.recordedVoiceProfileHash !== undefined) return line.recordedVoiceProfileHash === voiceProfileHash(profile);
  return !profile.settingsEdited;
}
