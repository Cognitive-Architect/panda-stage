import type { FlaInspectionTrace, FlaImportErrorCode, FlaDiagnostic } from '../../shared/fla-import-api';
import { flaRecoveryFailureDiagnostics } from '../../shared/fla-import-diagnostics';
import { finishFlaProfile, startFlaProfile } from '../../shared/fla-performance-profile';
import { isolateLargeFlaLibrary } from './fla-library-only';
import { FlaPreflightError, preflightFlaBytesAsync, type FlaSourceBytes } from './fla-import-preflight-service';
import {
  classifyForFlaRecovery,
  normalizeRecoveryCandidate,
} from './fla-recovery-classifier.js';
import type { FlaRecoveryClassification } from './fla-recovery-classifier.js';

function initialTrace(source: FlaSourceBytes): FlaInspectionTrace {
  return {
    ingestMode: 'strict',
    recoveryApplied: false,
    originalStrictResult: 'reject',
    classifierState: 'REJECT',
    recoveryAttempted: false,
    postNormalizationStrictResult: 'not-run',
    parserResult: 'not-run',
    originalSourceSha256: source.sha256,
    originalSourceByteLength: source.byteLength,
  };
}

function candidateReason(classification: FlaRecoveryClassification): string | undefined {
  return classification.reasonCodes.find((code) => code.startsWith('RECOVERY_'));
}

function rejected(code: FlaImportErrorCode, message: string, options: { trace: FlaInspectionTrace; diagnostics: FlaDiagnostic[] }) {
  return { ok: false as const, error: new FlaPreflightError(code, message), ...options };
}

/** Always verify the in-memory recovery with the same strict validator. Identity stays with the selected original. */
export async function preflightFlaWithRecovery(source: FlaSourceBytes, signal: AbortSignal, requestId: string, scope?: 'library', actorSymbols?: readonly string[]) {
  let trace: FlaInspectionTrace;
  const preflightStartedAt = startFlaProfile();
  let preflight;
  try {
    preflight = await preflightFlaBytesAsync(source, signal, actorSymbols);
    trace = {
      ...initialTrace(source),
      originalStrictResult: 'pass',
      classifierState: 'STRICT_VALID',
    };
  } catch (error) {
    if (!(error instanceof FlaPreflightError) || signal.aborted) throw error;
    const library = scope === 'library' && (error.code === 'XML_LIMIT_EXCEEDED' || error.code === 'MALFORMED_ARCHIVE')
      ? await isolateLargeFlaLibrary(source.bytes, signal) : undefined;
    if (library) {
      trace = {
        ...initialTrace(source),
        classifierState: library.classification.state,
        classifierReasonCodes: library.classification.reasonCodes,
        recoveryAttempted: true,
        recoveryReasonCode: 'LARGE_STAGE_LIBRARY_ONLY',
        postNormalizationStrictResult: 'fail',
      };
      preflight = await preflightFlaBytesAsync({
        bytes: library.bytes, basename: source.basename, sourcePath: source.sourcePath,
      }, signal, actorSymbols);
      trace = { ...trace, ingestMode: 'library-only', recoveryApplied: true, postNormalizationStrictResult: 'pass' };
    } else {
      const classification = classifyForFlaRecovery(source.bytes);
      trace = {
        ...initialTrace(source),
        classifierState: classification.state,
        classifierReasonCodes: classification.reasonCodes,
      };
      if (classification.state !== 'RECOVERY_CANDIDATE') {
        finishFlaProfile('fla.source.preflight', preflightStartedAt, {
          requestId,
          outcome: 'rejected',
        });
        return rejected(error.code, error.message, {
          trace,
          diagnostics: flaRecoveryFailureDiagnostics(classification.reasonCodes),
        });
      }

      const normalized = normalizeRecoveryCandidate(source.bytes, classification);
      trace = {
        ...trace,
        recoveryAttempted: true,
        recoveryReasonCode: candidateReason(classification),
      };
      if (!normalized.applied) {
        finishFlaProfile('fla.source.preflight', preflightStartedAt, {
          requestId,
          outcome: 'recovery-not-applied',
        });
        return rejected('MALFORMED_ARCHIVE', 'FLA compatibility recovery could not be prepared', {
          trace,
          diagnostics: flaRecoveryFailureDiagnostics([
            ...classification.reasonCodes,
            'RECOVERY_NORMALIZATION_NOT_APPLIED',
          ]),
        });
      }

      try {
        // Recovery is permission to try a Panda-owned memory copy only.  The
        // exact same strict production validator must accept that copy before
        // any parser call is allowed.
        preflight = await preflightFlaBytesAsync({
          bytes: normalized.bytes, basename: source.basename, sourcePath: source.sourcePath,
        }, signal, actorSymbols);
      } catch (postError) {
        if (signal.aborted) throw postError;
        trace = {
          ...trace,
          postNormalizationStrictResult: 'fail',
        };
        if (postError instanceof FlaPreflightError) {
          finishFlaProfile('fla.source.preflight', preflightStartedAt, {
            requestId,
            outcome: 'recovery-strict-validation-failed',
          });
          return rejected(postError.code, postError.message, {
            trace,
            diagnostics: flaRecoveryFailureDiagnostics([
              ...classification.reasonCodes,
              'POST_NORMALIZATION_STRICT_VALIDATION_FAILED',
            ]),
          });
        }
        throw postError;
      }
      trace = {
        ...trace,
        ingestMode: 'compatibility-recovered',
        recoveryApplied: true,
        postNormalizationStrictResult: 'pass',
      };
    }
  }
  finishFlaProfile('fla.source.preflight', preflightStartedAt, {
    requestId,
    outcome: 'accepted',
    byteLength: preflight.byteLength,
  });
  return { ok: true as const, preflight, trace };
}
