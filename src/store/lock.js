import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { t } from '../i18n/index.js';

const inProcessQueues = new Map();

function enqueueInProcess(lockKey, fn) {
  const prev = inProcessQueues.get(lockKey) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {},
    () => {}
  ).finally(() => {
    if (inProcessQueues.get(lockKey) === tail) {
      inProcessQueues.delete(lockKey);
    }
  });
  inProcessQueues.set(lockKey, tail);
  return next;
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function readLockInfo(lockPath) {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Ignore unreadable or malformed lock file
  }
  return null;
}

function formatHolder(info, lang) {
  if (!info) return t(lang, 'err.lock_holder_unknown');
  return `pid=${info.pid ?? '?'} host=${info.hostname ?? '?'} since=${info.acquiredIso ?? info.acquiredAt ?? '?'}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire a cross-process lock file using exclusive creation (`wx`),
 * serialized in-process via a Promise queue.
 */
export async function withLock(lockPath, fn, options = {}) {
  const resolved = path.resolve(lockPath);
  return enqueueInProcess(resolved, async () => {
    const timeoutMs = options.timeoutMs ?? 5000;
    const staleMs = options.staleMs ?? 30000;
    const lang = options.lang ?? 'zh-CN';
    const token = crypto.randomUUID();
    const start = Date.now();
    let attempt = 0;

    await fs.mkdir(path.dirname(resolved), { recursive: true });

    while (true) {
      const now = Date.now();
      const payload = {
        pid: process.pid,
        hostname: os.hostname(),
        acquiredAt: now,
        acquiredIso: new Date(now).toISOString(),
        token
      };

      try {
        const fd = await fs.open(resolved, 'wx');
        try {
          await fd.writeFile(JSON.stringify(payload), 'utf8');
        } finally {
          await fd.close();
        }
        break;
      } catch (err) {
        // On Windows, NTFS pending-delete during concurrent unlink/open('wx') can yield EPERM
        if (err?.code !== 'EEXIST' && err?.code !== 'EPERM') {
          throw err;
        }

        const info = await readLockInfo(resolved);
        const age = info && typeof info.acquiredAt === 'number' ? Date.now() - info.acquiredAt : 0;

        // Stale lock preemption: age > 30s AND same host AND pid dead
        if (
          info &&
          age > staleMs &&
          info.hostname === os.hostname() &&
          !isPidAlive(info.pid)
        ) {
          // Re-read to confirm it's still the exact same stale lock before unlinking
          const recheck = await readLockInfo(resolved);
          if (
            recheck &&
            recheck.pid === info.pid &&
            recheck.hostname === info.hostname &&
            recheck.acquiredAt === info.acquiredAt &&
            recheck.token === info.token
          ) {
            try {
              await fs.unlink(resolved);
            } catch (unlinkErr) {
              if (unlinkErr?.code !== 'ENOENT') throw unlinkErr;
            }
            continue;
          }
        }

        const elapsed = Date.now() - start;
        if (elapsed >= timeoutMs) {
          const holder = formatHolder(info, lang);
          throw new Error(t(lang, 'err.lock_timeout', {
            lockPath: resolved,
            timeoutMs,
            holder
          }));
        }

        attempt += 1;
        const base = Math.min(80, 10 * Math.pow(1.4, Math.min(attempt, 8)));
        const jitter = Math.random() * 25;
        const waitMs = Math.min(base + jitter, timeoutMs - elapsed);
        if (waitMs > 0) {
          await sleep(waitMs);
        }
      }
    }

    try {
      return await fn();
    } finally {
      try {
        const current = await readLockInfo(resolved);
        if (!current || current.token === token) {
          await fs.unlink(resolved);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          // Best-effort cleanup; do not mask primary result/error
        }
      }
    }
  });
}
