import { projectReceiptView, type ReceiptMode } from '../../shared/receipt-mode';
import { ExportRasterCompositionSchema, ExportRasterPaintSchema, ExportRasterReadbackSchema } from '../../shared/export-production-check';

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
const rows = (value: unknown): Row[] | undefined => Array.isArray(value)
  ? value.flatMap(item => { const row = record(item); return row ? [row] : []; }) : undefined;
const pick = (source: Row, keys: readonly string[]) => Object.fromEntries(keys.flatMap(key =>
  source[key] === undefined ? [] : [[key, source[key]]]));
const nested = (source: Row, key: string, project: (row: Row) => Row) => {
  const value = record(source[key]);
  return value ? { [key]: project(value) } : source[key] === null ? { [key]: null } : {};
};
const each = (source: Row, key: string, project: (row: Row) => Row) => {
  const value = rows(source[key]);
  return value ? { [key]: value.map(project) } : {};
};
const bounds = (row: Row) => pick(row, ['startFrame', 'endFrame', 'firstFrame', 'lastFrame', 'startMs', 'endMs', 'durationMs', 'samples']);
const point = (row: Row) => pick(row, ['x', 'y']);
const anomaly = (row: Row) => pick(row, ['code', 'severity', 'layerIds']);
const presence = (row: Row, key: string) => typeof row[key] === 'string';
const recorded = (row: Row, key: string) => row[key] !== undefined && { [key + 'Recorded']: true };
const sampleTime = (row: Row) => pick(row, ['frameIndex', 'shotTimeMs', 'evaluatedTimeMs']);

// The existing description has already established which artifacts are
// retained/current. These projections never inspect paths or issue another
// capture. Free-form labels, notes, errors and internal paths stay in standard.
function batchFrame(row: Row) {
  return { ...sampleTime(row), ...pick(row, ['width', 'height']),
    available: presence(row, 'path'),
    ...nested(row, 'editorial', value => pick(value, ['timeMs', 'shotId', 'occurrenceId'])),
    ...nested(row, 'region', value => pick(value, ['x', 'y', 'width', 'height'])),
    ...each(row, 'anomalies', anomaly) };
}

