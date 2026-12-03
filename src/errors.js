export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
    this.code = 'CONFIG';
  }
}

export class PermanentError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'PermanentError';
    this.retryable = false;
  }
}

export class TransientError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'TransientError';
    this.retryable = true;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function isRetryable(error) {
  if (!error) return true;
  if (typeof error.retryable === 'boolean') return error.retryable;
  if (typeof error.status === 'number') {
    return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
  }
  // Unknown failures (DNS, connection reset, timeouts) are worth retrying.
  return true;
}
