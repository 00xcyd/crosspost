import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDotenv, saveEnvValues } from '../src/env.js';
import { loadConfig } from '../src/config.js';
import { parsePost, resolveContent } from '../src/posts.js';
import { parseWhen } from '../src/time.js';

test('parseDotenv handles quotes, exports, and comments', () => {
  const env = parseDotenv(`# comment
A=1
export B="two words"
C='x#y'
D=value # trailing
E="line\\nbreak"
`);
  assert.equal(env.A, '1');
  assert.equal(env.B, 'two words');
  assert.equal(env.C, 'x#y');
  assert.equal(env.D, 'value');
  assert.equal(env.E, 'line\nbreak');
});

test('saveEnvValues preserves comments and writes mode 600', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crosspost-env-'));
  const path = join(dir, '.env');
  await writeFile(path, '# keep me\nA=old\nC=keep\n');
  await saveEnvValues(path, { A: 'new', B: 'two words' });
  const text = await readFile(path, 'utf8');
  assert.match(text, /# keep me/);
  assert.match(text, /^A=new$/m);
  assert.match(text, /^C=keep$/m);
  assert.match(text, /^B="two words"$/m);
  const mode = (await stat(path)).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('parsePost splits default text and platform overrides', () => {
  const post = parsePost(
    `---
id: launch
publish_at: 2026-11-26 09:00
platforms: x, bsky
reddit_subreddit: r/SideProject
reddit_title: I built a thing
---

Default body for every network.

[x]
Short X body.

[bluesky]
Bluesky body.
`,
    'launch.md',
  );

  assert.equal(post.id, 'launch');
  assert.deepEqual(post.platforms, ['x', 'bluesky']);
  assert.equal(post.content.x, 'Short X body.');
  assert.equal(post.content.bluesky, 'Bluesky body.');
  assert.equal(post.content.linkedin, 'Default body for every network.');
  assert.equal(post.content.reddit.subreddit, 'SideProject');
  assert.equal(post.content.reddit.title, 'I built a thing');
  assert.equal(post.content.reddit.body, 'Default body for every network.');
  assert.equal(post.publishAt.getFullYear(), 2026);
  assert.equal(post.publishAt.getMonth(), 10);
  assert.equal(post.publishAt.getDate(), 26);
  assert.equal(post.publishAt.getHours(), 9);
});

test('parsePost accepts platform aliases and defaults to all four', () => {
  const post = parsePost(
    `---
id: aliases
---
Hello
`,
    'aliases.md',
  );
  assert.deepEqual(post.platforms, ['x', 'bluesky', 'linkedin', 'reddit']);

  const aliased = parsePost(
    `---
id: twitter-post
platforms: twitter, bsky, li
---
Hello
`,
    'twitter.md',
  );
  assert.deepEqual(aliased.platforms, ['x', 'bluesky', 'linkedin']);

  const none = parsePost(
    `---
id: none
platforms:
---
Hello
`,
    'none.md',
  );
  assert.deepEqual(none.platforms, []);
});

test('CROSSPOST_DEFAULT_PLATFORMS controls posts without a platforms line', () => {
  const config = loadConfig({
    projectRoot: '/tmp/crosspost-test',
    env: { CROSSPOST_DEFAULT_PLATFORMS: 'bluesky, li' },
  });
  assert.deepEqual(config.defaultPlatforms, ['bluesky', 'linkedin']);

  const post = parsePost('---\nid: pilot\n---\nHi', 'pilot.md', {
    defaultPlatforms: config.defaultPlatforms,
  });
  assert.deepEqual(post.platforms, ['bluesky', 'linkedin']);

  assert.throws(
    () =>
      loadConfig({
        projectRoot: '/tmp/crosspost-test',
        env: { CROSSPOST_DEFAULT_PLATFORMS: 'myspace' },
      }),
    /CROSSPOST_DEFAULT_PLATFORMS/,
  );
});

test('parsePost rejects missing or broken frontmatter', () => {
  assert.throws(() => parsePost('Hello', 'x.md'), /missing frontmatter/);
  assert.throws(() => parsePost('---\nid: x\nHello', 'x.md'), /never closed/);
  assert.throws(
    () => parsePost('---\nid: x\nplatforms: myspace\n---\nHi', 'x.md'),
    /unknown platform/,
  );
});

test('resolveContent falls back to the default body and first line', () => {
  const post = parsePost(
    `---
id: fallback
platforms: reddit
---
# A headline

Body text.
`,
    'fallback.md',
  );
  const content = resolveContent(post);
  assert.equal(content.reddit.title, 'A headline');
  assert.equal(content.reddit.kind, 'self');
  assert.equal(content.x, '# A headline\n\nBody text.');
});

test('reddit_kind defaults to link when reddit_url is present', () => {
  const post = parsePost(
    `---
id: link
platforms: reddit
reddit_subreddit: SideProject
reddit_url: https://example.com
---
Body
`,
    'link.md',
  );
  assert.equal(post.content.reddit.kind, 'link');
});

test('parseWhen treats bare times as local and offsets as absolute', () => {
  const local = parseWhen('2026-11-26 09:30');
  assert.equal(local.getFullYear(), 2026);
  assert.equal(local.getMonth(), 10);
  assert.equal(local.getDate(), 26);
  assert.equal(local.getHours(), 9);
  assert.equal(local.getMinutes(), 30);

  const utc = parseWhen('2026-11-26T09:30:00Z');
  assert.equal(utc.toISOString(), '2026-11-26T09:30:00.000Z');
  assert.equal(parseWhen(''), null);
  assert.equal(parseWhen('draft'), null);
  assert.throws(() => parseWhen('2026-02-31 09:00'), /invalid publish_at/);
});
