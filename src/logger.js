import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function createLogger({ logFile, quiet = false } = {}) {
  const emit = (level, message) => {
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
    if (!quiet || level !== 'info') {
      const sink = level === 'error' ? console.error : console.log;
      sink(line);
    }
    if (logFile) {
      try {
        mkdirSync(dirname(logFile), { recursive: true });
        appendFileSync(logFile, `${line}\n`);
      } catch {
        // logging must never take the runner down
      }
    }
  };

  return {
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    error: (message) => emit('error', message),
    debug: (message) => {
      if (quiet) return;
      emit('debug', message);
    },
  };
}
