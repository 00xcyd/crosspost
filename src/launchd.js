import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function launchdLabel(root) {
  const base = root.split('/').filter(Boolean).pop() || 'crosspost';
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'crosspost';
  const hash = createHash('sha1').update(root).digest('hex').slice(0, 6);
  return `com.crosspost.${slug}-${hash}`;
}

export function plistPath(label) {
  return join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export async function resolveNodePath() {
  try {
    const { stdout } = await exec('/usr/bin/which', ['node']);
    const found = stdout.trim();
    if (found) return found;
  } catch {
    // fall through
  }
  return process.execPath;
}

export async function installLaunchd({ config, nodePath, logger }) {
  const label = launchdLabel(config.root);
  const target = plistPath(label);
  const uid = process.getuid();
  await mkdir(dirname(target), { recursive: true });
  await mkdir(config.logsDir, { recursive: true });

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(join(config.root, 'src', 'cli.js'))}</string>
    <string>run</string>
    <string>--quiet</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(config.root)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${config.intervalSeconds}</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(config.logsDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(config.logsDir, 'launchd.err.log'))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(`${dirname(nodePath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`)}</string>
  </dict>
</dict>
</plist>
`;

  await writeFile(target, plist, { mode: 0o644 });

  await exec('launchctl', ['bootout', `gui/${uid}/${label}`]).catch(() => {});
  try {
    await exec('launchctl', ['bootstrap', `gui/${uid}`, target]);
  } catch (error) {
    try {
      await exec('launchctl', ['load', '-w', target]);
    } catch (legacyError) {
      throw new Error(
        `could not load the LaunchAgent: ${legacyError.stderr || legacyError.message || error.message}`,
      );
    }
  }

  await exec('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`]).catch(() => {});
  logger?.info(`Installed ${label} at ${target}`);
  return { label, path: target };
}

export async function uninstallLaunchd({ config, logger }) {
  const label = launchdLabel(config.root);
  const target = plistPath(label);
  const uid = process.getuid();
  await exec('launchctl', ['bootout', `gui/${uid}/${label}`]).catch(() => {});
  try {
    await unlink(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  logger?.info(`Removed ${label}`);
  return { label, path: target };
}

export async function launchdLoaded(root) {
  const label = launchdLabel(root);
  const uid = process.getuid();
  try {
    await exec('launchctl', ['print', `gui/${uid}/${label}`]);
    return { label, loaded: true };
  } catch {
    return { label, loaded: false };
  }
}

export async function readPlist(root) {
  const label = launchdLabel(root);
  try {
    return await readFile(plistPath(label), 'utf8');
  } catch {
    return null;
  }
}
