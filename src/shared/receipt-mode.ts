import { z } from 'zod';

/** Presentation selection on existing read-only receipt queries. Never part of a write identity. */
export const ReceiptModeSchema = z.enum(['brief', 'standard', 'detailed', 'diagnostic']);
export type ReceiptMode = z.infer<typeof ReceiptModeSchema>;

/** Preserve the pre-existing standard shape (including omitted mode). The
 * callers provide compact read views and allowlisted, already recorded evidence. */
export function projectReceiptView<T extends Record<string, unknown>>(
  data: T, mode: ReceiptMode | undefined, views: {
    brief: () => Record<string, unknown>;
    evidenceSummary: () => Record<string, unknown>;
    evidenceChecks: () => Record<string, unknown>;
    diagnosticData?: () => Record<string, unknown>;
  },
): Record<string, unknown> {
  if (!mode || mode === 'standard') return data;
  if (mode === 'brief') return { ...views.brief(), receiptMode: mode };
  return { ...(mode === 'diagnostic' && views.diagnosticData ? views.diagnosticData() : data), receiptMode: mode, evidenceSummary: views.evidenceSummary(),
    ...(mode === 'diagnostic' && { evidenceChecks: views.evidenceChecks() }) };
}
