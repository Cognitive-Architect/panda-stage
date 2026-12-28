import { FLA_IMPORT_LIMITS } from './fla-import-limits';

// ---- R1-specific budgets (per Issue #287 R1-B and R0 spike evidence) ----
export const FLA_STATIC_SNAPSHOT_LIMITS = {
  maxSymbolChoices: 256,
  maxRenderableTargetsPerFile: 128,
  maxSnapshotBytes: FLA_IMPORT_LIMITS.maxSingleEntryBytes, // 64 MiB
  previewWallTimeMs: 30_000,
  firstPreviewReservedMs: 5_000, // cold-spawn reservation; R0 measured ~28s
  maxOutputWidth: FLA_IMPORT_LIMITS.maxImageWidth, // 4,096
  maxOutputHeight: FLA_IMPORT_LIMITS.maxImageHeight, // 4,096
  maxOutputPixels: FLA_IMPORT_LIMITS.maxImagePixels, // 16,777,216
} as const;
