import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DIR_NAME = '.ledger';

export function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function getGlobalLedgerDir() {
  return path.join(getDshHome(), 'ledger');
}

export function getGlobalTrustPath() {
  const dir = getGlobalLedgerDir();
  return {
    dir,
    trustPath: path.join(dir, 'trust.json'),
    trustLockPath: path.join(dir, 'trust.lock')
  };
}

export function getGlobalLessonsPath() {
  const dir = getGlobalLedgerDir();
  return {
    dir,
    lessonsPath: path.join(dir, 'lessons.jsonl'),
    lessonsLockPath: path.join(dir, 'lessons.lock')
  };
}

/**
 * Walk upward from startDir to find a directory containing `dirName`.
 */
export function findProjectRoot(startDir, dirName = DEFAULT_DIR_NAME) {
  let current = path.resolve(startDir || process.cwd());
  while (true) {
    const candidate = path.join(current, dirName);
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isDirectory()) {
          return current;
        }
      } catch {
        // Ignore stat errors and continue walking up
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function resolveProjectPaths(projectRoot, dirName = DEFAULT_DIR_NAME) {
  const ledgerDir = path.join(projectRoot, dirName);
  return {
    projectRoot,
    ledgerDir,
    eventsPath: path.join(ledgerDir, 'events.jsonl'),
    eventsLockPath: path.join(ledgerDir, 'events.lock'),
    configPath: path.join(ledgerDir, 'config.json'),
    configLockPath: path.join(ledgerDir, 'config.lock'),
    viewsDir: path.join(ledgerDir, 'views'),
    viewsJsonPath: path.join(ledgerDir, 'views.json')
  };
}
