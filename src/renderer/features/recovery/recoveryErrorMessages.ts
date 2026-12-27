import type { RecoveryError, RecoveryErrorCode } from '../../../shared/recovery-api';

export interface FormattedRecoveryError {
  code?: RecoveryErrorCode;
  message: string;
  details?: string;
}

export const STALE_RECOVERY_MESSAGE = '正式工程已有更新，不能用旧快照直接覆盖。忽略会保留快照。';

const RECOVERY_ERROR_MESSAGES: Readonly<Record<RecoveryErrorCode, string>> = {
  RECOVERY_NOT_FOUND:
    '未找到该恢复快照，可能已被清理或移动。可重新检测或关闭此提示，当前工程未受影响。',
  RECOVERY_READ_FAILED:
    '无法读取该恢复快照，请检查文件权限或磁盘状态后重试、重新检测或关闭此提示。',
  RECOVERY_INVALID:
    '该恢复快照的 JSON 内容已损坏，无法恢复。原文件未删除，当前工程未受影响。',
  RECOVERY_SCHEMA_INVALID:
    '该恢复快照的数据结构不完整或格式无效，无法恢复。原文件未删除，当前工程未受影响。',
  RECOVERY_UNSUPPORTED_VERSION:
    '该恢复快照的版本与当前 Panda Stage 不兼容，无法恢复。当前工程未受影响。',
  RECOVERY_STALE: STALE_RECOVERY_MESSAGE,
  RECOVERY_CONTEXT_CHANGED:
    '恢复进行期间工程或恢复候选已变化，本次恢复已取消，未覆盖当前内容。请确认后重试。',
  RECOVERY_PROJECT_MISMATCH:
    '该恢复快照不属于当前打开的工程，已阻止恢复以保护当前内容。',
  RECOVERY_FORMAL_PROJECT_FAILED:
    '正式工程文件（project.json）读取或校验失败，已保留原文件且未执行恢复。',
  RECOVERY_WRITE_FAILED:
    '自动保存写入恢复快照失败，请检查磁盘空间或权限，并及时手动保存工程。',
  RECOVERY_CLEANUP_FAILED:
    '清理恢复快照失败，当前工程数据未受影响。',
};

function isRecoveryError(value: unknown): value is RecoveryError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'string' &&
    value.code in RECOVERY_ERROR_MESSAGES &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

export function formatRecoveryError(
  error: RecoveryError | unknown,
  fallbackMessage = '恢复失败。',
): FormattedRecoveryError {
  if (isRecoveryError(error)) {
    const details = error.details ?? error.message;
    return {
      code: error.code,
      message: RECOVERY_ERROR_MESSAGES[error.code],
      ...(details ? { details } : {}),
    };
  }
  if (error instanceof Error && error.message.trim()) {
    return {
      message: fallbackMessage,
      details: error.message.trim(),
    };
  }
  return { message: fallbackMessage };
}
