import { httpJson } from '../http.js';
import { PermanentError } from '../errors.js';

export const id = 'linkedin';
export const name = 'LinkedIn';

const API = 'https://api.linkedin.com';
const DEFAULT_VERSION = '202610';

function apiVersion(env) {
  const value = String(env.LINKEDIN_API_VERSION || DEFAULT_VERSION).trim();
  if (!/^\d{6}$/.test(value)) {
    throw new PermanentError(`LINKEDIN_API_VERSION must look like 202610, got "${value}"`);
  }
  return value;
}

function expiry(env) {
  const raw = env.LINKEDIN_TOKEN_EXPIRES_AT;
  if (!raw) return null;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric > 10_000_000_000 ? numeric : numeric * 1000;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

export function missing(env) {
  if (env.LINKEDIN_ACCESS_TOKEN) return [];
  if (env.LINKEDIN_REFRESH_TOKEN && env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET) return [];
  return ['LINKEDIN_ACCESS_TOKEN (run `crosspost auth linkedin`)'];
}

export function validate(content) {
  const text = content.linkedin.trim();
  if (!text) return ['text is empty'];
  const length = [...text].length;
  if (length > 3000) return [`${length} characters, over the 3000 limit`];
  return [];
}

export async function refreshAccessToken({ env, persistEnv }) {
  if (!env.LINKEDIN_REFRESH_TOKEN) {
    throw new PermanentError('LinkedIn refresh token is missing; run `crosspost auth linkedin`');
  }
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET) {
    throw new PermanentError('LinkedIn client id/secret are needed to refresh the token');
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: env.LINKEDIN_REFRESH_TOKEN,
    client_id: env.LINKEDIN_CLIENT_ID,
    client_secret: env.LINKEDIN_CLIENT_SECRET,
  });

  const { data } = await httpJson('https://www.linkedin.com/oauth/v2/accessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  if (!data?.access_token) throw new PermanentError('LinkedIn did not return an access token when refreshing');
  const updates = {
    LINKEDIN_ACCESS_TOKEN: data.access_token,
    LINKEDIN_TOKEN_EXPIRES_AT: String(Date.now() + Number(data.expires_in || 5184000) * 1000),
  };
  if (data.refresh_token) updates.LINKEDIN_REFRESH_TOKEN = data.refresh_token;
  await persistEnv(updates);
  return data.access_token;
}

async function accessToken({ env, persistEnv, logger }) {
  if (!env.LINKEDIN_ACCESS_TOKEN) {
    if (env.LINKEDIN_REFRESH_TOKEN) return refreshAccessToken({ env, persistEnv });
    throw new PermanentError('LinkedIn access token is missing; run `crosspost auth linkedin`');
  }
  const expiresAt = expiry(env);
  if (expiresAt && expiresAt - Date.now() < 2 * 24 * 60 * 60 * 1000 && env.LINKEDIN_REFRESH_TOKEN) {
    try {
      return await refreshAccessToken({ env, persistEnv });
    } catch (error) {
      logger?.warn(`LinkedIn token refresh failed, trying the existing token: ${error.message}`);
    }
  }
  return env.LINKEDIN_ACCESS_TOKEN;
}

export function normalizeAuthor(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.startsWith('urn:li:') ? text : `urn:li:person:${text}`;
}

async function fetchUserInfo(token) {
  const { data } = await httpJson(`${API}/v2/userinfo`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!data?.sub) throw new PermanentError('LinkedIn did not return a member id from /v2/userinfo');
  return data;
}

async function authorUrn({ env, token }) {
  if (env.LINKEDIN_AUTHOR_URN) return normalizeAuthor(env.LINKEDIN_AUTHOR_URN);
  try {
    const info = await fetchUserInfo(token);
    return `urn:li:person:${info.sub}`;
  } catch (error) {
    throw new PermanentError(
      'Could not resolve your LinkedIn member id. Re-run `crosspost auth linkedin` with the openid scope, or set LINKEDIN_AUTHOR_URN=urn:li:person:<id> in .env.',
      { cause: error },
    );
  }
}

export async function publish({ content, env, persistEnv, logger }) {
  const text = content.linkedin.trim();
  let token = await accessToken({ env, persistEnv, logger });
  const author = await authorUrn({ env, token });

  const body = {
    author,
    commentary: text,
    visibility: 'PUBLIC',
    distribution: {
      feedDistribution: 'MAIN_FEED',
      targetEntities: [],
      thirdPartyDistributionChannels: [],
    },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };

  const post = async (bearer) =>
    httpJson(`${API}/rest/posts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'LinkedIn-Version': apiVersion(env),
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  try {
    const response = await post(token);
    const urn = response.headers.get('x-restli-id') || response.data?.id || '';
    if (!urn) throw new PermanentError('LinkedIn created the post but returned no x-restli-id');
    return {
      id: urn,
      url: `https://www.linkedin.com/feed/update/${urn}/`,
    };
  } catch (error) {
    if (error.status === 401 && env.LINKEDIN_REFRESH_TOKEN) {
      token = await refreshAccessToken({ env, persistEnv });
      const response = await post(token);
      const urn = response.headers.get('x-restli-id') || response.data?.id || '';
      if (!urn) throw new PermanentError('LinkedIn created the post but returned no x-restli-id');
      return { id: urn, url: `https://www.linkedin.com/feed/update/${urn}/` };
    }
    if (error.status === 401) {
      throw new PermanentError('LinkedIn rejected the token (401). Run `crosspost auth linkedin`.', { cause: error });
    }
    if (error.status === 403) {
      throw new PermanentError(
        'LinkedIn refused the post (403). Confirm the app has w_member_social and the member granted it.',
        { cause: error },
      );
    }
    if (error.status === 426) {
      throw new PermanentError(
        `LinkedIn API version ${apiVersion(env)} is sunset. Set LINKEDIN_API_VERSION to a newer YYYYMM in .env.`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function check({ env, persistEnv, logger }) {
  const token = await accessToken({ env, persistEnv, logger });
  const info = await fetchUserInfo(token);
  return {
    account: info.name || info.sub,
    detail: info.sub ? `urn:li:person:${info.sub}` : undefined,
  };
}
