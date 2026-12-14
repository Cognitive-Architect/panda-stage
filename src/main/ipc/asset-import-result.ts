import { AssetImportResponseSchema, type AssetImportResponse } from '../../shared/asset-import-api';
import { AssetImportServiceError } from '../services/AssetImportService';

export function assetImportFailure(
  error: unknown,
  projectRoot: string,
): AssetImportResponse {
  const normalized =
    error instanceof AssetImportServiceError
      ? error
      : new AssetImportServiceError(
          'ASSET_IMPORT_OPERATION_FAILED',
          projectRoot,
          `Asset import failed at ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return AssetImportResponseSchema.parse({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      projectRoot: normalized.projectRoot,
      ...(normalized.currentProject
        ? { currentProject: normalized.currentProject }
        : {}),
      ...(normalized.currentRevision !== undefined
        ? { currentRevision: normalized.currentRevision }
        : {}),
      ...(normalized.residualPaths.length > 0
        ? { residualPaths: normalized.residualPaths }
        : {}),
    },
  });
}
