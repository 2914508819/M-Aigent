export class AppError extends Error {
  constructor(status, code, message, details = {}, options = {}) {
    super(message, options);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Parse an HTTP Retry-After value (delay-seconds or HTTP-date) into
 * seconds from now. Returns null when absent/unparseable. Used by the
 * 3.5.7 stream-retry rule: retry-after over 10s means do not retry.
 */
export function parseRetryAfterSec(value, nowMs = Date.now()) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, (at - nowMs) / 1000);
}

export function operationError(error, operationId, operationStatus) {
  const failure =
    error instanceof AppError
      ? error
      : new AppError(
          500,
          'DIRECTORY_CREATE_FAILED',
          '项目目录创建失败，请检查目录权限和磁盘状态。',
          {},
          { cause: error },
        );
  return new AppError(
    failure.status,
    failure.code,
    failure.message,
    { ...failure.details, operationId, operationStatus },
    { cause: failure },
  );
}
