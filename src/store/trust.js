import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { writeJsonAtomic } from './atomic.js';
import { withLock } from './lock.js';
import { getGlobalTrustPath } from './paths.js';

async function canonicalizeRoot(projectRoot) {
  return fs.realpath(projectRoot);
}

async function readTrustFile(trustPath) {
  try {
    const raw = await fs.readFile(trustPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
      return parsed;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // Corrupt trust file -> treat as empty (fail closed: untrusted)
    }
  }
  return { v: 1, projects: {} };
}

export async function isTrusted(projectRoot) {
  const { trustPath } = getGlobalTrustPath();
  let realRoot;
  try {
    realRoot = await canonicalizeRoot(projectRoot);
  } catch {
    return false;
  }
  const data = await readTrustFile(trustPath);
  return Boolean(data.projects[realRoot]);
}

export function isTrustedSync(projectRoot) {
  const { trustPath } = getGlobalTrustPath();
  let realRoot;
  try {
    realRoot = fsSync.realpathSync(projectRoot);
  } catch {
    return false;
  }
  try {
    const raw = fsSync.readFileSync(trustPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
      return Boolean(parsed.projects[realRoot]);
    }
  } catch {
    // Missing or corrupt trust file -> fail closed (untrusted)
  }
  return false;
}

export async function trustProject(projectRoot, lockOptions = {}) {
  const { trustPath, trustLockPath } = getGlobalTrustPath();
  const realRoot = await canonicalizeRoot(projectRoot);
  return withLock(trustLockPath, async () => {
    const data = await readTrustFile(trustPath);
    data.projects[realRoot] = {
      trustedAt: new Date().toISOString()
    };
    await writeJsonAtomic(trustPath, data);
    return realRoot;
  }, lockOptions);
}

export async function untrustProject(projectRoot, lockOptions = {}) {
  const { trustPath, trustLockPath } = getGlobalTrustPath();
  const realRoot = await canonicalizeRoot(projectRoot);
  return withLock(trustLockPath, async () => {
    const data = await readTrustFile(trustPath);
    delete data.projects[realRoot];
    await writeJsonAtomic(trustPath, data);
    return realRoot;
  }, lockOptions);
}
