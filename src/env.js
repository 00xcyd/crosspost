import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function parseDotenv(text) {
  const result = {};
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.replace(/^export\s+/, '');
    const eq = withoutExport.indexOf('=');
    if (eq === -1) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replaceAll('\\n', '\n').replaceAll('\\"', '"');
    } else {
      const hash = value.indexOf(' #');
      if (hash !== -1) value = value.slice(0, hash).trim();
    }
    result[key] = value;
  }
  return result;
}

export async function loadEnvFile(path) {
  try {
    return parseDotenv(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function formatValue(value) {
  const text = String(value ?? '');
  if (/^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*$/.test(text)) return text;
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
}

export async function saveEnvValues(path, updates) {
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const pending = new Map(Object.entries(updates).map(([key, value]) => [key, formatValue(value)]));
  const lines = text.split(/\r?\n/);
  const seen = new Set();

  const output = lines.map((line) => {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match) return line;
    const key = match[1];
    if (!pending.has(key)) return line;
    seen.add(key);
    return `${key}=${pending.get(key)}`;
  });

  for (const [key, value] of pending) {
    if (seen.has(key)) continue;
    if (output.length && output.at(-1) !== '') output.push('');
    output.push(`${key}=${value}`);
  }

  const body = `${output.join('\n').replace(/\n+$/, '')}\n`;
  const temp = `${path}.tmp-${process.pid}`;
  await writeFile(temp, body, { mode: 0o600 });
  await rename(temp, path);
  await chmod(path, 0o600);
  return path;
}

export function envFileDir(path) {
  return dirname(path);
}
