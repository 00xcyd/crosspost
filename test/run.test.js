import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDue } from '../src/publish.js';
import { loadState } from '../src/state.js';
import { TransientError } from '../src/errors.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'crosspost-test-'));
  const postsDir = join(root, 'posts');
  const stateDir = join(root, 'state');
  await mkdir(postsDir, { recursive: true });
  return { root, postsDir, stateDir, config: {
    root,
    postsDir,
    stateDir,
    maxAttempts: 3,
    backoffMinutes: [5, 15, 60],
  } };
}

async function addPost(postsDir, body = 'hello world') {
  await writeFile(
    join(postsDir, 'launch.md'),
    `---
id: launch
publish_at: 2020-01-01T00:00:00Z
platforms: x
---

${body}
`,
  );
}

function adapters(overrides = {}) {
  const calls = [];
  const adapter = {
    name: 'X',
    validate: () => [],
    missing: () => [],
    publish: async ({ content }) => {
      calls.push(content.x);
      return { id: 'remote-1', url: 'https://example.com/1' };
    },
    ...overrides,
  };
  return { adapters: { x: adapter }, calls };
}

test('runDue publishes a due post once and never repeats it', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  const { adapters: list, calls } = adapters();

  const first = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(first.published.length, 1);
  assert.equal(first.failed.length, 0);
  assert.deepEqual(calls, ['hello world']);

  const state = await loadState(stateDir);
  assert.equal(state.posts.launch.platforms.x.status, 'sent');
  assert.equal(state.posts.launch.platforms.x.remote_id, 'remote-1');

  const second = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(second.due.length, 0);
  assert.equal(second.published.length, 0);
  assert.equal(calls.length, 1);
});

test('runDue retries transient failures with backoff', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  let attempts = 0;
  const { adapters: list } = adapters({
    publish: async () => {
      attempts += 1;
      if (attempts === 1) throw new TransientError('temporary network problem');
      return { id: 'remote-2', url: 'https://example.com/2' };
    },
  });

  const now = new Date();
  const first = await runDue({ config, env: {}, logger, adapters: list, now });
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].kind, 'transient');

  const state = await loadState(stateDir);
  const record = state.posts.launch.platforms.x;
  assert.equal(record.status, 'pending');
  assert.ok(Date.parse(record.next_attempt_at) > now.getTime());

  const tooSoon = await runDue({
    config,
    env: {},
    logger,
    adapters: list,
    now: new Date(now.getTime() + 60_000),
  });
  assert.equal(tooSoon.skipped.length, 1);

  const later = await runDue({
    config,
    env: {},
    logger,
    adapters: list,
    now: new Date(now.getTime() + 6 * 60_000),
  });
  assert.equal(later.published.length, 1);
  assert.equal(attempts, 2);
});

test('runDue marks permanent failures for manual retry', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  const { adapters: list } = adapters({
    publish: async () => {
      const error = new Error('bad text');
      error.retryable = false;
      throw error;
    },
  });

  const first = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].kind, 'permanent');
  const state = await loadState(stateDir);
  assert.equal(state.posts.launch.platforms.x.status, 'failed');

  const second = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(second.skipped.length, 1);
  assert.match(second.skipped[0].reason, /failed permanently/);
});

test('dry run previews without writing state or sending', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  const { adapters: list, calls } = adapters();

  const result = await runDue({ config, env: {}, logger, adapters: list, dryRun: true });
  assert.equal(result.previews.length, 1);
  assert.equal(result.previews[0].text, 'hello world');
  assert.equal(calls.length, 0);
  await assert.rejects(readFile(join(stateDir, 'state.json')), /ENOENT/);
});

test('missing credentials leave a post waiting without failing it', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  const { adapters: list, calls } = adapters({ missing: () => ['X_USER_ACCESS_TOKEN'] });

  const result = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(result.waiting.length, 1);
  assert.equal(calls.length, 0);
  const state = await loadState(stateDir);
  assert.equal(state.posts.launch.platforms.x.status, 'pending');
  assert.deepEqual(state.posts.launch.platforms.x.waiting_for, ['X_USER_ACCESS_TOKEN']);
});

test('validation errors block the send and heal after an edit', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  let valid = false;
  const { adapters: list, calls } = adapters({
    validate: () => (valid ? [] : ['too long']),
  });

  const first = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(first.failed[0].kind, 'validation');
  let state = await loadState(stateDir);
  assert.equal(state.posts.launch.platforms.x.status, 'failed');
  assert.equal(calls.length, 0);

  valid = true;
  const second = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(second.published.length, 1);
  state = await loadState(stateDir);
  assert.equal(state.posts.launch.platforms.x.status, 'sent');
});

test('--id publishes a draft immediately; --resend is required to repeat a sent post', async () => {
  const { postsDir, config } = await workspace();
  await writeFile(
    join(postsDir, 'draft.md'),
    `---
id: draft
platforms: x
---

draft body
`,
  );
  const { adapters: list, calls } = adapters();

  const first = await runDue({ config, env: {}, logger, adapters: list, onlyId: 'draft' });
  assert.equal(first.published.length, 1);

  const second = await runDue({ config, env: {}, logger, adapters: list, onlyId: 'draft' });
  assert.equal(second.published.length, 0);
  assert.equal(second.skipped.length, 1);

  const third = await runDue({
    config,
    env: {},
    logger,
    adapters: list,
    onlyId: 'draft',
    resend: true,
  });
  assert.equal(third.published.length, 1);
  assert.equal(calls.length, 2);
});

test('an unknown outcome needs --id plus --resend to try again', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({
      version: 1,
      posts: {
        launch: {
          platforms: {
            x: { status: 'unknown', error_kind: 'unknown', attempts: 1 },
          },
        },
      },
    }),
  );

  const { adapters: list, calls } = adapters();
  const skipped = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(skipped.published.length, 0);
  assert.equal(calls.length, 0);

  const forced = await runDue({
    config,
    env: {},
    logger,
    adapters: list,
    onlyId: 'launch',
    resend: true,
  });
  assert.equal(forced.published.length, 1);
  assert.equal(calls.length, 1);
});

test('an interrupted send becomes unknown and is not retried automatically', async () => {
  const { postsDir, stateDir, config } = await workspace();
  await addPost(postsDir);
  // Even a recent "sending" record is treated as interrupted: the run lock is
  // ours, so no live process can own it.
  const recent = new Date().toISOString();
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'state.json'),
    JSON.stringify({
      version: 1,
      posts: {
        launch: {
          platforms: {
            x: { status: 'sending', updated_at: recent, attempts: 1 },
          },
        },
      },
    }),
  );

  const { adapters: list, calls } = adapters();
  const result = await runDue({ config, env: {}, logger, adapters: list });
  assert.equal(result.published.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /unknown/);
  assert.equal(calls.length, 0);

  const state = await loadState(stateDir);
  assert.equal(state.posts.launch.platforms.x.status, 'unknown');
});
