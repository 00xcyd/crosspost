const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;

export function parseWhen(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text || /^(draft|null|none)$/i.test(text)) return null;

  const local = LOCAL_DATE_TIME.exec(text);
  if (local) {
    const [, year, month, day, hour = '00', minute = '00'] = local;
    const date = new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      0,
      0,
    );
    if (
      date.getFullYear() !== Number(year) ||
      date.getMonth() !== Number(month) - 1 ||
      date.getDate() !== Number(day) ||
      date.getHours() !== Number(hour) ||
      date.getMinutes() !== Number(minute)
    ) {
      throw new Error(`invalid publish_at date: ${text}`);
    }
    return date;
  }

  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new Error(`invalid publish_at date: ${text} (use 2026-11-26 09:00 or an ISO 8601 timestamp)`);
  }
  return new Date(parsed);
}

export function formatWhen(date) {
  if (!date) return 'draft';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function relativeWhen(date, now = new Date()) {
  if (!date) return 'draft';
  const diff = date.getTime() - now.getTime();
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  let value;
  if (abs < minute) value = 'now';
  else if (abs < hour) value = `${Math.round(abs / minute)}m`;
  else if (abs < day) value = `${Math.round(abs / hour)}h`;
  else value = `${Math.round(abs / day)}d`;
  if (value === 'now') return 'now';
  return diff > 0 ? `in ${value}` : `${value} ago`;
}

export function localTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
}
