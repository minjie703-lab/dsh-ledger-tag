import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Atomically write text to a file via a sibling temp file + rename.
 */
export async function writeTextAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export async function writeJsonAtomic(filePath, data) {
  const json = JSON.stringify(data, null, 2) + '\n';
  return writeTextAtomic(filePath, json);
}
