import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { URL } from 'node:url';
import { httpJson } from './http.js';
import { ConfigError, PermanentError } from './errors.js';
import { escapeHtml } from './util.js';

const LINKEDIN_AUTH = 'https://www.linkedin.com/oauth/v2/authorization';
const LINKEDIN_TOKEN = 'https://www.linkedin.com/oauth/v2/accessToken';
const X_AUTH = 'https://x.com/i/oauth2/authorize';
const X_TOKEN = 'https://api.x.com/2/oauth2/token';

function randomState() {
  return randomBytes(24).toString('base64url');
}

function decodeEntities(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

function openBrowser(url) {
  if (process.platform !== 'darwin') return;
  try {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    // the URL is printed anyway
  }
}

function page(title, message) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
body { font: 16px/1.5 -apple-system, system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #0f172a; color: #e2e8f0; }
main { max-width: 34rem; padding: 2rem; text-align: center; }
h1 { font-size: 1.4rem; }
code { background: #1e293b; padding: .1rem .3rem; border-radius: .25rem; }
</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${message}</p></main></body></html>`;
}

function waitForCode({ redirectUri, expectedState, timeoutMs = 5 * 60 * 1000 }) {
  const redirect = new URL(redirectUri);
  if (!['localhost', '127.0.0.1', '::1'].includes(redirect.hostname)) {
    throw new ConfigError(`OAuth redirect URI must use localhost, got ${redirect.hostname}`);
  }
  const port = Number(redirect.port || 80);

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;

    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      if (error) reject(error);
      else resolve(code);
    };

    const server = http.createServer((request, response) => {
      let requestUrl;
      try {
        requestUrl = new URL(request.url, `http://${request.headers.host || redirect.host}`);
      } catch {
        response.writeHead(400);
        response.end('Bad request');
        return;
      }

      if (requestUrl.pathname !== redirect.pathname) {
        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.end('Not found');
        return;
      }
      if (settled) {
        response.writeHead(200, { 'Content-Type': 'text/html' });
        response.end(page('Already handled', 'You can close this window.'));
        return;
      }

      const error = requestUrl.searchParams.get('error');
      const description = decodeEntities(
        requestUrl.searchParams.get('error_description') || error,
      );
      const code = requestUrl.searchParams.get('code');
      const state = requestUrl.searchParams.get('state');

      if (error) {
        response.writeHead(400, { 'Content-Type': 'text/html' });
        response.end(page('Authorization failed', escapeHtml(description)), () =>
          finish(new Error(`authorization failed: ${description}`)),
        );
        return;
      }
      if (!code) {
        response.writeHead(400, { 'Content-Type': 'text/html' });
        response.end(page('Missing code', 'The provider did not send an authorization code.'));
        return;
      }
      if (state !== expectedState) {
        response.writeHead(400, { 'Content-Type': 'text/html' });
        response.end(page('State mismatch', 'This callback did not match the request. Try again.'), () =>
          finish(new Error('OAuth state did not match; the callback may be stale or forged')),
        );
        return;
      }

      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(
        page('Authorized', 'Crosspost can close this window and finish setup.'),
        () => finish(null, code),
      );
    });

    timer = setTimeout(() => finish(new Error('timed out waiting for the OAuth callback')), timeoutMs);
    server.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ConfigError(`could not listen on ${redirect.hostname}:${port} — ${error.message}`));
    });
    server.listen(port, redirect.hostname);
  });
}

export async function authLinkedIn({ env, persistEnv, logger }) {
  for (const key of ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET']) {
    if (!env[key]) throw new ConfigError(`${key} is missing from .env`);
  }
  const redirectUri = env.LINKEDIN_REDIRECT_URI || 'http://localhost:8788/callback';
  const scopes = env.LINKEDIN_SCOPES || 'openid profile w_member_social';
  const state = randomState();

  const authorize = new URL(LINKEDIN_AUTH);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', env.LINKEDIN_CLIENT_ID);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('scope', scopes);
  authorize.searchParams.set('state', state);

  const codePromise = waitForCode({ redirectUri, expectedState: state });
  logger?.info(`Opening LinkedIn authorization. If the browser does not open, visit:\n${authorize.toString()}`);
  openBrowser(authorize.toString());
  let code;
  try {
    code = await codePromise;
  } catch (error) {
    if (/scope.*not authorized|invalid_scope|openid/i.test(error.message)) {
      throw new ConfigError(
        'LinkedIn rejected the "openid" scope. In your LinkedIn app, open the Products tab and request "Sign In with LinkedIn using OpenID Connect" as well as "Share on LinkedIn", then retry. If the app is associated with "Member Data Portability (Member-only default Company Page)", create a new app and choose "Default Company Page for Individual Developer".',
      );
    }
    throw error;
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: env.LINKEDIN_CLIENT_ID,
    client_secret: env.LINKEDIN_CLIENT_SECRET,
  });

  const { data } = await httpJson(LINKEDIN_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  if (!data?.access_token) {
    throw new PermanentError(`LinkedIn did not return an access token: ${JSON.stringify(data).slice(0, 300)}`);
  }

  const updates = {
    LINKEDIN_ACCESS_TOKEN: data.access_token,
    LINKEDIN_TOKEN_EXPIRES_AT: String(Date.now() + Number(data.expires_in || 5184000) * 1000),
  };
  if (data.refresh_token) updates.LINKEDIN_REFRESH_TOKEN = data.refresh_token;

  let account = 'LinkedIn member';
  let author = '';
  try {
    const { data: info } = await httpJson('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${data.access_token}` },
    });
    if (info?.sub) {
      author = `urn:li:person:${info.sub}`;
      updates.LINKEDIN_AUTHOR_URN = author;
      account = info.name || info.sub;
    }
  } catch (error) {
    logger?.warn(`Saved the token, but could not read /v2/userinfo: ${error.message}`);
  }

  await persistEnv(updates);
  return {
    account,
    detail: author || undefined,
    warnings: data.refresh_token
      ? []
      : ['No refresh token was issued; this access token lasts about 60 days. Re-run auth linkedin before it expires.'],
  };
}

