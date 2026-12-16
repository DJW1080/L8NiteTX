import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OperationError } from './operation-error.mjs';
import { createCommitQueue } from './operation-queue.mjs';

const sources = new Set(['vinyl', 'tape', 'cd', 'aux', 'other']);

// Load once at startup. Serving audio manifests must never wait on a file read.
export function createStudioSource(directory) {
  const file = join(directory, 'studio-source.json');
  const commit = createCommitQueue();
  let current = 'vinyl';
  try {
    const info = lstatSync(file);
    if (info.isFile() && info.size <= 1024) {
      const saved = JSON.parse(readFileSync(file, 'utf8'))?.studioSource;
      if (sources.has(saved)) current = saved;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not read the studio source. Using vinyl.');
  }

  function save(studioSource) {
    if (!sources.has(studioSource)) throw new OperationError(400, 'Choose a valid studio source.');
    return commit(async () => {
      const temporary = join(directory, `.studio-source-${randomUUID()}.tmp`);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, `${JSON.stringify({ studioSource })}\n`, { mode: 0o600, flag: 'wx' });
        await rename(temporary, file);
        current = studioSource;
        return { studioSource };
      } catch (error) {
        await unlink(temporary).catch(() => {});
        if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
          throw new OperationError(507, 'The radio server is out of space.');
        }
        throw new OperationError(503, 'The studio source could not be saved.');
      }
    });
  }

  return { get: () => current, save };
}
