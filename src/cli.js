#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, PROJECT_ROOT } from './config.js';
import { loadEnvFile, saveEnvValues } from './env.js';
import { createLogger } from './logger.js';
import { loadPosts, parsePost, postSummary } from './posts.js';
import { formatWhen, localTimeZone, relativeWhen } from './time.js';
import { loadState, postStatuses, readStatus, saveState } from './state.js';
import { platforms, platformOrder } from './platforms/index.js';
import { runDue } from './publish.js';
import { authLinkedIn, authReddit, authX } from './auth.js';
import {
  installLaunchd,
  launchdLoaded,
  resolveNodePath,
  uninstallLaunchd,
} from './launchd.js';
import { slugify, truncate } from './util.js';
import { ConfigError } from './errors.js';

const VERSION = '1.0.0';
const SHORT = { x: 'x', bluesky: 'bsky', linkedin: 'li', reddit: 'rd' };
const MARK = { sent: '✓', failed: '✗', unknown: '?', pending: '·', sending: '»' };

const USAGE = `crosspost ${VERSION} — queue-based posting to X, Bluesky, LinkedIn, and Reddit

Usage:
  crosspost new [slug]              create a draft in posts/
  crosspost list                    show the queue and delivery state
  crosspost show <id>               print the resolved text for every network
  crosspost validate [file]         check lengths and required fields
  crosspost check [--live]          show credential status; --live tests each API
  crosspost run [--dry-run]         publish everything that is due
  crosspost run --id <id>           publish one post now, ignoring its schedule
  crosspost retry <id> [--platform] clear a failure and retry
  crosspost auth linkedin           OAuth helper, saves tokens to .env
  crosspost auth x                  OAuth 2.0 PKCE helper, saves tokens to .env
  crosspost auth reddit             OAuth helper for 2FA-friendly Reddit posting
  crosspost install                 install the launchd schedule
  crosspost uninstall               remove the launchd schedule
  crosspost status                  scheduler + last-run summary

Options:
  --dry-run        preview without sending or changing state
  --id <id>        target one post
  --platform <p>   x, bluesky, linkedin, or reddit
  --resend         allow re-sending an already-sent post (needs --id)
  --live           make network calls in \`check\`
  --quiet          only warnings and errors (used by launchd)

Quick start:
  cp .env.example .env && chmod 600 .env    # then fill in credentials
  node src/cli.js check --live
  node src/cli.js new launch
  # edit posts/<date>-launch.md, set publish_at
  node src/cli.js run --dry-run
  node src/cli.js install

Times without a timezone are local Mac time (${localTimeZone()}).
`;

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean', default: false },
      id: { type: 'string' },
      platform: { type: 'string' },
      quiet: { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      resend: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', default: false },
      name: { type: 'string' },
      node: { type: 'string' },
    },
  });

  const [command = 'help', ...args] = positionals;

  if (values.help || command === 'help') {
    console.log(USAGE);
    return;
  }
  if (values.version || command === 'version') {
    console.log(VERSION);
    return;
  }

  const fileEnv = await loadEnvFile(join(PROJECT_ROOT, '.env'));
  const env = { ...fileEnv, ...process.env };
  const config = loadConfig({ projectRoot: PROJECT_ROOT, env });
  const logger = createLogger({ logFile: config.logFile, quiet: values.quiet });
  const persistEnv = async (updates) => {
    await saveEnvValues(config.envFile, updates);
    Object.assign(env, updates);
  };

  switch (command) {
    case 'new':
      await commandNew({ args, values, config });
      break;
    case 'list':
      await commandList({ config });
      break;
    case 'show':
      await commandShow({ args, config, env });
      break;
    case 'validate':
      await commandValidate({ args, config, env, logger });
      break;
    case 'check':
      await commandCheck({ values, config, env, logger, persistEnv });
      break;
    case 'run':
      await commandRun({ values, config, env, logger, persistEnv });
      break;
    case 'retry':
      await commandRetry({ args, values, config });
      break;
    case 'auth':
      await commandAuth({ args, env, logger, persistEnv });
      break;
    case 'install':
      await commandInstall({ values, config, logger });
      break;
    case 'uninstall':
      await commandUninstall({ config, logger });
      break;
    case 'status':
      await commandStatus({ config });
      break;
    default:
      console.error(`Unknown command "${command}".\n`);
      console.log(USAGE);
      process.exitCode = 2;
  }
}