export async function authReddit({ env, persistEnv, logger }) {
  for (const key of ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET']) {
    if (!env[key]) throw new ConfigError(`${key} is missing from .env`);
  }
  const redirectUri = env.REDDIT_REDIRECT_URI || 'http://localhost:8790/callback';
  const state = randomState();

  const authorize = new URL('https://www.reddit.com/api/v1/authorize');
  authorize.searchParams.set('client_id', env.REDDIT_CLIENT_ID);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('duration', 'permanent');
  authorize.searchParams.set('scope', 'identity read submit');

  const codePromise = waitForCode({ redirectUri, expectedState: state });
  logger?.info(`Opening Reddit authorization. If the browser does not open, visit:\n${authorize.toString()}`);
  openBrowser(authorize.toString());
  const code = await codePromise;

  const ua = env.REDDIT_USER_AGENT ||
    `macos:crosspost:1.0.0${env.REDDIT_USERNAME ? ` (by /u/${env.REDDIT_USERNAME})` : ''}`;

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });

  const { data } = await httpJson('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${env.REDDIT_CLIENT_ID}:${env.REDDIT_CLIENT_SECRET}`).toString('base64')}`,
      'User-Agent': ua,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });

  if (!data?.access_token) {
    throw new PermanentError(
      `Reddit did not return an access token: ${JSON.stringify(data).slice(0, 300)}`,
    );
  }
  if (!data.refresh_token) {
    throw new PermanentError(
      'Reddit did not return a refresh token. Use a web app and keep duration=permanent, or fall back to the password grant.',
    );
  }

  const updates = { REDDIT_REFRESH_TOKEN: data.refresh_token };
  let account = 'Reddit account';
  try {
    const { data: me } = await httpJson('https://oauth.reddit.com/api/v1/me', {
      headers: { Authorization: `Bearer ${data.access_token}`, 'User-Agent': ua },
    });
    if (me?.name) {
      account = `u/${me.name}`;
      updates.REDDIT_USERNAME = me.name;
    }
  } catch (error) {
    logger?.warn(`Saved the refresh token, but could not read /api/v1/me: ${error.message}`);
  }

  await persistEnv(updates);
  return {
    account,
    detail: 'refresh token saved',
    warnings: [],
  };
}

export async function authX({ env, persistEnv, logger }) {
  if (!env.X_CLIENT_ID) throw new ConfigError('X_CLIENT_ID is missing from .env');
  const redirectUri = env.X_REDIRECT_URI || 'http://localhost:8789/callback';
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomState();

  const authorize = new URL(X_AUTH);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', env.X_CLIENT_ID);
  authorize.searchParams.set('redirect_uri', redirectUri);
  authorize.searchParams.set('scope', 'tweet.read tweet.write users.read offline.access');
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('code_challenge', challenge);
  authorize.searchParams.set('code_challenge_method', 'S256');

  const codePromise = waitForCode({ redirectUri, expectedState: state });
  logger?.info(`Opening X authorization. If the browser does not open, visit:\n${authorize.toString()}`);
  openBrowser(authorize.toString());
  const code = await codePromise;

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (env.X_CLIENT_SECRET) {
    headers.Authorization = `Basic ${Buffer.from(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`).toString('base64')}`;
  } else {
    form.set('client_id', env.X_CLIENT_ID);
  }

  const { data } = await httpJson(X_TOKEN, {
    method: 'POST',
    headers,
    body: form.toString(),
  });

  if (!data?.access_token) {
    throw new PermanentError(`X did not return an access token: ${JSON.stringify(data).slice(0, 300)}`);
  }

  const updates = {
    X_USER_ACCESS_TOKEN: data.access_token,
    X_TOKEN_EXPIRES_AT: String(Date.now() + Number(data.expires_in || 7200) * 1000),
  };
  if (data.refresh_token) updates.X_REFRESH_TOKEN = data.refresh_token;

  let account = 'X account';
  try {
    const { data: me } = await httpJson('https://api.x.com/2/users/me', {
      headers: { Authorization: `Bearer ${data.access_token}` },
    });
    if (me?.data?.username) account = `@${me.data.username}`;
  } catch (error) {
    logger?.warn(`Saved the token, but could not read /2/users/me: ${error.message}`);
  }

  await persistEnv(updates);
  return {
    account,
    detail: 'OAuth 2.0 user token',
    warnings: data.refresh_token
      ? []
      : ['No refresh token was issued. Check that the app allows offline.access; otherwise re-auth when the 2-hour token expires.'],
  };
}
