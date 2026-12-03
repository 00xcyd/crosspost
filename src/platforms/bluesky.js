import { httpJson } from '../http.js';
import { PermanentError } from '../errors.js';

export const id = 'bluesky';
export const name = 'Bluesky';

const DEFAULT_PDS = 'https://bsky.social';
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

export function graphemeLength(text) {
  let count = 0;
  for (const _ of graphemes.segment(String(text ?? ''))) count += 1;
  return count;
}

export function buildFacets(text) {
  const value = String(text ?? '');
  const encoder = new TextEncoder();
  const byteLength = (slice) => encoder.encode(slice).length;
  const facets = [];
  const ranges = [];

  const urlPattern = /https?:\/\/[^\s<>"']+/g;
  for (const match of value.matchAll(urlPattern)) {
    let url = match[0];
    while (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
    if (url.endsWith(')') && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
      url = url.slice(0, -1);
    }
    if (!url) continue;
    const start = match.index;
    const end = start + url.length;
    ranges.push([start, end]);
    facets.push({
      index: { byteStart: byteLength(value.slice(0, start)), byteEnd: byteLength(value.slice(0, end)) },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
    });
  }

  const tagPattern = /(^|[\s(])#([\p{L}\p{N}_]{1,64})/gu;
  for (const match of value.matchAll(tagPattern)) {
    const start = match.index + match[1].length;
    const end = start + 1 + match[2].length;
    if (ranges.some(([rangeStart, rangeEnd]) => start < rangeEnd && end > rangeStart)) continue;
    facets.push({
      index: { byteStart: byteLength(value.slice(0, start)), byteEnd: byteLength(value.slice(0, end)) },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag: match[2] }],
    });
  }

  return facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
}

function pds(env) {
  return (env.BLUESKY_PDS_URL || DEFAULT_PDS).replace(/\/+$/, '');
}

export function normalizeHandle(value) {
  return String(value ?? '').trim().replace(/^@+/, '');
}

export function missing(env) {
  const absent = [];
  if (!normalizeHandle(env.BLUESKY_HANDLE)) absent.push('BLUESKY_HANDLE');
  if (!String(env.BLUESKY_APP_PASSWORD ?? '').trim()) absent.push('BLUESKY_APP_PASSWORD');
  return absent;
}

export function validate(content) {
  const text = content.bluesky.trim();
  if (!text) return ['text is empty'];
  const length = graphemeLength(text);
  if (length > 300) return [`${length} graphemes, over the 300 limit`];
  return [];
}

async function createSession(env) {
  let data;
  try {
    ({ data } = await httpJson(`${pds(env)}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: normalizeHandle(env.BLUESKY_HANDLE),
        password: String(env.BLUESKY_APP_PASSWORD ?? '').trim(),
      }),
    }));
  } catch (error) {
    if ([400, 401, 403].includes(error.status)) {
      const detail =
        (typeof error.data === 'object' && (error.data?.message || error.data?.error)) ||
        error.message;
      throw new PermanentError(
        `Bluesky login failed: ${detail}. Use the handle without a leading @ and an app password, not your account password.`,
        { cause: error },
      );
    }
    throw error;
  }
  if (!data?.accessJwt || !data?.did) {
    throw new PermanentError('Bluesky login failed; check the handle and app password');
  }
  return data;
}

export async function publish({ content, post, env }) {
  const text = content.bluesky.trim();
  const session = await createSession(env);
  const langs = String(post.meta.bluesky_langs || 'en')
    .split(/[,\s]+/)
    .filter(Boolean);

  const record = {
    $type: 'app.bsky.feed.post',
    text,
    createdAt: new Date().toISOString(),
    langs,
  };
  const facets = buildFacets(text);
  if (facets.length) record.facets = facets;

  const { data } = await httpJson(`${pds(env)}/xrpc/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.accessJwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repo: session.did,
      collection: 'app.bsky.feed.post',
      record,
    }),
  });

  const uri = data?.uri;
  if (!uri) throw new PermanentError('Bluesky did not return a post URI');
  const rkey = uri.split('/').pop();
  return {
    id: uri,
    url: `https://bsky.app/profile/${session.handle || normalizeHandle(env.BLUESKY_HANDLE)}/post/${rkey}`,
  };
}

export async function check({ env }) {
  const session = await createSession(env);
  return {
    account: `@${session.handle || normalizeHandle(env.BLUESKY_HANDLE)}`,
    detail: `did:${session.did.slice(0, 20)}…`,
  };
}