function geometry(row: Row) {
  return { ...pick(row, ['source', 'pixelCapture', 'layersTruncated']),
    ...each(row, 'samples', sample => ({ ...sampleTime(sample), ...each(sample, 'anomalies', anomaly) })),
    ...nested(row, 'reach', reach => ({
      ...pick(reach, ['basis', 'coordinateSpace', 'visibility', 'completeConsecutiveFrames']),
      ...each(reach, 'observations', sample => ({ ...sampleTime(sample), ...pick(sample, ['protrusionPx']) })),
      ...nested(reach, 'coverage', value => pick(value, ['requestedSamples', 'measuredSamples'])),
      ...nested(reach, 'coverageWindow', value => ({
        ...bounds(value), ...pick(value, ['expectedFrames', 'measuredFrames']), ...each(value, 'missingFrames', bounds),
      })),
      ...each(reach, 'outsideSampleRuns', bounds), ...each(reach, 'outsideIntervals', bounds),
      ...nested(reach, 'peakOutsideSample', sample => ({ ...sampleTime(sample), ...pick(sample, ['protrusionPx']) })),
    })),
  };
}
function editorialTechnique(row: Row) {
  return { ...pick(row, ['kind', 'status', 'sourceStartMs', 'sourceEndMs', 'recorded', 'geometry']),
    ...nested(row, 'relation', relation => pick(relation, ['propLayerId', 'handId', 'gripMarkId', 'startFrame', 'endFrame'])),
    ...nested(row, 'deformation', value => ({ ...pick(value, ['beforeFrame','afterFrame','beforeSourceMs','afterSourceMs','distancePx','status']), ...nested(value,'rule',rule=>pick(rule,['kind','boneId','maxStepPx'])) })),
    ...recorded(row, 'reason') };
}
function seamSample(row: Row) {
  return { ...pick(row, ['occurrenceId', 'shotId', 'takeId', 'frame', 'timeMs', 'sourceTimeMs']),
    ...nested(row, 'joint', point), ...nested(row, 'prop', prop => ({ ...pick(prop, ['owner']), ...nested(prop, 'grip', point) })) };
}
function editorialEvidence(row: Row) {
  return { ...pick(row, ['authored', 'picture', 'sound']),
    ...nested(row, 'position', value => pick(value, ['occurrenceId', 'shotId', 'takeId', 'frame', 'timeMs', 'sourceTimeMs'])),
    ...nested(row, 'technique', editorialTechnique),
    ...each(row, 'techniqueSamples', sample => ({ ...pick(sample, ['frame', 'status']), ...nested(sample, 'technique', editorialTechnique) })),
    ...nested(row, 'continuity', seam => ({
      ...pick(seam, ['status', 'evidence', 'leftFrame', 'rightFrame', 'jointDistancePx', 'gripOffsetDeltaPx', 'propDistancePx', 'tolerancePx']),
      ...nested(seam, 'left', seamSample), ...nested(seam, 'right', seamSample), ...recorded(seam, 'reason'),
    })),
  };
}
function jointPair(row: Row) {
  const sample = (value: Row) => pick(value, ['frame', 'timeMs', 'x', 'y']);
  return { ...pick(row, ['distance','intentional']), ...nested(row, 'before', sample), ...nested(row, 'after', sample) };
}
function audit(row: Row) {
  return { ...pick(row, ['shotId', 'geometryLayerIds', 'geometryIncomplete', 'pictureReview', 'soundReview', 'soundClock',
    'intentionalSlideStatus', 'omittedFindings']),
    ...nested(row, 'requested', bounds), ...each(row, 'outsideSelection', bounds),
    ...each(row, 'retainedFrames', bounds), ...each(row, 'missingFrames', bounds),
    ...each(row, 'geometryUnchecked', bounds), ...each(row, 'supportUnchecked', bounds),
    ...each(row, 'findings', finding => ({
      ...pick(finding, ['code', 'evidence', 'frame', 'timeMs', 'layerIds', 'clipId', 'boneId', 'intentional', 'firstCertainInRange',
        'distance', 'actualOffsetMs', 'expectedOffsetMs', 'ruleId']),
      ...each(finding, 'observedRuns', run => ({ ...bounds(run), ...pick(run, ['timeMs']),
        ...nested(run, 'peak', peak => pick(peak, ['frame', 'timeMs', 'distance'])) })),
    })),
    ...each(row, 'authoredNotes', note => ({
      ...pick(note, ['candidateId', 'category', 'frame', 'layerId', 'retainedFrame', 'sourceStatus', 'timeMs']),
      ...nested(note, 'source', source => pick(source, ['kind', 'id'])),
      ...nested(note, 'evidence', evidence => ({
        ...pick(evidence, ['candidateVersion', 'picture', 'sound', 'sourceSound']),
        ...nested(evidence, 'reference', ref => pick(ref, ['candidateId', 'candidateVersion', 'picture', 'timeMs'])),
      })),
    })),
    ...nested(row, 'pictureEvidence', value => ({ ...pick(value, ['referenceId', 'candidateId', 'locationLayerId', 'firstChangeCertainInRange']),
      ...each(value, 'compared', bounds), ...each(value, 'unexamined', bounds),
      ...each(value, 'changes', change => ({ ...pick(change, ['frame', 'timeMs', 'changedPixels']),
        ...nested(change, 'bounds', region => pick(region, ['x', 'y', 'width', 'height'])) })) })),
    ...nested(row, 'performanceReview', review => ({
      ...nested(review, 'eye', value => ({ ...pick(value, ['status', 'evidence', 'firstFrame', 'lastFrame', 'ignoredFrames']),
        ...each(value, 'checkedRanges', bounds), ...each(value, 'unverifiedRanges', bounds) })),
      ...nested(review, 'grip', value => ({ ...pick(value, ['status', 'evidence', 'referenceVersion', 'peakNeighborFrames']),
        ...each(value, 'verifiableRanges', bounds), ...each(value, 'unverifiableRanges', bounds) })),
    })),
    ...nested(row, 'loopSeamEvidence', value => ({ ...pick(value, ['layerId', 'boneId', 'basis', 'startFrame', 'endFrame', 'tolerance']),
      ...nested(value, 'result', result => pick(result, ['status', 'distance', 'missingFrames'])) })),
    ...nested(row, 'soundLevelEvidence', value => ({ ...pick(value, ['basis', 'startMs', 'endMs', 'channels', 'sampleRate', 'sampleFrames', 'peakMagnitude', 'railSamples']),
      ...nested(value, 'firstRail', first => pick(first, ['sampleFrame', 'sampleTimeMs', 'frame', 'timeMs'])) })),
    ...nested(row, 'contactClockEvidence', value => ({
      ...pick(value, ['cueId', 'clipId', 'driverTimeMs', 'clipStartMs', 'syncPointMs', 'actualOffsetMs', 'expectedOffsetMs', 'toleranceMs', 'evidence', 'lanePcm']),
      ...nested(value, 'driver', driver => pick(driver, ['kind', 'id', 'edge'])),
    })),
    ...each(row, 'jointContinuityEvidence', value => ({
      ...pick(value, ['ruleId', 'layerId', 'boneId', 'basis', 'startFrame', 'endFrame', 'maxStepPx']),
      ...each(value, 'unchecked', bounds),
      ...each(value, 'checked', pair => jointPair(pair)),
      ...nested(value, 'peak', jointPair),
    })),
    ...nested(row, 'supportEvidence', value => ({ ...pick(value, ['layerId', 'boneId', 'basis', 'tolerance']),
      ...each(value, 'samples', sample => pick(sample, ['frame', 'timeMs', 'x', 'y', 'status', 'distance', 'intentional'])) })),
  };
}
function batchCandidate(row: Row) {
  const issues = rows(row.issues);
  return { ...pick(row, ['id', 'version', 'status', 'completedFrames', 'totalFrames', 'retainedFrameCount', 'verifiedMotionFrames',
    'reusedFrames', 'followFallbackFrames']),
    ...each(row, 'frames', batchFrame), ...each(row, 'missing', bounds),
    ...nested(row, 'pictureFrames', value => pick(value, ['reused', 'freshlyCaptured'])),
    ...nested(row, 'rasterWork', value => ({
      ...pick(value, ['acceptedCaptures', 'measured', 'fullReadFallbacks', 'rejectedPatchBytes']),
      ...nested(value, 'paint', map => pick(map, ExportRasterPaintSchema.options)),
      ...nested(value, 'composition', map => pick(map, ExportRasterCompositionSchema.options)),
      ...nested(value, 'readback', map => pick(map, ExportRasterReadbackSchema.options)),
    })),
    ...nested(row, 'geometry', geometry),
    ...nested(row, 'editorialEvidence', editorialEvidence), ...nested(row, 'audit', audit),
    ...nested(row, 'diffFromFirst', value => ({ ...pick(value, ['truncated', 'changedLayerIds', 'cameraChanged', 'comparedFiles', 'differingFiles']),
      ...each(value, 'unmatchedFirst', sampleTime), ...each(value, 'unmatchedCandidate', sampleTime),
      ...each(value, 'pairs', pair => pick(pair, ['firstTimeMs', 'candidateTimeMs'])) })),
    ...each(row, 'anomalies', anomaly),
    ...(issues && { issueCodes: issues.map(issue => issue.code) }),
    ...(row.missing !== undefined && { audioAvailable: presence(row, 'audioPath') }),
    ...recorded(row, 'error'), ...recorded(row, 'audioError'),
  };
}

