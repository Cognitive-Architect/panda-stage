import type { Project, Shot } from '../models';
import type { ActionReferenceSelection } from '../models/actionReference';
import { resolveCharacterActionForLayer } from '../character-part-animation';
import { resolveCharacterActionSourceMapping } from '../character-action-source-time';
import { flaVideoFrameAssetKey, resolveImageSequenceReferenceFrame, resolveVideoReferenceFrame } from '../../shared/fla-video-clock';
import { mapFootContactClock, type FootContactObservation } from './FootContactAlignment';

export type ReferenceContactFrame = {
  sampleIndex: number; sourceTimeMs: number; assetKey: string; sha256: string; timeMs: number; deltaMs: number;
};

/** Resolve imported reference bytes by verified version, never by asset name or interpolated frame ordinal. */
export function referenceContactPlayback(project: Project, shot: Shot, layerId: string,
  contacts: readonly FootContactObservation[], times: readonly number[]) {
  if (!times.length) return undefined;
  const layer = shot.layers.find(row => row.id === layerId);
  if (layer?.source.kind !== 'character') return undefined;
  const characterId = layer.source.characterId;
  const actor = project.characters.find(row => row.id === characterId);
  if (!actor) return undefined;
  const from = times[0]!, through = times.at(-1)!;
  const placed = shot.timelineEvents.flatMap(event => {
    if (event.type !== 'character-action' || event.layerId !== layerId || event.startMs > through || event.endMs <= from) return [];
    const action = resolveCharacterActionForLayer(actor, event.actionId, layerId);
    const media = action && 'kind' in action && action.captureSource?.media;
    if (!media || !action || !('kind' in action)) return [];
    const mapping = resolveCharacterActionSourceMapping(event, action);
    return mapping.supported ? [{ event, media, trimMs: mapping.mapping.sourceStartMs }] : [];
  });
  // One frozen reference per observation. Never pick arbitrarily between two sources.
  const sources = new Set(placed.map(({ media }) => JSON.stringify([media.selection, media.sourceHashes])));
  if (sources.size > 1) return undefined;
  const chosen = placed.find(({ event }) => event.startMs <= from && event.endMs > from) ?? placed[0];
  let selection: ActionReferenceSelection, hashes: string[], firstFrame: number, lastFrame: number, anchorMs: number, sourceStartMs: number;
  if (chosen) {
    ({ selection, sourceHashes: hashes, firstFrame, lastFrame } = chosen.media);
    anchorMs = chosen.event.startMs;
    // The reference itself stays at 1×. The placement's trim only sets the starting point.
    sourceStartMs = selection.startMs + chosen.trimMs;
  } else {
    // M04's admitted contact records bind their original imported video by content hash.
    const verifiedVideos = new Set(project.assets.flatMap(asset => asset.kind === 'video' && asset.sha256 ? [asset.sha256] : []));
    const versions = new Set(contacts.filter(row => row.origin !== 'inferred' && verifiedVideos.has(row.source.version))
      .map(row => row.source.version));
    if (versions.size !== 1) return undefined;
    const version = [...versions][0];
    const video = project.assets.find(asset => asset.kind === 'video' && asset.sha256 === version);
    const anchor = contacts.find(row => row.source.version === version && row.origin !== 'inferred');
    const frame = video?.kind === 'video' && anchor && resolveVideoReferenceFrame(video.videoTiming, { sampleIndex: anchor.source.frame });
    if (!video?.sha256 || !frame || !anchor) return undefined;
    selection = { kind: 'video', assetId: video.id, startMs: frame.sourceTimeMs };
    hashes = [video.sha256]; firstFrame = 0; lastFrame = frame.frameCount - 1;
    anchorMs = anchor.timeMs; sourceStartMs = frame.sourceTimeMs;
  }
  const assetIds = selection.kind === 'video' ? [selection.assetId] : selection.assetIds;
  const catalog = new Map(project.assets.map(asset => [asset.id, asset]));
  if (assetIds.some((id, i) => {
    const asset = catalog.get(id);
    return !asset?.sha256 || asset.sha256 !== hashes[i] || asset.kind !== (selection.kind === 'video' ? 'video' : 'image');
  })) return undefined;
  const video = selection.kind === 'video' ? catalog.get(selection.assetId) : undefined;
  const frameAt = (position: { sampleIndex: number } | { sourceTimeMs: number }) =>
    selection.kind === 'stills' ? resolveImageSequenceReferenceFrame(selection.assetIds.length, selection.fps, position) :
      video?.kind === 'video' ? resolveVideoReferenceFrame(video.videoTiming, position) : null;
  const checked = (frame: ReturnType<typeof frameAt>) => frame && frame.sampleIndex >= firstFrame && frame.sampleIndex <= lastFrame ? frame : null;
  const sample = (sourceTime: number, referenceMs: number): ReferenceContactFrame | null => {
    const frame = checked(frameAt({ sourceTimeMs: sourceTime }));
    if (!frame) return null;
    const assetKey = selection.kind === 'video' ? flaVideoFrameAssetKey(selection.assetId, frame.sampleIndex) : selection.assetIds[frame.sampleIndex]!;
    return { sampleIndex: frame.sampleIndex, sourceTimeMs: frame.sourceTimeMs, assetKey,
      sha256: hashes[selection.kind === 'video' ? 0 : frame.sampleIndex]!, timeMs: sourceTime - sourceStartMs + anchorMs,
      deltaMs: Math.round(sourceTime - sourceStartMs + anchorMs - referenceMs) };
  };
  const anchors = contacts.flatMap(row => {
    const version = hashes[selection.kind === 'video' ? 0 : row.source.frame];
    const frame = row.origin !== 'inferred' && version === row.source.version && checked(frameAt({ sampleIndex: row.source.frame }));
    return frame ? [{ ...row, timeMs: frame.sourceTimeMs }] : [];
  });
  return {
    real: times.map(time => sample(sourceStartMs + (time - anchorMs), time)),
    aligned: mapFootContactClock(contacts, anchors, times, sample).alignedFrames,
    region: selection.region,
  };
}
