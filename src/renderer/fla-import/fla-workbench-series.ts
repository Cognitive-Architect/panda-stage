export type FlaSeriesResult = {
  label: string;
  status: 'imported' | 'duplicate' | 'failed' | 'not-attempted';
  message?: string;
  recovery?: boolean;
};

export async function runFlaWorkbenchSeries<T>(
  selection: readonly T[],
  label: (item: T) => string,
  apply: (item: T) => Promise<Omit<FlaSeriesResult, 'label'>>,
): Promise<FlaSeriesResult[]> {
  const receipt: FlaSeriesResult[] = [];
  let halted = false;
  for (const item of selection) {
    if (halted) {
      receipt.push({ label: label(item), status: 'not-attempted', message: '上一项需要恢复，未继续导入。' });
      continue;
    }
    try {
      const result = await apply(item);
      receipt.push({ label: label(item), ...result });
      halted = result.recovery === true;
    } catch (error) {
      receipt.push({ label: label(item), status: 'failed', recovery: true,
        message: error instanceof Error ? error.message : '导入结果无法确认。' });
      halted = true;
    }
  }
  return receipt;
}

export function describeFlaSeriesStatus(status: FlaSeriesResult['status']): string {
  switch (status) {
    case 'imported': return '已导入';
    case 'duplicate': return '已复用';
    case 'failed': return '失败';
    case 'not-attempted': return '未尝试';
  }
}