/** Batch, continuous and silhouette have different evidence from a single
 * frame Job. Preserve native facts and missing ranges (not inferred success),
 * and expose no arbitrary text or artifact locations in compact views. */
export function batchObservationStatusView(data: Row, mode?: ReceiptMode) {
  if (!mode || mode === 'standard') return data;
  const candidates = rows(data.candidates);
  // An unstarted/failed candidate may have no native subjob or frame list.
  // Its omitted receipts cannot reduce the requested scope to the successful
  // subset. Before native planning, totalFrames may legitimately be unknown.
  const lanes = candidates?.map(candidate => {
    const count = candidate.totalFrames;
    const requested = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;
    const frames = rows(candidate.frames);
    const readable = frames?.filter(frame => presence(frame, 'path')).length ?? 0;
    return { requested, frames, readable };
  });
  const frameLists = lanes?.flatMap(lane => lane.frames ? [lane.frames] : []);
  const frames = frameLists?.length ? frameLists.flat() : undefined;
  const knownLanes = lanes?.flatMap(lane => lane.requested === null ? [] : [{ ...lane, requested: lane.requested }]);
  const knownRequestedFrames = knownLanes?.length ? knownLanes.reduce((sum, lane) => sum + lane.requested, 0) : null;
  const unknownRequestedCandidates = lanes?.filter(lane => lane.requested === null).length ?? null;
  const requestedFrames = unknownRequestedCandidates === 0 ? knownRequestedFrames : null;
  const allRequestedReadable = lanes?.length && lanes.every(lane => lane.requested !== null && lane.requested > 0 &&
    lane.frames?.length === lane.requested && lane.readable === lane.requested);

  const silhouetteSamples = rows(data.frameSamples);
  const common = () => ({
    ...pick(data, ['jobId', 'kind', 'status', 'revision', 'setId', 'shotId', 'mode', 'queued', 'waitingForRenderer',
      'replacesJobId', 'replacedByJobId', 'completedCandidates', 'reusedFrozenImageReads', 'temporary', 'retentionMs',
      'methodTrial', 'benefit', 'fps', 'frameIndexes', 'editorialSequenceId', 'projectTimeline',
      'playbackAvailable', 'prefixPlaybackFrames', 'prefixAudioUnavailable', 'priorityFrames', 'priorityFramesReady',
      'screeningSettlement']),
    ...nested(data, 'beatPreview', value => ({ ...pick(value, ['status', 'reason', 'startFrame', 'endFrame']),
      ...each(value, 'lanes', lane => pick(lane, ['candidateId', 'driverMs', 'onsetMs', 'tailEndMs', 'sound'])) })),
    ...nested(data, 'progress', value => ({ ...pick(value, ['basis', 'observationId', 'clientPresentation', 'projectionBuilds', 'projectionReuses',
      'firstReadableFrameMs', 'targetReadableMs', 'prioritiesReadableMs', 'openingPicturesReadableMs', 'openingSoundReadyMs',
      'firstPlayableMs', 'firstAudiblePlayableMs', 'fullReadyMs', 'reopenedAtMs', 'settledMs',
      'queuedMs', 'projectionMs', 'pictureWorkMs', 'publicationMs', 'visualProofMs', 'pictureFreezeMs', 'pictureCaptureMs', 'pictureVerifyMs', 'sourceSelectionMs']),
      ...each(value, 'pictureStages', row => pick(row, ['candidateId', 'stage', 'requestedFrames', 'keyFramesChecked',
        'proofMs', 'freezeMs', 'captureMs', 'verifyMs', 'frozenBuilds', 'frozenReuses'])),
      ...each(value, 'soundtrackStages', row => pick(row, ['candidateId', 'stage', 'outcome', 'sourceVerifyMs', 'preparationMs', 'audioWorkMs', 'sourcePreparationMs', 'mixMs', 'pcmVerifyMs', 'filePublishMs'])),
      ...each(value, 'lanes', lane => pick(lane, ['candidateId', 'targetPngReadableMs', 'openingSoundReadyMs', 'openingSound'])) })),
    ...nested(data, 'unchangedShotReuse', value => pick(value, ['status', 'reason'])),
    ...nested(data, 'flatMotionReuse', value => pick(value, ['status', 'reason'])),
    ...nested(data, 'editorialSupport', value => ({
      ...each(value, 'blockedRanges', range => ({ ...bounds(range), ...pick(range, ['reason', 'shotId', 'occurrenceId', 'occurrenceIndex', 'transitionKind']) })),
      ...each(value, 'usableRanges', range => ({ ...bounds(range), ...pick(range, ['containsTargetShot']) })),
    })),
    ...nested(data, 'editorialReview', value => pick(value, ['occurrenceId', 'frame', 'category', 'layerId'])),
    ...nested(data, 'reference', value => ({
      ...each(value, 'real', sample => pick(sample, ['frame', 'sourceTimeMs'])),
      ...each(value, 'aligned', sample => pick(sample, ['frame', 'sourceTimeMs', 'deltaMs'])),
    })),
    ...nested(data, 'alignment', value => pick(value, ['referenceId', 'layerId'])),
    ...each(data, 'candidates', batchCandidate),
    ...recorded(data, 'sheetError'), ...recorded(data, 'error'), ...recorded(data, 'reason'),
    ...(data.contactSheetPath !== undefined && { contactSheetAvailable: presence(data, 'contactSheetPath') }),
    ...(data.manifestPath !== undefined && { manifestAvailable: presence(data, 'manifestPath') }),
    // Silhouette does not produce user-readable frame paths. Measured
    // quantities, scope and nulls are the evidence, not an audio/picture verdict.
    ...pick(data, ['basis', 'tipLayerId', 'torsoLayerId', 'tipPartId', 'torsoPartIds', 'includeProtrusion',
      'includeVisibilityBreakdown', 'measuredSamples', 'mediaFreshness', 'contourGrid', 'fullContourOutsideStage',
      'invalidation', 'tipVisibilityBasis', 'foregroundBasis', 'contourScope', 'visibilityBasis', 'distanceScope', 'protrusionBasis']),
    ...nested(data, 'focusRegion', value => pick(value, ['x', 'y', 'width', 'height'])),
    ...nested(data, 'peakFocusAmongMeasuredSamples', value => pick(value, ['shotTimeMs', 'foregroundLossFraction'])),
    ...each(data, 'frameSamples', sample => ({
      ...nested(sample, 'focusVisibility', value => pick(value, ['targetAlpha', 'maskLossFraction', 'foregroundLossFraction', 'visibleFraction'])),
      ...pick(sample, ['shotTimeMs', 'status', 'tipPixels', 'torsoPixels', 'outsideTorsoPixels', 'visibleAlphaFraction', 'protrusionPx']),
      ...nested(sample, 'farthestTipPixel', point),
      ...nested(sample, 'visibilityBreakdown', value => pick(value, ['scope', 'stageClipping', 'fullContourVisibleFraction',
        'outOfStageLossFraction', 'selfClipLossFraction', 'selfOcclusionLossFraction', 'fullContourAlpha', 'inStageContourAlpha',
        'maskLossFraction', 'foregroundLossFraction', 'visibleFraction'])),
    })),
    ...nested(data, 'coverage', value => ({ ...pick(value, ['requestedSamples', 'unknownTimesMs']),
      ...each(value, 'measuredIntervals', bounds), ...each(value, 'protrudingIntervals', bounds), ...each(value, 'fullyOccludedIntervals', bounds) })),
    ...nested(data, 'peakForegroundAmongMeasuredSamples', value => pick(value, ['shotTimeMs', 'foregroundLossFraction'])),
    ...nested(data, 'peakAmongMeasuredSamples', value => ({ ...pick(value, ['shotTimeMs', 'protrusionPx']),
      ...nested(value, 'farthestTipPixel', point) })),
    nextAction: { name: 'job.status', jobId: data.jobId, receiptMode: 'standard' },
  });
  const readable = frames?.filter(frame => presence(frame, 'path')).length;
  const evidenceSummary = () => ({ candidateCount: candidates?.length ?? null, requestedFrames, knownRequestedFrames,
    unknownRequestedCandidates, frameReceipts: frames?.length ?? null, readableFrames: readable ?? null,
    unreadableFrameReceipts: frames && readable !== undefined ? frames.length - readable : null,
    knownUnverifiedFrames: knownLanes?.length
      ? knownLanes.reduce((sum, lane) => sum + Math.max(0, lane.requested - lane.readable), 0) : null,
    silhouetteSamples: silhouetteSamples?.length ?? null,
    measuredSamples: data.measuredSamples ?? null,
    unknownSamples: silhouetteSamples?.filter(sample => sample.status !== 'measured').length ?? null });
  return projectReceiptView(mode === 'detailed' ? { ...data, nextAction: { name: 'job.status', jobId: data.jobId, receiptMode: 'standard' } } : data, mode, {
    brief: common, diagnosticData: common, evidenceSummary,
    evidenceChecks: () => ({
      picture: frames?.length ? allRequestedReadable ? 'verified-readable'
        : readable ? 'partially-readable' : 'unavailable' : 'not-reported',
      silhouette: silhouetteSamples ? data.mediaFreshness ?? 'not-reported' : 'not-reported',
      failureDetails: data.sheetError !== undefined || data.error !== undefined || data.reason !== undefined ||
        candidates?.some(row => row.error !== undefined || row.audioError !== undefined || (rows(row.issues)?.length ?? 0) > 0)
        ? 'recorded-in-standard' : 'not-reported',
      ownerQuality: 'not-certified',
    }),
  });
}
