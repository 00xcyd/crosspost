import { TransientError } from './errors.js';

export class HttpError extends Error {
  constructor({ url, status, statusText, data, headers }) {
    const detail = formatDetail(data);
    super(`HTTP ${status} ${statusText || ''}${detail ? ` — ${detail}` : ''} (${safeUrl(url)})`);
    this.name = 'HttpError';
    this.status = status;
    this.statusText = statusText;
    this.data = data;
    this.retryable = status === 408 || status === 425 || status === 429 || status >= 500;
    this.retryAfterMs = parseRetryAfter(headers);
  }
}

function formatDetail(data) {
  if (data === null || data === undefined || data === '') return '';
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return text.length > 700 ? `${text.slice(0, 700)}…` : text;
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch {
    return String(value);
  }
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

export async function httpJson(url, options = {}) {
  const { method = 'GET', headers = {}, body, timeout = 45_000 } = options;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const reason = error?.cause?.message || error?.message || String(error);
    throw new TransientError(`network error calling ${safeUrl(url)}: ${reason}`, { cause: error });
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!response.ok) {
    throw new HttpError({
      url,
      status: response.status,
      statusText: response.statusText,
      data,
      headers: response.headers,
    });
  }

  return { data, status: response.status, headers: response.headers };
}

export function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}
