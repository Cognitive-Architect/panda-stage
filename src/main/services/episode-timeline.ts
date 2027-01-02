import { contextualVoiceProfileId, newRecordingVoiceProfileHash } from '../../domain/selectors/dialogueVoiceProfile';
import { planAutoSpeedupForLine } from '../../domain/services/incrementalVoicePolicy';
import { randomUUID } from 'node:crypto';
import { ShotSchema, type Project, type Shot } from '../../domain';
import { frameTimeMs } from '../../domain/timeline/frame-grid';
import type { EpisodeSheet } from '../../shared/episode-production';

export type EpisodeActor = {
  characterId: string;
  mouthPartId?: string;
  receipt?: { poseLayers?: Record<string, object | 'original'> };
  expressionIds: Record<string, string>;
  poses: Record<string, {
    actionId: string; width: number; height: number;
    bounds: { x: number; y: number; width: number; height: number };
    placement?: { offsetX: number; offsetY: number; scale: number };
  }>;
};

export type MissingEpisodeExpression = { shot: string; role: string; expression: string };

export function episodeTimeline(project: Project, sheet: EpisodeSheet, cast: Map<string, EpisodeActor>,
  media: Map<string, string>, voices: string[], reportMissing?: (entry: MissingEpisodeExpression) => void,
  reportMouth?: (entry: { shot: string; role: string }) => void): Shot[] {
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const style = project.subtitleStyles[0];
  if (!style) throw Error('工程缺少字幕样式');
  let musicTime = 0;
  return sheet.shots.map((row, index) => {
    const voice = assets.get(voices[index] ?? '');
    if (voice?.kind !== 'audio' || !voice.durationMs) throw Error(row.id + ' 缺少实测音长');
    const startMs = 125;
    const timing = planAutoSpeedupForLine({
      naturalDurationMs: voice.durationMs, slotBudgetMs: row.slotBudgetMs ?? voice.durationMs,
      availableSlackMs: Math.max(0, row.pauseMs - 250), isThought: row.thought, isPunchline: row.isPunchline,
      autoSpeedupDisabled: row.autoSpeedupDisabled || row.voice.rate !== 0,
    });
    const endMs = startMs + ('effectiveDurationMs' in timing ? timing.effectiveDurationMs : voice.durationMs);
    const frames = Math.ceil((endMs + Math.max(250, row.pauseMs - timing.usedSlackMs)) * project.fps / 1000);
    const durationMs = frameTimeMs(frames, project.fps);
    const layers: Shot['layers'] = [];
    const timelineEvents: Shot['timelineEvents'] = [];
    function layer(name: string, source: Shot['layers'][number]['source'], x: number, y: number,
      scaleX: number, scaleY = scaleX) {
      const id = randomUUID();
      layers.push({ id, name, source, x, y, scaleX, scaleY, anchor: 'center', zIndex: layers.length,
        rotationDeg: 0, opacity: 1, visible: true, locked: false, flipX: false });
      return id;
    }
    function image(key: string, x: number, y: number, height: number, width?: number, floor = false) {
      const asset = assets.get(media.get(key) ?? '');
      if (asset?.kind !== 'image') throw Error(row.id + ' 缺少图片 ' + key);
      return layer(key, { kind: 'asset', assetId: asset.id }, x, floor ? y - height / 2 : y,
        width ? width / asset.width : height / asset.height, height / asset.height);
    }
    const backgroundLayerId = image(row.background, 960, 540, 1080, 1920);
    let speakerLayerId: string | null = null;
    let mouthCovered = false;
    for (const pl of row.actors) {
      if (pl.overlay) {
        image(pl.overlay, pl.x, pl.floor, pl.height, undefined, true);
        continue;
      }
      const actor = cast.get(pl.role);
      const pose = actor?.poses[pl.pose];
      if (!actor || !pose?.actionId) throw Error(row.id + ' 找不到动作 ' + pl.pose);
      const expressionId = pl.expression && Object.hasOwn(actor.expressionIds, pl.expression)
        ? actor.expressionIds[pl.expression] : undefined;
      if (pl.expression && !expressionId) {
        // Keep the actor's own appearance and action. Callers that cannot
        // report the substitution must not silently accept a changed shot.
        if (!reportMissing) throw Error(row.id + ' 找不到表情 ' + pl.expression);
        reportMissing({ shot: row.id, role: pl.role, expression: pl.expression });
      }
      const { bounds, placement = { scale: 1, offsetX: 0, offsetY: 0 } } = pose;
      const scale = pl.height / (bounds.height * placement.scale);
      const x = pl.x - ((bounds.x + bounds.width / 2 - pose.width / 2) * placement.scale + placement.offsetX) * scale;
      const y = pl.floor - ((bounds.y + bounds.height - pose.height / 2) * placement.scale + placement.offsetY) * scale;
      const layerId = layer(pl.role, { kind: 'character', characterId: actor.characterId,
        ...(expressionId ? { expressionId } : {}) }, x, y, scale);
      if (pl.role === row.speaker) {
        speakerLayerId = layerId;
        const view = sheet.cast.find(c => c.role === pl.role)?.poseViews?.[pl.pose];
        mouthCovered = view === 'mouth-covered';
        const original = actor.receipt?.poseLayers?.[pl.pose] === 'original';
        if (!row.thought && !mouthCovered && view !== 'back' && view !== 'covered' &&
            (original ? view === 'front' : !actor.mouthPartId)) reportMouth?.({ shot: row.id, role: pl.role });
      }
      timelineEvents.push({ id: randomUUID(), type: 'character-action', layerId, actionId: pose.actionId,
        startMs: 0, endMs: durationMs });
    }
    if (row.prop) image(row.prop, 960, 475, 260);
    if (row.image) {
      const card = assets.get(media.get(row.image) ?? '');
      if (card?.kind !== 'image') throw Error(row.id + ' 缺少卡片 ' + row.image);
      const zoom = Math.max(...row.camera.map(key => key.zoom));
      const height = Math.min(card.height, 210 / zoom, 1580 / zoom * card.height / card.width);
      const top = Math.max(0, ...row.camera.map(key => Math.min(1080 - 1080 / key.zoom, key.y - 540 / key.zoom)));
      image(row.image, row.camera[0]!.x, top + 26 + height / 2, height);
    }
    const audioClipId = randomUUID();
    const audioClips: Shot['audioClips'] = [{ id: audioClipId, assetId: voice.id, name: row.id,
      ...(timing.playbackRate !== 1 && { playbackRate: timing.playbackRate, preservePitch: timing.preservePitch }),
      startMs, endMs, volume: 1, offsetMs: 0, role: 'dialogue' }];
    function sound(key: string, role: 'sfx' | 'bgm', tail = false) {
      const asset = assets.get(media.get(key) ?? '');
      if (asset?.kind !== 'audio' || !asset.durationMs) throw Error(row.id + ' 缺少声音 ' + key);
      let cursor = tail ? Math.max(0, durationMs - asset.durationMs) : 0;
      while (cursor < durationMs) {
        const offsetMs = role === 'bgm' ? musicTime % asset.durationMs : 0;
        const span = Math.min(durationMs - cursor, asset.durationMs - offsetMs);
        audioClips.push({ id: randomUUID(), assetId: asset.id, role, name: key, startMs: cursor,
          endMs: cursor + span, offsetMs, volume: role === 'bgm' ? 0.12 : 0.38 });
        if (role === 'sfx') break;
        musicTime += span;
        cursor += span;
      }
    }
    if (sheet.music && !row.silence) sound(sheet.music, 'bgm');
    if (row.soundIn) sound(row.soundIn, 'sfx');
    if (row.soundOut) sound(row.soundOut, 'sfx', true);
    const character = project.characters.find(c => c.id === cast.get(row.speaker)?.characterId);
    const voiceProfileId = character ? contextualVoiceProfileId(project, character, !!row.thought) : undefined;
    const keys = row.camera.map(({ at, zoom, x, y }) => ({
      timeMs: frameTimeMs(Math.round(at * (frames - 1)), project.fps), zoom, rotationDeg: 0,
      centerX: Math.min(1920 - 960 / zoom, Math.max(960 / zoom, x)),
      centerY: Math.min(1080 - 540 / zoom, Math.max(540 / zoom, y)), interpolationToNext: 'linear',
    }));
    return ShotSchema.parse({ id: randomUUID(), name: row.title, durationMs, layers, timelineEvents,
      backgroundLayerId, audioClips, defaultSubtitleStyleId: style.id, camera: { mode: 'manual', keys },
      dialogues: [{ id: randomUUID(), audioClipId, startMs, endMs,
        text: row.thought ? '（心声）' + row.text : row.text, subtitleStyleId: style.id,
        ...(row.spokenText && { spokenText: row.spokenText }),
        ...(row.autoSpeedupDisabled && { autoSpeedupDisabled: true }), ...(row.isPunchline && { isPunchline: true }),
        subtitleStyleInherits: true, audioDurationMode: 'auto', autoSpeechDisabled: !!row.thought || mouthCovered,
        ...(character ? { characterId: character.id, voiceProfileId, voiceProfileInherits: true, speakerLayerId,
          ...(row.thought ? { voiceContext: 'thought', voiceContextSuppressedSpeech: true } : {}),
          recordedVoiceProfileHash: newRecordingVoiceProfileHash(project, { characterId: character.id, voiceProfileId }) }
          : { speakerType: 'narrator' }) }],
    });
  });
}
