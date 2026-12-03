import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseList } from './util.js';
import { parseWhen } from './time.js';

export const ALL_PLATFORMS = ['x', 'bluesky', 'linkedin', 'reddit'];
const ALIASES = { twitter: 'x', bsky: 'bluesky', li: 'linkedin' };
const SECTION_NAMES = new Set([...ALL_PLATFORMS, ...Object.keys(ALIASES)]);

export function parsePost(text, filename = 'post.md', options = {}) {
  const defaultPlatforms = options.defaultPlatforms ?? ALL_PLATFORMS;
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0]?.trim() !== '---') {
    throw new Error(`${filename}: missing frontmatter (the file must start with ---)`);
  }

  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      closing = index;
      break;
    }
  }
  if (closing === -1) throw new Error(`${filename}: frontmatter is never closed with ---`);

  const meta = {};
  for (const rawLine of lines.slice(1, closing)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) throw new Error(`${filename}: frontmatter line is not key: value → ${line}`);
    const key = line.slice(0, colon).trim().toLowerCase();
    let value = line.slice(colon + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }

  const bodyLines = lines.slice(closing + 1);
  const sections = {};
  let current = null;
  let buffer = [];

  const flush = () => {
    if (current) {
      if (sections[current] !== undefined) {
        throw new Error(`${filename}: duplicate [${current}] section`);
      }
      sections[current] = buffer.join('\n').trim();
    }
  };

  const defaultLines = [];
  for (const line of bodyLines) {
    const section = /^\[([a-z]+)\]\s*$/i.exec(line.trim());
    if (section && SECTION_NAMES.has(section[1].toLowerCase())) {
      if (current === null) {
        // Everything before the first section is the default body.
      } else {
        flush();
      }
      current = ALIASES[section[1].toLowerCase()] ?? section[1].toLowerCase();
      buffer = [];
      continue;
    }
    if (current === null) defaultLines.push(line);
    else buffer.push(line);
  }
  flush();

  const id = (meta.id || filename.replace(/\.md$/i, '')).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(`${filename}: id "${id}" must use letters, numbers, dots, dashes, or underscores`);
  }

  const requested =
    meta.platforms === undefined ? [...defaultPlatforms] : parseList(meta.platforms);
  const platforms = [...new Set(requested.map((name) => ALIASES[name] ?? name))];
  for (const platform of platforms) {
    if (!ALL_PLATFORMS.includes(platform)) {
      throw new Error(`${filename}: unknown platform "${platform}" (use ${ALL_PLATFORMS.join(', ')})`);
    }
  }

  const publishAt = parseWhen(meta.publish_at);
  const post = {
    id,
    file: filename,
    meta,
    platforms,
    publishAt,
    body: defaultLines.join('\n').trim(),
    sections,
  };
  post.content = resolveContent(post);
  return post;
}

export function resolveContent(post) {
  const fallback = post.body.trim();
  const section = (name) => {
    const value = post.sections?.[name];
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  };

  const redditKindRaw = (post.meta.reddit_kind || '').toLowerCase();
  const redditKind = redditKindRaw || (post.meta.reddit_url ? 'link' : 'self');
  const redditBody = section('reddit');
  const redditTitle = (post.meta.reddit_title || firstNonEmptyLine(redditBody) || post.id).trim();

  return {
    x: section('x'),
    bluesky: section('bluesky'),
    linkedin: section('linkedin'),
    reddit: {
      title: redditTitle,
      body: redditBody,
      subreddit: (post.meta.reddit_subreddit || '').replace(/^\/?r\//i, '').trim(),
      kind: redditKind,
      url: (post.meta.reddit_url || '').trim(),
      flairId: (post.meta.reddit_flair_id || '').trim(),
      nsfw: /^(1|true|yes)$/i.test(post.meta.reddit_nsfw || ''),
      spoiler: /^(1|true|yes)$/i.test(post.meta.reddit_spoiler || ''),
    },
  };
}

function firstNonEmptyLine(text) {
  return (
    String(text)
      .split('\n')
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find(Boolean) || ''
  );
}

export async function loadPosts(postsDir, options = {}) {
  let entries;
  try {
    entries = await readdir(postsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();

  const posts = [];
  const seen = new Map();
  for (const file of files) {
    const text = await readFile(join(postsDir, file), 'utf8');
    const post = parsePost(text, file, options);
    if (seen.has(post.id)) {
      throw new Error(`duplicate post id "${post.id}" in ${seen.get(post.id)} and ${file}`);
    }
    seen.set(post.id, file);
    posts.push(post);
  }

  posts.sort((a, b) => {
    if (a.publishAt && b.publishAt) return a.publishAt - b.publishAt || a.id.localeCompare(b.id);
    if (a.publishAt) return -1;
    if (b.publishAt) return 1;
    return a.id.localeCompare(b.id);
  });
  return posts;
}

export function postSummary(post) {
  const primary = post.content.reddit?.title || firstNonEmptyLine(post.body) || '(empty)';
  return primary;
}
