import { ConfigError, isRetryable } from './errors.js';
import { loadPosts } from './posts.js';
import { acquireLock, getRecord, loadState, saveState, writeStatus } from './state.js';
import { platforms as defaultAdapters } from './platforms/index.js';
import { truncate } from './util.js';

const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;

export async function runDue({
  config,
  env,
  logger,
  now = new Date(),
  dryRun = false,
  onlyId = null,
  onlyPlatform = null,
  resend = false,
  adapters = defaultAdapters,
  persistEnv = async () => {},
}) {
  const result = {
    lockHeld: false,
    due: [],
    published: [],
    failed: [],
    skipped: [],
    waiting: [],
    previews: [],
  };

  if (onlyPlatform && !adapters[onlyPlatform]) {
    throw new ConfigError(`unknown platform "${onlyPlatform}" (use x, bluesky, linkedin, or reddit)`);
  }

  const startedAt = new Date();
  let release = async () => {};
  if (!dryRun) {
    release = await acquireLock(config.stateDir);
    if (!release) {
      result.lockHeld = true;
      logger.warn('Another crosspost run is in progress; skipping this tick.');
      return result;
    }
  }

  try {
    const state = await loadState(config.stateDir);
    if (!dryRun) markInterruptedSends(state, now, logger);

    const posts = await loadPosts(config.postsDir, { defaultPlatforms: config.defaultPlatforms });
    if (onlyId && !posts.some((post) => post.id === onlyId)) {
      throw new ConfigError(`no post with id "${onlyId}" in ${config.postsDir}`);
    }

    const due = onlyId
      ? posts.filter((post) => post.id === onlyId)
      : posts.filter(
          (post) =>
            post.publishAt &&
            post.publishAt.getTime() <= now.getTime() &&
            post.platforms.some(
              (platformId) =>
                (state.posts[post.id]?.platforms?.[platformId]?.status ?? 'pending') !== 'sent',
            ),
        );
    result.due = due.map((post) => post.id);

    for (const post of due) {
      if (!post.platforms.length) {
        logger.warn(`${post.id}: no platforms selected; skipping`);
        continue;
      }
      if (onlyPlatform && !post.platforms.includes(onlyPlatform)) {
        logger.warn(`${post.id}: does not enable ${onlyPlatform}; skipping`);
        continue;
      }

      for (const platformId of post.platforms) {
        if (onlyPlatform && platformId !== onlyPlatform) continue;
        const adapter = adapters[platformId];
        const record = getRecord(state, post.id, platformId);
        const label = `${post.id} → ${adapter.name}`;

        if (record.status === 'sent' && !resend) {
          result.skipped.push({ post: post.id, platform: platformId, reason: 'already sent' });
          continue;
        }
        if (record.status === 'unknown' && !(onlyId && resend)) {
          result.skipped.push({
            post: post.id,
            platform: platformId,
            reason: 'previous send outcome is unknown; verify on the network, then `retry --resend`',
          });
          continue;
        }
        if (record.status === 'failed' && record.error_kind !== 'validation' && !onlyId) {
          result.skipped.push({
            post: post.id,
            platform: platformId,
            reason: 'failed permanently; fix the issue and run `retry`',
          });
          continue;
        }
        if (record.next_attempt_at && !onlyId && Date.parse(record.next_attempt_at) > now.getTime()) {
          result.skipped.push({
            post: post.id,
            platform: platformId,
            reason: `retry at ${record.next_attempt_at}`,
          });
          continue;
        }

        const errors = adapter.validate(post.content, post, env);
        if (errors.length) {
          const message = `invalid: ${errors.join('; ')}`;
          if (!dryRun) {
            record.status = 'failed';
            record.error_kind = 'validation';
            record.last_error = message;
            record.updated_at = new Date().toISOString();
          }
          result.failed.push({ post: post.id, platform: platformId, error: message, kind: 'validation' });
          logger.warn(`${label}: ${message}`);
          continue;
        }
        if (record.status === 'failed' && record.error_kind === 'validation') {
          record.status = 'pending';
          delete record.last_error;
          delete record.error_kind;
        }

        const absent = adapter.missing(env);
        if (dryRun) {
          result.previews.push({
            post: post.id,
            platform: platformId,
            text: previewText(platformId, post.content),
          });
          if (absent.length) {
            result.waiting.push({ post: post.id, platform: platformId, missing: absent });
            logger.warn(`${label}: waiting for ${absent.join(', ')}`);
          }
          continue;
        }
        if (absent.length) {
          record.waiting_for = absent;
          record.updated_at = new Date().toISOString();
          result.waiting.push({ post: post.id, platform: platformId, missing: absent });
          logger.warn(`${label}: waiting for ${absent.join(', ')}`);
          continue;
        }
        if (record.waiting_for) delete record.waiting_for;

        record.status = 'sending';
        record.updated_at = new Date().toISOString();
        await saveState(config.stateDir, state);

        try {
          const sent = await adapter.publish({
            content: post.content,
            post,
            env,
            logger,
            persistEnv,
          });
          record.status = 'sent';
          record.remote_id = sent.id || null;
          record.url = sent.url || null;
          record.sent_at = new Date().toISOString();
          record.updated_at = record.sent_at;
          record.attempts = (record.attempts || 0) + 1;
          delete record.last_error;
          delete record.error_kind;
          delete record.next_attempt_at;
          delete record.waiting_for;
          result.published.push({ post: post.id, platform: platformId, url: record.url });
          logger.info(`Published ${label}${record.url ? `: ${record.url}` : ''}`);
        } catch (error) {
          const attempts = (record.attempts || 0) + 1;
          const retryable = isRetryable(error) && attempts < config.maxAttempts;
          record.attempts = attempts;
          record.updated_at = new Date().toISOString();
          record.last_error = truncate(error?.message || String(error), 1000);
          record.error_kind = retryable ? 'transient' : 'permanent';
          if (retryable) {
            record.status = 'pending';
            record.next_attempt_at = new Date(
              now.getTime() + retryDelay(attempts, error, config),
            ).toISOString();
          } else {
            record.status = 'failed';
            delete record.next_attempt_at;
          }
          result.failed.push({
            post: post.id,
            platform: platformId,
            error: record.last_error,
            kind: record.error_kind,
          });
          logger.warn(`Failed ${label}: ${record.last_error}`);
        }

        await saveState(config.stateDir, state);
      }
    }

    if (!dryRun) {
      await saveState(config.stateDir, state);
      await writeStatus(config.stateDir, {
        lastRunAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        dryRun: false,
        due: result.due.length,
        published: result.published.length,
        failed: result.failed.length,
        waiting: result.waiting.length,
        skipped: result.skipped.length,
        publishedItems: result.published,
        failures: result.failed.slice(0, 20),
      });
    }

    return result;
  } finally {
    await release();
  }
}

