export class AppError extends Error {
  constructor(status, code, message, details = {}, options = {}) {
    super(message, options);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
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
