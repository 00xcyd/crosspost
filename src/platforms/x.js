import { createHmac, randomBytes } from 'node:crypto';
import { httpJson } from '../http.js';
import { PermanentError, TransientError } from '../errors.js';

export const id = 'x';
export const name = 'X';

const API = 'https://api.x.com';
const LIGHT_RANGES = [
  [0x0000, 0x10ff],
  [0x2000, 0x200d],
  [0x2010, 0x201f],
  [0x2032, 0x2037],
];

export function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function twitterLength(text) {
  const value = String(text ?? '');
  const urlPattern = /https?:\/\/[^\s<>"']+/g;
  let total = 0;
  let cursor = 0;
  for (const match of value.matchAll(urlPattern)) {
    let url = match[0];
    while (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
    total += weighted(value.slice(cursor, match.index));
    total += 23;
    cursor = match.index + url.length;
  }
  total += weighted(value.slice(cursor));
  return total;
}

function weighted(text) {
  let total = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    const light = LIGHT_RANGES.some(([start, end]) => code >= start && code <= end);
    total += light ? 1 : 2;
  }
  return total;
}

export function oauth1Header({
  method,
  url,
  consumerKey,
  consumerSecret,
  token,
  tokenSecret,
  nonce = randomBytes(16).toString('hex'),
  timestamp = Math.floor(Date.now() / 1000).toString(),
}) {
  const parsed = new URL(url);
  const baseParams = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: timestamp,
    oauth_token: token,
    oauth_version: '1.0',
  };

  const pairs = [
    ...Object.entries(baseParams),
    ...parsed.searchParams.entries(),
  ].map(([key, value]) => [percentEncode(key), percentEncode(value)]);

  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));

  const normalized = pairs.map(([key, value]) => `${key}=${value}`).join('&');
  const baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  const base = `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(normalized)}`;
  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  const signature = createHmac('sha1', signingKey).update(base).digest('base64');

  const header = { ...baseParams, oauth_signature: signature };
  return `OAuth ${Object.entries(header)
    .map(([key, value]) => `${percentEncode(key)}="${percentEncode(value)}"`)
    .join(', ')}`;
}

function oauth1Auth(env) {
  return {
    type: 'oauth1',
    header: oauth1Header({
      method: 'POST',
      url: `${API}/2/tweets`,
      consumerKey: env.X_API_KEY,
      consumerSecret: env.X_API_SECRET,
      token: env.X_ACCESS_TOKEN,
      tokenSecret: env.X_ACCESS_TOKEN_SECRET,
    }),
  };
}

function hasOAuth1(env) {
  return Boolean(env.X_API_KEY && env.X_API_SECRET && env.X_ACCESS_TOKEN && env.X_ACCESS_TOKEN_SECRET);
}

export function missing(env) {
  if (env.X_USER_ACCESS_TOKEN) return [];
  if (env.X_REFRESH_TOKEN && env.X_CLIENT_ID) return [];
  if (hasOAuth1(env)) return [];
  return [
    'X_USER_ACCESS_TOKEN (run `crosspost auth x`) or X_API_KEY + X_API_SECRET + X_ACCESS_TOKEN + X_ACCESS_TOKEN_SECRET',
  ];
}

export function validate(content, post, env) {
  const text = content.x.trim();
  if (!text) return ['text is empty'];
  const limit = Number.parseInt(env?.X_MAX_WEIGHTED_LENGTH || '280', 10) || 280;
  const length = twitterLength(text);
  if (length > limit) {
    return [`${length} weighted characters, over the ${limit} limit (URLs count as 23)`];
  }
  return [];
}

