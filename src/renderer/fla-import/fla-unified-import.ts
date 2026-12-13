import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import type { FlaWorkbenchCandidate, FlaWorkbenchCandidateKind } from './fla-workbench-candidates';

export type FlaUnifiedImportItemStatus = 'imported' | 'duplicate' | 'failed' | 'not-attempted';

export interface FlaUnifiedImportItem {
  key: string;
  kind: FlaWorkbenchCandidateKind;
  identityKey: string;
  observedSha256?: string;
  label: string;
}

export interface FlaUnifiedImportResultItem extends FlaUnifiedImportItem {
  status: FlaUnifiedImportItemStatus;
  baseRevision?: number;
  savedRevision?: number;
  message?: string;
  importedAssetCount?: number;
  duplicateAssetCount?: number;
}

export interface FlaUnifiedRouteResult {
  items: readonly FlaUnifiedImportResultItem[];
  snapshot: EditorProjectSnapshot;
  warnings?: readonly string[];
  stopFollowingRoutes?: boolean;
  requiresRecovery?: boolean;
  cancelled?: boolean;
}

export type FlaUnifiedImportRunner = (
  items: readonly FlaUnifiedImportItem[],
  snapshot: EditorProjectSnapshot,
  shouldCancel: () => boolean,
  onItemCompleted?: (completedCount: number) => void,
) => Promise<FlaUnifiedRouteResult>;

export interface FlaUnifiedImportReceipt {
  selectedCount: number;
  items: FlaUnifiedImportResultItem[];
  counts: {
    imported: number;
    duplicate: number;
    failed: number;
    notAttempted: number;
    importedAssets: number;
    duplicateAssets: number;
  };
  partial: boolean;
  requiresRecovery?: boolean;
  cancelled: boolean;
  warnings: string[];
  snapshot: EditorProjectSnapshot;
}

export function flaUnifiedCandidateSelectionKey(candidate: FlaWorkbenchCandidate): string {
  const operationBinding = candidate.kind === 'sequence'
    ? candidate.preview.requestId ?? ''
    : candidate.kind === 'snapshot' && !candidate.discovered
      ? candidate.preview.bindingKey
      : '';
  return JSON.stringify([candidate.kind, candidate.identityKey, operationBinding]);
}

export function describeFlaUnifiedCandidate(candidate: FlaWorkbenchCandidate): FlaUnifiedImportItem {
  return {
    key: flaUnifiedCandidateSelectionKey(candidate),
    kind: candidate.kind,
    identityKey: candidate.identityKey,
    label: candidate.displayLabel,
    ...(candidate.kind === 'snapshot' && candidate.discovered && candidate.preview.sha256
      ? { observedSha256: candidate.preview.sha256 } : {}),
  };
}