function markInterruptedSends(state, now, logger) {
  // We hold the run lock, so any record still marked "sending" belongs to a
  // process that died. We cannot know whether the network call landed, so the
  // only safe state is "unknown": do not retry automatically.
  for (const [postId, entry] of Object.entries(state.posts)) {
    for (const [platformId, record] of Object.entries(entry.platforms || {})) {
      if (record.status !== 'sending') continue;
      record.status = 'unknown';
      record.error_kind = 'unknown';
      record.last_error =
        'The runner stopped while sending. Verify the post on the network before resending.';
      record.updated_at = now.toISOString();
      logger.warn(
        `${postId} → ${platformId}: previous send was interrupted; marked unknown to avoid a duplicate.`,
      );
    }
  }
}

function retryDelay(attempts, error, config) {
  const list = config.backoffMinutes;
  const index = Math.min(attempts - 1, list.length - 1);
  let minutes = list[index] || 5;
  if (attempts > list.length) minutes = list.at(-1) * 2 ** (attempts - list.length);
  const backoff = minutes * 60_000;
  const hint = Number(error?.retryAfterMs) || 0;
  return Math.min(Math.max(backoff, hint), MAX_RETRY_DELAY_MS);
}

export function previewText(platform, content) {
  if (platform === 'reddit') {
    const reddit = content.reddit;
    const body = reddit.kind === 'link' ? reddit.url : reddit.body;
    return `r/${reddit.subreddit || '?'} — ${reddit.title}\n\n${body}`;
  }
  return content[platform] ?? '';
}