async function commandNew({ args, values, config }) {
  const slug = slugify(args[0] || values.name || 'post');
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const id = `${day}-${slug}`;
  const target = join(config.postsDir, `${id}.md`);
  const wantsReddit = config.defaultPlatforms.includes('reddit');
  const redditFields = wantsReddit ? 'reddit_subreddit:\nreddit_title:\n' : '';
  const template = `---
id: ${id}
publish_at:
platforms: ${config.defaultPlatforms.join(',')}
${redditFields}---

`;
  await mkdir(config.postsDir, { recursive: true });
  try {
    await writeFile(target, template, { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new ConfigError(`${target} already exists`);
    throw error;
  }

  console.log(`Created ${target}`);
  console.log('');
  let step = 1;
  console.log('Next:');
  console.log(`  ${step++}. Write the default post body.`);
  console.log(`  ${step++}. Set publish_at (for example: 2026-11-26 09:00). Leave it blank for a draft.`);
  if (wantsReddit) {
    console.log(`  ${step++}. Fill reddit_subreddit and reddit_title.`);
  }
  console.log(
    `  ${step++}. Optional per-network sections: ${config.defaultPlatforms.map((platform) => `[${platform}]`).join(' ') || '(none)'}`,
  );
  console.log(`  ${step++}. Run: node src/cli.js validate ${id}`);
}

async function commandList({ config }) {
  const posts = await loadPosts(config.postsDir, { defaultPlatforms: config.defaultPlatforms });
  const state = await loadState(config.stateDir);
  console.log(`Times are local (${localTimeZone()}).`);
  console.log('');
  if (!posts.length) {
    console.log(`No posts yet. Create one with: node src/cli.js new launch`);
    return;
  }

  console.log(
    `${'STATUS'.padEnd(15)}${'DUE'.padEnd(18)}${'ID'.padEnd(32)}${'NETWORKS'.padEnd(22)}SUMMARY`,
  );
  console.log('─'.repeat(110));
  const now = new Date();
  for (const post of posts) {
    const statuses = postStatuses(state, post);
    const status = summarizeStatus(post, statuses, now);
    const portraits = statuses
      .map((entry) => `${SHORT[entry.platform] || entry.platform}${entry.waiting_for?.length ? '…' : MARK[entry.status] || '·'}`)
      .join(' ');
    console.log(
      `${status.padEnd(15)}${(post.publishAt ? formatWhen(post.publishAt) : 'draft').padEnd(18)}${post.id.padEnd(32)}${portraits.padEnd(22)}${truncate(postSummary(post), 55)}`,
    );
  }
  const counts = {};
  for (const entry of Object.values(state.posts)) {
    for (const record of Object.values(entry.platforms || {})) {
      counts[record.status] = (counts[record.status] || 0) + 1;
    }
  }
  if (Object.keys(counts).length) {
    console.log('');
    console.log(
      Object.entries(counts)
        .map(([key, value]) => `${key}: ${value}`)
        .join(' · '),
    );
  }
}

function summarizeStatus(post, statuses, now) {
  if (!post.publishAt) return 'draft';
  if (!statuses.length) return 'no platforms';
  const total = statuses.length;
  const sent = statuses.filter((entry) => entry.status === 'sent').length;
  const failed = statuses.filter((entry) => entry.status === 'failed').length;
  const unknown = statuses.filter((entry) => entry.status === 'unknown').length;
  const waiting = statuses.filter((entry) => entry.waiting_for?.length).length;
  if (sent === total) return 'sent';
  if (unknown) return 'unknown';
  if (failed) return `failed ${failed}/${total}`;
  if (waiting) return `creds ${waiting}/${total}`;
  if (post.publishAt <= now) return sent ? `partial ${sent}/${total}` : 'due';
  return 'scheduled';
}

function statusDetail(record) {
  if (!record || !record.status) return 'pending';
  const parts = [record.status];
  if (record.attempts) parts.push(`${record.attempts} attempt${record.attempts === 1 ? '' : 's'}`);
  if (record.sent_at) parts.push(`sent ${formatWhen(new Date(record.sent_at))}`);
  if (record.waiting_for?.length) parts.push(`waiting for ${record.waiting_for.join(', ')}`);
  if (record.last_error) parts.push(record.last_error);
  return parts.join(' · ');
}

async function commandShow({ args, config, env }) {
  const id = args[0];
  if (!id) throw new ConfigError('show needs a post id (see `crosspost list`)');
  const posts = await loadPosts(config.postsDir, { defaultPlatforms: config.defaultPlatforms });
  const post = posts.find((candidate) => candidate.id === id);
  if (!post) throw new ConfigError(`no post with id "${id}"`);
  const state = await loadState(config.stateDir);

  console.log(`Post:      ${post.id}`);
  console.log(`File:      ${join(config.postsDir, post.file)}`);
  console.log(`Due:       ${formatWhen(post.publishAt)} (${relativeWhen(post.publishAt)})`);
  console.log(`Platforms: ${post.platforms.join(', ')}`);

  for (const platformId of post.platforms) {
    const adapter = platforms[platformId];
    const record = state.posts[post.id]?.platforms?.[platformId];
    const errors = adapter.validate(post.content, post, env);
    const metrics = metricsFor(platformId, post.content);
    console.log('');
    console.log(`── ${adapter.name} ${'─'.repeat(Math.max(0, 50 - adapter.name.length))}`);
    console.log(`Status: ${statusDetail(record)}${metrics ? ` · ${metrics}` : ''}`);
    if (record?.url) console.log(`URL:    ${record.url}`);
    if (errors.length) console.log(`Invalid: ${errors.join('; ')}`);

    if (platformId === 'reddit') {
      console.log(`Title:  ${post.content.reddit.title}`);
      console.log(`Sub:    r/${post.content.reddit.subreddit || '?'} (${post.content.reddit.kind})`);
      if (post.content.reddit.kind === 'link') console.log(`URL:    ${post.content.reddit.url}`);
      console.log('');
      console.log(indent(post.content.reddit.body || '(empty body)', '  '));
    } else {
      console.log('');
      console.log(indent(post.content[platformId] || '(empty)', '  '));
    }
  }
}

function metricsFor(platformId, content) {
  if (platformId === 'x') return `${platforms.x.twitterLength(content.x)} weighted chars`;
  if (platformId === 'bluesky') return `${platforms.bluesky.graphemeLength(content.bluesky)} graphemes`;
  if (platformId === 'linkedin') return `${[...content.linkedin].length} chars`;
  return '';
}

async function commandValidate({ args, config, env, logger }) {
  let posts;
  if (args[0]) {
    const path = resolve(args[0]);
    posts = [parsePost(await readFile(path, 'utf8'), basename(path), { defaultPlatforms: config.defaultPlatforms })];
  } else {
    posts = await loadPosts(config.postsDir, { defaultPlatforms: config.defaultPlatforms });
  }

  if (!posts.length) {
    console.log('No posts to validate.');
    return;
  }

  let errors = 0;
  for (const post of posts) {
    console.log(`${post.id} (${post.publishAt ? formatWhen(post.publishAt) : 'draft'})`);
    if (!post.publishAt) console.log('  note: draft — set publish_at to schedule it');
    if (!post.platforms.length) console.log('  ! no platforms selected');
    for (const platformId of post.platforms) {
      const adapter = platforms[platformId];
      const platformErrors = adapter.validate(post.content, post, env);
      const absent = adapter.missing(env);
      if (platformErrors.length) {
        errors += platformErrors.length;
        console.log(`  ✗ ${adapter.name}: ${platformErrors.join('; ')}`);
      } else {
        console.log(`  ✓ ${adapter.name}`);
      }
      if (absent.length) console.log(`    ! not configured: ${absent.join(', ')}`);
    }
    console.log('');
  }

  if (errors) {
    logger.error(`${errors} validation error${errors === 1 ? '' : 's'}`);
    process.exitCode = 1;
  } else {
    console.log('All enabled networks pass validation.');
  }
}

async function commandCheck({ values, config, env, logger, persistEnv }) {
  console.log(`Credential check${values.live ? ' (live)' : ''}`);
  console.log(`Default platforms: ${config.defaultPlatforms.join(', ') || 'none'}`);
  console.log('');
  let failures = 0;
  let configured = 0;

  for (const platformId of platformOrder) {
    const adapter = platforms[platformId];
    const absent = adapter.missing(env);
    if (absent.length) {
      console.log(`${adapter.name.padEnd(9)} missing   ${absent.join(', ')}`);
      continue;
    }
    configured += 1;
    if (!values.live) {
      console.log(`${adapter.name.padEnd(9)} configured`);
      continue;
    }
    try {
      const info = await adapter.check({ env, persistEnv, logger });
      console.log(
        `${adapter.name.padEnd(9)} ok        ${info.account}${info.detail ? ` (${info.detail})` : ''}`,
      );
    } catch (error) {
      failures += 1;
      console.log(`${adapter.name.padEnd(9)} failed    ${error.message}`);
    }
  }

  console.log('');
  if (!configured) {
    console.log('No networks are configured yet. Fill in .env (template: .env.example).');
  } else if (!values.live) {
    console.log('Run with --live to verify the credentials against each network.');
  }

  if (env.X_API_KEY && !env.X_USER_ACCESS_TOKEN) {
    console.log('note: X OAuth 1.0a retires on 31 Jan 2027. Run `crosspost auth x` before then.');
  }
  if (!env.REDDIT_REFRESH_TOKEN && env.REDDIT_USERNAME) {
    console.log('note: Reddit is using the password grant. If 2FA is enabled, run `crosspost auth reddit`.');
  }
  const excluded = platformOrder.filter((platformId) => !config.defaultPlatforms.includes(platformId));
  if (excluded.length) {
    console.log(
      `note: not in the default set: ${excluded.map((platformId) => platforms[platformId].name).join(', ')}. ` +
        `New posts will not call ${excluded.length === 1 ? 'it' : 'them'} unless you add the platform to the post.`,
    );
  }
  const linkedinDays = daysUntil(env.LINKEDIN_TOKEN_EXPIRES_AT);
  if (linkedinDays !== null && linkedinDays < 14) {
    console.log(
      `note: LinkedIn token expires in ${Math.max(0, Math.floor(linkedinDays))} day(s). ` +
        (env.LINKEDIN_REFRESH_TOKEN
          ? 'It will refresh automatically.'
          : 'Run `crosspost auth linkedin` to renew it.'),
    );
  }
  if (failures) process.exitCode = 1;
}

function daysUntil(raw) {
  if (!raw) return null;
  const numeric = Number(raw);
  const ms = Number.isFinite(numeric) && numeric > 0
    ? numeric > 10_000_000_000
      ? numeric
      : numeric * 1000
    : Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  return (ms - Date.now()) / 86_400_000;
}

async function commandRun({ values, config, env, logger, persistEnv }) {
  if (values.resend && !values.id) {
    throw new ConfigError('--resend requires --id; refusing to re-send the whole queue');
  }
  if (values.platform && !platformOrder.includes(values.platform)) {
    throw new ConfigError(`unknown platform "${values.platform}"`);
  }

  const dryRun = values['dry-run'] || config.dryRunDefault;
  const result = await runDue({
    config,
    env,
    logger,
    dryRun,
    onlyId: values.id || null,
    onlyPlatform: values.platform || null,
    resend: values.resend,
    persistEnv,
  });

  if (dryRun) {
    console.log(`Dry run — ${result.due.length} post(s) due, nothing sent.`);
    if (!result.due.length) {
      console.log('No posts are due. Use --id <id> to preview a draft or future post.');
      return;
    }
    for (const preview of result.previews) {
      console.log('');
      console.log(`${preview.post} → ${platforms[preview.platform].name}`);
      console.log(indent(preview.text, '  '));
    }
    for (const entry of result.waiting) {
      console.log('');
      console.log(`${entry.post} → ${platforms[entry.platform].name}: waiting for ${entry.missing.join(', ')}`);
    }
    for (const entry of result.failed) {
      console.log('');
      console.log(`${entry.post} → ${platforms[entry.platform].name}: ${entry.error}`);
    }
    console.log('');
    console.log(
      `Would send: ${result.previews.length} · waiting: ${result.waiting.length} · invalid: ${result.failed.length}`,
    );
    if (result.failed.length) process.exitCode = 1;
    return;
  }

  if (result.lockHeld) return;

  if (!values.quiet) {
    console.log(
      `Due: ${result.due.length} · sent: ${result.published.length} · failed: ${result.failed.length} · waiting: ${result.waiting.length} · skipped: ${result.skipped.length}`,
    );
    for (const entry of result.published) {
      console.log(`  ✓ ${entry.post} → ${platforms[entry.platform].name}${entry.url ? `: ${entry.url}` : ''}`);
    }
    for (const entry of result.failed) {
      console.log(`  ✗ ${entry.post} → ${platforms[entry.platform].name}: ${entry.error}`);
    }
  }
  if (result.failed.length) process.exitCode = 1;
}

async function commandRetry({ args, values, config }) {
  const id = args[0];
  if (!id) throw new ConfigError('retry needs a post id (see `crosspost list`)');
  if (values.platform && !platformOrder.includes(values.platform)) {
    throw new ConfigError(`unknown platform "${values.platform}"`);
  }

  const posts = await loadPosts(config.postsDir, { defaultPlatforms: config.defaultPlatforms });
  const post = posts.find((candidate) => candidate.id === id);
  if (!post) throw new ConfigError(`no post with id "${id}"`);
  if (values.platform && !post.platforms.includes(values.platform)) {
    throw new ConfigError(`post "${id}" does not enable ${values.platform}`);
  }

  const state = await loadState(config.stateDir);
  const targets = values.platform ? [values.platform] : post.platforms;
  let cleared = 0;

  for (const platformId of targets) {
    const entry = (state.posts[id] ??= { platforms: {} });
    entry.platforms ??= {};
    const record = (entry.platforms[platformId] ??= { status: 'pending', attempts: 0 });
    if (record.status === 'sent' || record.status === 'unknown') {
      if (!values.resend) {
        console.log(
          `Skipped ${platformId}: status is ${record.status}. Verify on the network, then add --resend if you really want a duplicate.`,
        );
        continue;
      }
    }
    record.status = 'pending';
    record.attempts = 0;
    delete record.last_error;
    delete record.error_kind;
    delete record.next_attempt_at;
    delete record.waiting_for;
    record.updated_at = new Date().toISOString();
    cleared += 1;
    console.log(`Queued ${id} → ${platformId} for retry.`);
  }

  await saveState(config.stateDir, state);
  if (cleared) console.log('Run `crosspost run` or wait for the scheduler.');
}

async function commandAuth({ args, env, logger, persistEnv }) {
  const provider = (args[0] || '').toLowerCase();
  if (provider === 'linkedin' || provider === 'li') {
    const info = await authLinkedIn({ env, persistEnv, logger });
    console.log(`Authorized ${info.account}.`);
    for (const warning of info.warnings || []) console.log(`note: ${warning}`);
    return;
  }
  if (provider === 'x' || provider === 'twitter') {
    const info = await authX({ env, persistEnv, logger });
    console.log(`Authorized ${info.account}.`);
    for (const warning of info.warnings || []) console.log(`note: ${warning}`);
    return;
  }
  if (provider === 'reddit' || provider === 'rd') {
    const info = await authReddit({ env, persistEnv, logger });
    console.log(`Authorized ${info.account}.`);
    for (const warning of info.warnings || []) console.log(`note: ${warning}`);
    return;
  }
  throw new ConfigError('use `crosspost auth linkedin`, `crosspost auth x`, or `crosspost auth reddit`');
}

async function commandInstall({ values, config, logger }) {
  const nodePath = values.node ? resolve(values.node) : await resolveNodePath();
  const info = await installLaunchd({ config, nodePath, logger });
  console.log(`Installed ${info.label}`);
  console.log(`  plist:    ${info.path}`);
  console.log(`  node:     ${nodePath}`);
  console.log(`  interval: every ${config.intervalSeconds}s`);
  console.log(`  logs:     ${config.logsDir}`);
  console.log('');
  console.log('Check it with: node src/cli.js status');
}

async function commandUninstall({ config, logger }) {
  const info = await uninstallLaunchd({ config, logger });
  console.log(`Removed ${info.label}`);
}

async function commandStatus({ config }) {
  const { label, loaded } = await launchdLoaded(config.root);
  console.log(`LaunchAgent: ${loaded ? 'loaded' : 'not loaded'} (${label})`);
  if (!loaded) console.log('  install with: node src/cli.js install');

  const status = await readStatus(config.stateDir);
  if (!status) {
    console.log('Last run:    none yet');
  } else {
    console.log(`Last run:    ${status.lastRunAt} (${status.durationMs} ms)`);
    console.log(
      `Last result: ${status.published} sent · ${status.failed} failed · ${status.waiting} waiting · ${status.skipped} skipped`,
    );
    if (status.dryRun) console.log('             (dry run)');
  }

  const state = await loadState(config.stateDir);
  const counts = {};
  for (const entry of Object.values(state.posts)) {
    for (const record of Object.values(entry.platforms || {})) {
      counts[record.status] = (counts[record.status] || 0) + 1;
    }
  }
  const summary = Object.entries(counts)
    .map(([key, value]) => `${key}: ${value}`)
    .join(' · ');
  console.log(`Deliveries:  ${summary || 'none'}`);
  console.log(`Log:         ${config.logFile}`);
  console.log(`Queue:       ${config.postsDir}`);
}

function indent(text, prefix) {
  return String(text ?? '')
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

main().catch((error) => {
  console.error(`crosspost: ${error.message}`);
  if (process.env.CROSSPOST_DEBUG) console.error(error.stack);
  process.exitCode = error instanceof ConfigError ? 2 : 1;
});