export async function runFlaUnifiedImport(input: {
  items: readonly FlaUnifiedImportItem[];
  snapshot: EditorProjectSnapshot;
  runners: Partial<Record<FlaWorkbenchCandidateKind, FlaUnifiedImportRunner>>;
  shouldCancel: () => boolean;
  onStopActionAvailabilityChange?: (available: boolean) => void;
}): Promise<FlaUnifiedImportReceipt> {
  const { items, runners, shouldCancel, onStopActionAvailabilityChange } = input;
  const resultsByKey = new Map<string, FlaUnifiedImportResultItem>();
  const warnings: string[] = [];
  const routeOrder = [...new Set(items.map((item) => item.kind))];
  const routeOperationCount = (kind: FlaWorkbenchCandidateKind): number => {
    const routeItems = items.filter((item) => item.kind === kind);
    if (routeItems.length === 0) return 0;
    // Snapshot candidates commit one at a time; raster selections commit as
    // one atomic batch and a sequence candidate is one transaction.
    return kind === 'snapshot' ? routeItems.length : 1;
  };
  let remainingOperations = routeOrder.reduce((total, kind) => total + routeOperationCount(kind), 0);
  let lastReportedStopAvailability: boolean | null = null;
  const updateStopAvailability = (): void => {
    const available = remainingOperations > 1;
    if (available === lastReportedStopAvailability) return;
    lastReportedStopAvailability = available;
    onStopActionAvailabilityChange?.(available);
  };
  updateStopAvailability();
  let snapshot = input.snapshot;
  let stopFollowingRoutes = false;
  let cancelled = false;
  let requiresRecovery = false;

  for (const kind of routeOrder) {
    const routeItems = items.filter((item) => item.kind === kind);
    if (routeItems.length === 0) continue;

    const cancellationRequested = shouldCancel();
    if (stopFollowingRoutes || cancellationRequested) {
      cancelled ||= cancellationRequested;
      for (const item of routeItems) {
        resultsByKey.set(item.key, {
          ...item,
          status: 'not-attempted',
          message: cancelled ? '已取消后续导入，此项未尝试。' : '前一项未能完成，后续项目未尝试。',
        });
      }
      remainingOperations = 0;
      updateStopAvailability();
      continue;
    }

    const runner = runners[kind];
    if (!runner) {
      for (const item of routeItems) {
        resultsByKey.set(item.key, {
          ...item,
          status: 'failed',
          message: '当前候选没有可用的安全导入路由。',
        });
      }
      warnings.push(`${kind} 候选没有注册安全导入路由；已停止后续操作。`);
      stopFollowingRoutes = true;
      remainingOperations = 0;
      updateStopAvailability();
      continue;
    }

    const currentRouteOperationCount = routeOperationCount(kind);
    let completedRouteOperations = 0;
    const reportCompletedRouteOperations = (completedCount: number): void => {
      const boundedCount = Math.max(
        completedRouteOperations,
        Math.min(currentRouteOperationCount, Math.trunc(completedCount)),
      );
      remainingOperations = Math.max(0, remainingOperations - (boundedCount - completedRouteOperations));
      completedRouteOperations = boundedCount;
      updateStopAvailability();
    };

    let routeResult: FlaUnifiedRouteResult;
    try {
      routeResult = await runner(routeItems, snapshot, shouldCancel, reportCompletedRouteOperations);
    } catch (error) {
      const message = error instanceof Error
        ? `导入结果无法确认：${error.message}`
        : '导入结果无法确认；请检查素材库后再处理。';
      for (const item of routeItems) {
        resultsByKey.set(item.key, { ...item, status: 'failed', message });
      }
      requiresRecovery = true;
      warnings.push('导入路由异常结束；为避免重复写入，已停止后续项目。');
      stopFollowingRoutes = true;
      remainingOperations = 0;
      updateStopAvailability();
      continue;
    }

    reportCompletedRouteOperations(currentRouteOperationCount);

    snapshot = routeResult.snapshot;
    warnings.push(...(routeResult.warnings ?? []));
    cancelled ||= routeResult.cancelled === true;
    requiresRecovery ||= routeResult.requiresRecovery === true;
    const requestedKeys = new Set(routeItems.map((item) => item.key));
    for (const result of routeResult.items) {
      if (!requestedKeys.has(result.key)) {
        warnings.push('导入路由返回了不属于本次选择的结果；该结果未计入回执。');
        continue;
      }
      resultsByKey.set(result.key, result);
    }

    for (const item of routeItems) {
      if (resultsByKey.has(item.key)) continue;
      resultsByKey.set(item.key, {
        ...item,
        status: 'failed',
        message: '导入路由没有返回此项的结果；请检查素材库后再处理。',
      });
      requiresRecovery = true;
      warnings.push('至少一个已选择候选缺少结果回执；已停止后续项目。');
    }

    if (routeResult.stopFollowingRoutes || routeResult.cancelled || requiresRecovery) {
      stopFollowingRoutes = true;
      remainingOperations = 0;
      updateStopAvailability();
    }
  }

  const results = items.map((item) => resultsByKey.get(item.key) ?? {
    ...item,
    status: 'not-attempted' as const,
    message: '前一项未能完成，后续项目未尝试。',
  });
  const counts = {
    imported: results.filter((item) => item.status === 'imported').length,
    duplicate: results.filter((item) => item.status === 'duplicate').length,
    failed: results.filter((item) => item.status === 'failed').length,
    notAttempted: results.filter((item) => item.status === 'not-attempted').length,
    importedAssets: results.reduce((total, item) => total + (item.importedAssetCount ?? (item.status === 'imported' ? 1 : 0)), 0),
    duplicateAssets: results.reduce((total, item) => total + (item.duplicateAssetCount ?? (item.status === 'duplicate' ? 1 : 0)), 0),
  };
  const partial = counts.failed > 0 || counts.notAttempted > 0 || warnings.length > 0;

  return {
    selectedCount: items.length,
    items: results,
    counts,
    partial,
    cancelled,
    ...(requiresRecovery ? { requiresRecovery: true } : {}),
    warnings,
    snapshot,
  };
}