function tokenExpiry(env) {
  const raw = env.X_TOKEN_EXPIRES_AT;
  if (!raw) return null;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric > 10_000_000_000 ? numeric : numeric * 1000;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

export async function refreshAccessToken({ env, persistEnv }) {
  if (!env.X_REFRESH_TOKEN) throw new PermanentError('X refresh token is missing; run `crosspost auth x`');
  if (!env.X_CLIENT_ID) throw new PermanentError('X_CLIENT_ID is needed to refresh the token');

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: env.X_REFRESH_TOKEN,
  });

  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (env.X_CLIENT_SECRET) {
    headers.Authorization = `Basic ${Buffer.from(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`).toString('base64')}`;
  } else {
    form.set('client_id', env.X_CLIENT_ID);
  }

  const { data } = await httpJson(`${API}/2/oauth2/token`, {
    method: 'POST',
    headers,
    body: form.toString(),
  });

  if (!data?.access_token) throw new PermanentError('X did not return an access token when refreshing');
  const expiresAt = Date.now() + Number(data.expires_in || 7200) * 1000;
  const updates = {
    X_USER_ACCESS_TOKEN: data.access_token,
    X_TOKEN_EXPIRES_AT: String(expiresAt),
  };
  if (data.refresh_token) updates.X_REFRESH_TOKEN = data.refresh_token;
  await persistEnv(updates);
  return data.access_token;
}

async function bearerToken({ env, persistEnv, logger }) {
  if (!env.X_USER_ACCESS_TOKEN) {
    if (env.X_REFRESH_TOKEN) return refreshAccessToken({ env, persistEnv });
    return null;
  }
  const expiry = tokenExpiry(env);
  const refreshToken = env.X_REFRESH_TOKEN;
  if (expiry && expiry - Date.now() < 5 * 60 * 1000 && refreshToken) {
    try {
      return await refreshAccessToken({ env, persistEnv });
    } catch (error) {
      logger?.warn(`X token refresh failed, trying the existing token: ${error.message}`);
    }
  }
  return env.X_USER_ACCESS_TOKEN;
}

async function send({ text, env, persistEnv, logger }) {
  let header;
  let mode;
  const bearerValue = await bearerToken({ env, persistEnv, logger });
  if (bearerValue) {
    header = `Bearer ${bearerValue}`;
    mode = 'oauth2';
  } else if (hasOAuth1(env)) {
    header = oauth1Auth(env).header;
    mode = 'oauth1';
  } else {
    throw new PermanentError('X credentials are not configured');
  }

  try {
    const { data } = await httpJson(`${API}/2/tweets`, {
      method: 'POST',
      headers: { Authorization: header, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const postId = data?.data?.id;
    if (!postId) throw new PermanentError(`X returned an unexpected response: ${JSON.stringify(data).slice(0, 300)}`);
    return { id: postId, url: `https://x.com/i/web/status/${postId}`, mode };
  } catch (error) {
    if (error.status === 401) {
      if (mode === 'oauth2' && env.X_REFRESH_TOKEN) {
        const token = await refreshAccessToken({ env, persistEnv });
        const retry = await httpJson(`${API}/2/tweets`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        const postId = retry.data?.data?.id;
        if (!postId) throw new PermanentError('X returned an unexpected response after token refresh');
        return { id: postId, url: `https://x.com/i/web/status/${postId}`, mode };
      }
      throw new PermanentError('X rejected the credentials (401). Run `crosspost auth x` or refresh your OAuth 1.0a tokens.', { cause: error });
    }
    if (error.status === 403) {
      throw new PermanentError(
        `X refused the post (403). Check posting permissions, duplicate content, and account restrictions. ${error.message}`,
        { cause: error },
      );
    }
    if (error.status === 429) {
      throw new TransientError(`X rate limit hit: ${error.message}`, { retryAfterMs: error.retryAfterMs });
    }
    if (error.status >= 400 && error.status < 500) {
      throw new PermanentError(error.message, { cause: error });
    }
    throw error;
  }
}

export async function publish({ content, env, persistEnv, logger }) {
  const text = content.x.trim();
  const result = await send({ text, env, persistEnv, logger });
  return { id: result.id, url: result.url };
}

export async function check({ env, persistEnv, logger }) {
  if (!env.X_USER_ACCESS_TOKEN && !hasOAuth1(env) && !(env.X_REFRESH_TOKEN && env.X_CLIENT_ID)) {
    throw new PermanentError('X credentials are not configured');
  }
  const token = await bearerToken({ env, persistEnv, logger });
  const headers = token
    ? { Authorization: `Bearer ${token}` }
    : { Authorization: oauth1Header({
        method: 'GET',
        url: `${API}/2/users/me`,
        consumerKey: env.X_API_KEY,
        consumerSecret: env.X_API_SECRET,
        token: env.X_ACCESS_TOKEN,
        tokenSecret: env.X_ACCESS_TOKEN_SECRET,
      }) };
  const { data } = await httpJson(`${API}/2/users/me`, { headers });
  return {
    account: data?.data?.username ? `@${data.data.username}` : 'authenticated',
    detail: token ? 'OAuth 2.0 user token' : 'OAuth 1.0a (retires 31 Jan 2027)',
  };
}
