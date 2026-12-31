import { FileSystem, BaseDir } from '@/types/system';

/** A browser-cache quota error can be wrapped by the JSON persistence layer.
 * Name-based recognition also supports DOMExceptions from another realm. */
export const isLocalStorageQuotaError = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    if ('name' in error && error.name === 'QuotaExceededError') return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
};


async function loadJSONFile(
  fs: FileSystem,
  path: string,
  base: BaseDir,
): Promise<{ success: boolean; data?: unknown; error?: unknown; readFailed?: boolean }> {
  try {
    const txt = await fs.readFile(path, base, 'text');
    if (!txt || typeof txt !== 'string' || txt.trim().length === 0) {
      return { success: false, error: 'File is empty or invalid' };
    }
    try {
      const data = JSON.parse(txt as string);
      return { success: true, data };
    } catch (parseError) {
      return { success: false, error: `JSON parse error: ${parseError}` };
    }
  } catch (error) {
    return { success: false, error, readFailed: true };
  }
}

/**
 * Safely loads a JSON file with automatic backup fallback.
 * If the main file is corrupted, attempts to load from backup.
 */
export async function safeLoadJSON<T>(
  fs: FileSystem,
  filename: string,
  base: BaseDir,
  defaultValue: T,
  validate?: (value: unknown) => boolean,
): Promise<T> {
  const backupFilename = `${filename}.bak`;

  const mainResult = await loadJSONFile(fs, filename, base);
  if (mainResult.success && (!validate || validate(mainResult.data))) {
    return mainResult.data as T;
  }

  // Never repair a transient I/O failure with a potentially older backup.
  if (validate && mainResult.readFailed && (await fs.exists(filename, base))) {
    throw mainResult.error;
  }

  const backupResult = await loadJSONFile(fs, backupFilename, base);
  if (backupResult.success && (!validate || validate(backupResult.data))) {
    try {
      const backupData = JSON.stringify(backupResult.data, null, 2);
      await fs.writeFile(filename, base, backupData);
    } catch (error) {
      console.info(`Failed to restore ${filename} from backup:`, error);
    }
    return backupResult.data as T;
  }

  // A new file is the only safe reason to start a validated store empty.
  // In particular, a transient read/parse failure must not authorize a save
  // that replaces the existing library and its backup with an empty floor.
  if (validate && ((await fs.exists(filename, base)) || (await fs.exists(backupFilename, base)))) {
    throw new Error(`Unable to read valid ${filename} or its backup`);
  }
  return defaultValue;
}

/**
 * Safely saves a JSON file with atomic write using backup strategy.
 * Strategy: write to backup first, then to main file.
 * This ensures at least one valid copy exists at all times.
 */
export async function safeSaveJSON(
  fs: FileSystem,
  filename: string,
  base: BaseDir,
  data: unknown,
): Promise<void> {
  const backupFilename = `${filename}.bak`;
  const jsonData = JSON.stringify(data);

  try {
    await fs.writeFile(backupFilename, base, jsonData);
    await fs.writeFile(filename, base, jsonData);
  } catch (error) {
    console.error(`Failed to save ${filename}:`, error);
    throw new Error(`Failed to save ${filename}: ${error}`, { cause: error });
  }
}
