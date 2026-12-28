import type { Project, Shot } from '../domain';
import type { PngOffsetRequest } from './export-types';

// Share the exact mapping with the worker without loading IPC schemas there.
export function mapShotOffsets(shot: Shot, map: (value: number) => number): Shot {
  return { ...shot, layers: shot.layers.map(layer => {
    const motion = layer.shotMotion;
    if (!motion || motion.graphicBasis || motion.adaptiveBasis) return layer;
    const tracks = motion.tracks.map(track => {
      if (track.target.kind !== 'layer' || track.target.layerId !== layer.id ||
          (track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY')) return track;
      const keys = track.keys.map(key => {
        const value = map(key.value);
        return Object.is(key.value, value) ? key : { ...key, value };
      });
      return keys.some((key, i) => key !== track.keys[i]) ? { ...track, keys } : track;
    });
    return tracks.some((track, i) => track !== motion.tracks[i])
      ? { ...layer, shotMotion: { ...motion, tracks } } : layer;
  }) };
}

export function mapPngOffsets(project: Project, map: (value: number) => number): Project {
  return { ...project, shots: project.shots.map(shot => mapShotOffsets(shot, map)) };
}

export function applyPngOffsets<T extends { requestId: string; project: Project }>(
  previous: T | undefined, update: PngOffsetRequest,
) {
  if (!previous || previous.requestId !== update.previousRequestId) return;
  let index = 0;
  const project = mapPngOffsets(previous.project, value => update.offsets[index++] ?? value);
  if (index !== update.offsets.length) return;
  return { ...previous, project, requestId: update.requestId, jobId: update.jobId, frames: update.frames };
}
