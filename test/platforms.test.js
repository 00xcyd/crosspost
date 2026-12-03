import test from 'node:test';
import assert from 'node:assert/strict';
import { percentEncode, twitterLength, oauth1Header } from '../src/platforms/x.js';
import {
  buildFacets,
  graphemeLength,
  normalizeHandle,
  validate as validateBluesky,
} from '../src/platforms/bluesky.js';
import { missing as missingReddit, validate as validateReddit } from '../src/platforms/reddit.js';
import { validate as validateLinkedIn } from '../src/platforms/linkedin.js';

test('percentEncode follows RFC 3986', () => {
  assert.equal(percentEncode("Ladies + Gentlemen"), 'Ladies%20%2B%20Gentlemen');
  assert.equal(percentEncode("!*'()"), '%21%2A%27%28%29');
  assert.equal(percentEncode(' An encoded string!'), '%20An%20encoded%20string%21');
});

test('oauth1Header produces a stable signature for fixed inputs', () => {
  const header = oauth1Header({
    method: 'POST',
    url: 'https://api.x.com/2/tweets',
    consumerKey: 'key',
    consumerSecret: 'secret',
    token: 'token',
    tokenSecret: 'tokensecret',
    nonce: 'nonce',
    timestamp: '1700000000',
  });
  assert.match(header, /^OAuth /);
  assert.match(header, /oauth_signature="[^"]+"/);
  assert.match(header, /oauth_signature_method="HMAC-SHA1"/);
  assert.match(header, /oauth_version="1.0"/);
});

test('twitterLength weights URLs, ASCII, and wide characters', () => {
  assert.equal(twitterLength('hello'), 5);
  assert.equal(twitterLength('https://example.com/a/very/long/path'), 23);
  assert.equal(twitterLength('ok https://example.com'), 26);
  assert.equal(twitterLength('你好'), 4);
  assert.equal(twitterLength('😀'), 2);
});

test('buildFacets uses UTF-8 byte offsets', () => {
  const text = 'hi 😀 https://example.com #tag';
  const facets = buildFacets(text);
  const bytes = Buffer.from(text);

  const link = facets.find((facet) => facet.features[0].$type.endsWith('#link'));
  assert.ok(link);
  assert.equal(
    bytes.slice(link.index.byteStart, link.index.byteEnd).toString(),
    'https://example.com',
  );

  const tag = facets.find((facet) => facet.features[0].$type.endsWith('#tag'));
  assert.ok(tag);
  assert.equal(bytes.slice(tag.index.byteStart, tag.index.byteEnd).toString(), '#tag');
  assert.equal(tag.features[0].tag, 'tag');
});

test('Bluesky handles tolerate a leading @ and whitespace', () => {
  assert.equal(normalizeHandle(' @name.bsky.social '), 'name.bsky.social');
  assert.equal(normalizeHandle('name.bsky.social'), 'name.bsky.social');
  assert.equal(normalizeHandle('@@name.bsky.social'), 'name.bsky.social');
});

test('graphemeLength counts emoji sequences as one', () => {
  assert.equal(graphemeLength('hello'), 5);
  assert.equal(graphemeLength('👨‍👩‍👧‍👦'), 1);
  assert.equal(graphemeLength('e\u0301'), 1);
});

test('Bluesky validation enforces 300 graphemes', () => {
  assert.deepEqual(validateBluesky({ bluesky: 'hello' }), []);
  assert.deepEqual(validateBluesky({ bluesky: '' }), ['text is empty']);
  assert.match(validateBluesky({ bluesky: 'a'.repeat(301) })[0], /over the 300 limit/);
});

test('Reddit accepts either OAuth or password credentials', () => {
  const client = { REDDIT_CLIENT_ID: 'id', REDDIT_CLIENT_SECRET: 'secret' };
  assert.deepEqual(missingReddit({ ...client, REDDIT_REFRESH_TOKEN: 'refresh' }), []);
  assert.deepEqual(
    missingReddit({ ...client, REDDIT_USERNAME: 'name', REDDIT_PASSWORD: 'pass' }),
    [],
  );
  assert.match(missingReddit(client)[0], /REDDIT_REFRESH_TOKEN/);
});

test('Reddit validation requires a subreddit, title, and body or URL', () => {
  const base = {
    reddit: { subreddit: '', title: '', kind: 'self', body: '', url: '' },
  };
  const errors = validateReddit(base);
  assert.ok(errors.some((error) => error.includes('reddit_subreddit')));
  assert.ok(errors.some((error) => error.includes('reddit_title')));
  assert.ok(errors.some((error) => error.includes('text is empty')));

  const link = {
    reddit: { subreddit: 'test', title: 'Title', kind: 'link', body: '', url: 'not-a-url' },
  };
  assert.ok(validateReddit(link).some((error) => error.includes('reddit_url')));
});

test('LinkedIn validation enforces 3000 characters', () => {
  assert.deepEqual(validateLinkedIn({ linkedin: 'hello' }), []);
  assert.match(validateLinkedIn({ linkedin: 'a'.repeat(3001) })[0], /over the 3000 limit/);
});
