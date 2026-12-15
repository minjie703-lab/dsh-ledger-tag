import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { writeJsonAtomic } from './atomic.js';
import { withLock } from './lock.js';

export const DEFAULT_CONFIG = {
  dirName: '.ledger',
  injectMaxChars: 1500,
  maxTags: 5,
  lang: 'zh-CN',
  title: '',
  lessons: {
    enabled: false,
    globalEnabled: false
  },
  glossary: {
    enabled: false,
    path: 'GLOSSARY.md'
  }
};

function mergeConfig(base, override) {
  if (!override || typeof override !== 'object') return { ...base };
  return {
    ...base,
    ...override,
    lessons: {
      ...(base.lessons || {}),
      ...(override.lessons || {})
    },
    glossary: {
      ...(base.glossary || {}),
      ...(override.glossary || {})
    }
  };
}

/**
 * Read project config.json fresh on every call; project settings override global settings.
 */
export async function readProjectConfig(configPath, globalConfig = {}) {
  const base = mergeConfig(DEFAULT_CONFIG, globalConfig);
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const projectCfg = JSON.parse(raw);
    return mergeConfig(base, projectCfg);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return base;
    }
    // If project config is unreadable/corrupt, fall back to base without crashing
    return base;
  }
}

export function readProjectConfigSync(configPath, globalConfig = {}) {
  const base = mergeConfig(DEFAULT_CONFIG, globalConfig);
  try {
    const raw = fsSync.readFileSync(configPath, 'utf8');
    const projectCfg = JSON.parse(raw);
    return mergeConfig(base, projectCfg);
  } catch {
    return base;
  }
}

export async function readRawProjectConfig(configPath) {
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    throw err;
  }
}

export async function writeProjectConfig(configPath, configLockPath, data, lockOptions = {}) {
  return withLock(configLockPath, async () => {
    await writeJsonAtomic(configPath, data);
  }, lockOptions);
}

export async function updateProjectConfig(configPath, configLockPath, patch, lockOptions = {}) {
  return withLock(configLockPath, async () => {
    const current = await readRawProjectConfig(configPath);
    const updated = mergeConfig(current, patch);
    await writeJsonAtomic(configPath, updated);
    return updated;
  }, lockOptions);
}
