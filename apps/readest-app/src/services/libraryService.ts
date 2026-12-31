import { FileSystem, SaveLibraryBooksOptions } from '@/types/system';
import { Book } from '@/types/book';
import { getLibraryFilename, getLocalBookFilename } from '@/utils/book';
import { safeLoadJSON, safeSaveJSON } from './persistence';
import { mergeBookMetadata } from './sync/file/merge';

const isLibrary = (value: unknown): value is Book[] =>
  Array.isArray(value) && value.every((book) => book && typeof book.hash === 'string');

export async function loadLibraryBooks(
  fs: FileSystem,
  getCoverImageUrl?: (book: Book) => string,
): Promise<Book[]> {
  const libraryFilename = getLibraryFilename();

  if (!(await fs.exists('', 'Books'))) {
    await fs.createDir('', 'Books', true);
  }

  const books = await safeLoadJSON<Book[]>(fs, libraryFilename, 'Books', [], isLibrary);

  for (const book of books) {
    book.coverImageUrl = getCoverImageUrl?.(book);
    book.updatedAt ??= book.lastUpdated || Date.now();
  }

  return books;
}

// Other windows may have persisted newer field-level changes since this row was loaded.
function mergeRows(row: Book, other: Book): Book {
  const merged = mergeBookMetadata(row, other);
  if ((other.coverUpdatedAt ?? 0) > (row.coverUpdatedAt ?? 0)) {
    merged.coverHash = other.coverHash;
    merged.coverUpdatedAt = other.coverUpdatedAt;
    merged.coverDownloadedAt = other.coverDownloadedAt;
  }
  if (other.updatedAt > row.updatedAt) {
    merged.downloadedAt = other.downloadedAt === undefined ? row.downloadedAt : other.downloadedAt;
    merged.uploadedAt = other.uploadedAt === undefined ? row.uploadedAt : other.uploadedAt;
  }
  return merged;
}

export async function saveLibraryBooks(
  fs: FileSystem,
  books: Book[],
  options?: SaveLibraryBooksOptions,
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const incoming = books.map(({ coverImageUrl, ...rest }) => rest);

  if (options?.replace) {
    await safeSaveJSON(fs, getLibraryFilename(), 'Books', incoming);
    options.onSaved?.(incoming);
    return;
  }

  // Merge-floor: treat the on-disk library as a floor. A routine save may add
  // new books or modify existing rows (including setting `deletedAt`
  // tombstones), but it must never silently drop a book that exists on disk.
  // This stops a stale or partially-loaded in-memory library (e.g. the
  // cold-start "Open with" race) from wiping library.json. Deliberate removals
  // must go through `{ replace: true }`.
  // Reading bumps updatedAt. Only a fresh import, upload or explicit
  // remote revival can replace a tombstone during an ordinary save.
  const existing = await safeLoadJSON<Book[]>(fs, getLibraryFilename(), 'Books', [], isLibrary);
  const merged = new Map<string, Book>();
  for (const book of existing) merged.set(book.hash, book);
  for (const book of incoming) {
    const onDisk = merged.get(book.hash);
    if (options?.restoreBase) {
      const before = options.restoreBase.get(book.hash);
      // A row created, purged, deleted or revived while the archive was
      // being extracted belongs to the newer operation, not the restore.
      if (!onDisk || !before) {
        if (!onDisk && !before) merged.set(book.hash, book);
        continue;
      }
      if (onDisk.deletedAt !== before.deletedAt) continue;
      const restored = { ...book };
      for (const field of Object.keys({ ...before, ...onDisk }) as (keyof Book)[]) {
        if (JSON.stringify(before[field]) !== JSON.stringify(onDisk[field])) {
          Object.assign(restored, { [field]: onDisk[field] });
        }
      }
      merged.set(book.hash, restored);
      continue;
    }
    if (onDisk?.deletedAt && !book.deletedAt) {
      if (options?.reading?.hashes.has(book.hash)) {
        options.reading.onDeleted(onDisk);
        continue;
      }
      if (options?.reading || book.updatedAt <= onDisk.deletedAt) continue;
      if (
        options?.reviveHash !== book.hash &&
        Math.max(book.createdAt ?? 0, book.uploadedAt ?? 0) <= onDisk.deletedAt
      )
        continue;
    }
    if (onDisk && book.deletedAt && (onDisk.deletedAt ?? onDisk.updatedAt) > book.deletedAt)
      continue;
    if (!onDisk || onDisk.deletedAt || book.deletedAt) {
      merged.set(book.hash, book);
      continue;
    }
    const row =
      options?.reading && !options.reading.hashes.has(book.hash)
        ? mergeRows(onDisk, book)
        : mergeRows(book, onDisk);
    // A page turn can be newer than either a download or a local removal.
    // Only probe the managed file if the two tabs disagree about its presence.
    if (
      process.env['NEXT_PUBLIC_OPENREAD_WORKERS'] === '1' &&
      !row.filePath &&
      !!book.downloadedAt !== !!onDisk.downloadedAt
    ) {
      row.downloadedAt = (await fs.exists(getLocalBookFilename(row), 'Books'))
        ? book.downloadedAt || onDisk.downloadedAt
        : null;
    }
    merged.set(book.hash, row);
  }
  const saved = Array.from(merged.values());
  await safeSaveJSON(fs, getLibraryFilename(), 'Books', saved);
  options?.onSaved?.(saved);
}
