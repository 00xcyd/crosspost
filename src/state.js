import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const STATE_FILE = 'state.json';
const LOCK_FILE = 'run.lock';
const STATUS_FILE = 'status.json';
const STALE_LOCK_MS = 30 * 60 * 1000;

export function emptyState() {
  return { version: 1, posts: {} };
}

export async function loadState(stateDir) {
  try {
    const raw = await readFile(join(stateDir, STATE_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.posts) return emptyState();
    return { version: 1, posts: parsed.posts };
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    if (error instanceof SyntaxError) {
      throw new Error(`state/${STATE_FILE} is corrupt; move it aside to start fresh (${error.message})`);
    }
    throw error;
  }
}

export async function saveState(stateDir, state) {
  await mkdir(stateDir, { recursive: true });
  const target = join(stateDir, STATE_FILE);
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, target);
}

export async function writeStatus(stateDir, status) {
  await mkdir(stateDir, { recursive: true });
  const target = join(stateDir, STATUS_FILE);
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, target);
}

export async function readStatus(stateDir) {
  try {
    return JSON.parse(await readFile(join(stateDir, STATUS_FILE), 'utf8'));
  } catch {
    return null;
  }
}

export async function acquireLock(stateDir) {
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, LOCK_FILE);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), {
        flag: 'wx',
        mode: 0o600,
      });
      return async () => {
        try {
          const current = JSON.parse(await readFile(path, 'utf8'));
          if (current.pid === process.pid) await unlink(path);
        } catch {
          // already gone
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = null;
      try {
        holder = JSON.parse(await readFile(path, 'utf8'));
      } catch {
        // unreadable lock counts as stale
      }
      const age = holder?.at ? Date.now() - Date.parse(holder.at) : Infinity;
      const alive = holder?.pid ? isAlive(holder.pid) : false;
      if (alive && age < STALE_LOCK_MS) return null;
      try {
        await unlink(path);
      } catch {
        // raced with another process
      }
    }
  }
  return null;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function getRecord(state, postId, platform) {
  state.posts[postId] ??= { platforms: {} };
  state.posts[postId].platforms ??= {};
  state.posts[postId].platforms[platform] ??= { status: 'pending', attempts: 0 };
  return state.posts[postId].platforms[platform];
}

export function postStatuses(state, post) {
  const record = state.posts[post.id];
  return post.platforms.map((platform) => ({
    platform,
    ...(record?.platforms?.[platform] ?? { status: 'pending', attempts: 0 }),
  }));
}
