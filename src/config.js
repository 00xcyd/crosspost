import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_PLATFORMS } from './posts.js';
import { ConfigError } from './errors.js';
import { parseList } from './util.js';

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PLATFORM_ALIASES = { twitter: 'x', bsky: 'bluesky', li: 'linkedin' };

export function loadConfig({ projectRoot = PROJECT_ROOT, env = process.env } = {}) {
  const root = resolve(projectRoot);
  const stateDir = resolve(env.CROSSPOST_STATE_DIR || join(root, 'state'));
  const postsDir = resolve(env.CROSSPOST_POSTS_DIR || join(root, 'posts'));
  const logsDir = resolve(env.CROSSPOST_LOGS_DIR || join(root, 'logs'));
  const envFile = resolve(env.CROSSPOST_ENV_FILE || join(root, '.env'));

  return {
    root,
    envFile,
    postsDir,
    stateDir,
    logsDir,
    logFile: join(logsDir, 'crosspost.log'),
    intervalSeconds: positiveInt(env.CROSSPOST_INTERVAL_SECONDS, 300),
    maxAttempts: positiveInt(env.CROSSPOST_MAX_ATTEMPTS, 5),
    backoffMinutes: parseBackoff(env.CROSSPOST_BACKOFF_MINUTES),
    dryRunDefault: /^(1|true|yes)$/i.test(String(env.CROSSPOST_DRY_RUN ?? '')),
    defaultPlatforms: parseDefaultPlatforms(env.CROSSPOST_DEFAULT_PLATFORMS),
  };
}

function parseDefaultPlatforms(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [...ALL_PLATFORMS];
  const platforms = [...new Set(parseList(text).map((value) => PLATFORM_ALIASES[value] ?? value))];
  for (const platform of platforms) {
    if (!ALL_PLATFORMS.includes(platform)) {
      throw new ConfigError(
        `CROSSPOST_DEFAULT_PLATFORMS contains "${platform}" (use ${ALL_PLATFORMS.join(', ')})`,
      );
    }
  }
  return platforms;
}

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBackoff(value) {
  const parsed = String(value ?? '')
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((part) => Number.isFinite(part) && part > 0);
  return parsed.length ? parsed : [5, 15, 60, 180];
}
