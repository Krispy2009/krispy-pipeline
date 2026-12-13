import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Writes a launcher state file (the ledger, the cursor, the active claims) so that what a caller was told is on disk
 * survives a power cut (#64). The text goes to a temp file with owner-only permissions, is flushed, and replaces the
 * file with a rename. The directory is then flushed too, so the rename itself isn't lost. Without the two flushes a
 * power cut can leave an empty file, or an old one, after the write was reported as done.
 *
 * Flushing the directory is best effort: some platforms and file systems refuse it, and the file is already safe there.
 */

export interface WriteStateOptions {
  /** Permissions for the directory if it has to be created. Default: the process's own umask. */
  dirMode?: number;
}

export async function writeStateFile(file: string, text: string, options: WriteStateOptions = {}): Promise<void> {
  const directory = dirname(file);
  await mkdir(directory, { recursive: true, ...(options.dirMode === undefined ? {} : { mode: options.dirMode }) });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // The rename is done; only its flush isn't guaranteed here.
  }
}
