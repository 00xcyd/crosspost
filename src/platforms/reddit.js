import { httpJson } from '../http.js';
import { PermanentError, TransientError } from '../errors.js';

export const id = 'reddit';
export const name = 'Reddit';

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const OAUTH = 'https://oauth.reddit.com';

function userAgent(env) {
  if (env.REDDIT_USER_AGENT) return env.REDDIT_USER_AGENT;
  const by = env.REDDIT_USERNAME ? ` (by /u/${env.REDDIT_USERNAME})` : '';
  return `macos:crosspost:1.0.0${by}`;
}

export function missing(env) {
  const absent = [];
  if (!env.REDDIT_CLIENT_ID) absent.push('REDDIT_CLIENT_ID');
  if (!env.REDDIT_CLIENT_SECRET) absent.push('REDDIT_CLIENT_SECRET');
  if (!env.REDDIT_REFRESH_TOKEN && (!env.REDDIT_USERNAME || !env.REDDIT_PASSWORD)) {
    absent.push('REDDIT_REFRESH_TOKEN (run `crosspost auth reddit`) or REDDIT_USERNAME + REDDIT_PASSWORD');
  }
  return absent;
}

export function validate(content) {
  const errors = [];
  const reddit = content.reddit;
  if (!reddit.subreddit) errors.push('reddit_subreddit is required');
  if (!reddit.title) errors.push('reddit_title (or a first line) is required');
  else if ([...reddit.title].length > 300) errors.push('reddit title is over 300 characters');
  if (!['self', 'link'].includes(reddit.kind)) errors.push('reddit_kind must be self or link');
  if (reddit.kind === 'link') {
    if (!/^https?:\/\/\S+$/.test(reddit.url)) errors.push('reddit_url must be an http(s) URL for a link post');
  } else if (!reddit.body.trim()) {
    errors.push('text is empty (a self post needs a body)');
  }
  return errors;
}

async function tokenRequest(env, form, hint) {
  if (!env.REDDIT_CLIENT_ID || !env.REDDIT_CLIENT_SECRET) {
    throw new PermanentError('Reddit client id/secret are missing');
  }

  let response;
  try {
    response = await httpJson(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.REDDIT_CLIENT_ID}:${env.REDDIT_CLIENT_SECRET}`).toString('base64')}`,
        'User-Agent': userAgent(env),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
  } catch (error) {
    if (error.status === 401) {
      throw new PermanentError(
        `Reddit rejected the client id/secret (401). Check the app type and credentials.${hint ? ` ${hint}` : ''}`,
        { cause: error },
      );
    }
    throw error;
  }

  const token = response.data?.access_token;
  if (!token) {
    const reason = response.data?.error || 'no access_token returned';
    throw new PermanentError(`Reddit login failed: ${reason}.${hint ? ` ${hint}` : ''}`);
  }
  return token;
}

async function passwordToken(env) {
  if (!env.REDDIT_USERNAME || !env.REDDIT_PASSWORD) {
    throw new PermanentError('Reddit username/password are missing');
  }
  const password = env.REDDIT_OTP
    ? `${env.REDDIT_PASSWORD}:${env.REDDIT_OTP}`
    : env.REDDIT_PASSWORD;

  return tokenRequest(
    env,
    new URLSearchParams({
      grant_type: 'password',
      username: env.REDDIT_USERNAME,
      password,
      scope: 'identity read submit',
    }),
    'Scheduled posts cannot supply a 2FA code; use `crosspost auth reddit` instead.',
  );
}

async function refreshToken(env) {
  try {
    return await tokenRequest(
      env,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: env.REDDIT_REFRESH_TOKEN,
      }),
      'The refresh token may have expired or been revoked; run `crosspost auth reddit` again.',
    );
  } catch (error) {
    if (error.status === 400 || error.status === 401) {
      throw new PermanentError(
        'Reddit rejected the refresh token. Run `crosspost auth reddit` again.',
        { cause: error },
      );
    }
    throw error;
  }
}

async function getToken(env) {
  return env.REDDIT_REFRESH_TOKEN ? refreshToken(env) : passwordToken(env);
}

export async function publish({ content, env }) {
  // A fresh access token is cheap (one request) and avoids caching a token
  // that expires after an hour.
  const reddit = content.reddit;
  const token = await getToken(env);

  const form = new URLSearchParams({
    api_type: 'json',
    kind: reddit.kind,
    sr: reddit.subreddit,
    title: reddit.title,
    resubmit: 'true',
    sendreplies: 'true',
    nsfw: String(reddit.nsfw),
    spoiler: String(reddit.spoiler),
  });
  if (reddit.flairId) form.set('flair_id', reddit.flairId);
  if (reddit.kind === 'link') form.set('url', reddit.url);
  else form.set('text', reddit.body);

  const { data } = await httpJson(`${OAUTH}/api/submit`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': userAgent(env),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });

  const errors = data?.json?.errors;
  if (Array.isArray(errors) && errors.length) {
    const code = String(errors[0]?.[0] || 'UNKNOWN');
    const message = errors.map((entry) => `${entry[0]}: ${entry[1]}`).join('; ');
    if (code === 'RATELIMIT') throw new TransientError(`Reddit rate limit: ${message}`);
    throw new PermanentError(`Reddit rejected the post — ${message}`);
  }

  const result = data?.json?.data;
  if (!result?.url && !result?.id) {
    throw new PermanentError(`Reddit returned an unexpected response: ${JSON.stringify(data).slice(0, 400)}`);
  }
  const permalink = result.url || '';
  const url = permalink.startsWith('http')
    ? permalink
    : permalink
      ? `https://www.reddit.com${permalink}`
      : `https://www.reddit.com/r/${reddit.subreddit}/`;
  return {
    id: result.name || result.id || result.url,
    url,
  };
}

export async function check({ env }) {
  const token = await getToken(env);
  const { data } = await httpJson(`${OAUTH}/api/v1/me`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': userAgent(env) },
  });
  return {
    account: data?.name ? `u/${data.name}` : 'authenticated',
    detail: typeof data?.link_karma === 'number' ? `${data.link_karma} link karma` : undefined,
  };
}
