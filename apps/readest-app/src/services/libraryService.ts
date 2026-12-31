import { FileSystem, SaveLibraryBooksOptions } from '@/types/system';
import { Book } from '@/types/book';
import { getLibraryFilename } from '@/utils/book';
import { safeLoadJSON, safeSaveJSON } from './persistence';
import { mergeBookMetadata } from './sync/file/merge';

const COVER_CONCURRENCY = 20;

const isLibrary = (value: unknown): value is Book[] =>
  Array.isArray(value) && value.every((book) => book && typeof book.hash === 'string');

async function processInBatches<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

export async function loadLibraryBooks(
  fs: FileSystem,
  generateCoverImageUrl: (book: Book) => Promise<string>,
): Promise<Book[]> {
  const libraryFilename = getLibraryFilename();

  if (!(await fs.exists('', 'Books'))) {
    await fs.createDir('', 'Books', true);
  }

  const books = await safeLoadJSON<Book[]>(fs, libraryFilename, 'Books', [], isLibrary);

  await processInBatches(books, COVER_CONCURRENCY, async (book) => {
    book.coverImageUrl = await generateCoverImageUrl(book);
    book.updatedAt ??= book.lastUpdated || Date.now();
  });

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
    return;
  }

  // Merge-floor: treat the on-disk library as a floor. A routine save may add
  // new books or modify existing rows (including setting `deletedAt`
  // tombstones), but it must never silently drop a book that exists on disk.
  // This stops a stale or partially-loaded in-memory library (e.g. the
  // cold-start "Open with" race) from wiping library.json. Deliberate removals
  // must go through `{ replace: true }`.
  // A tombstone on disk also survives a row last changed before the delete:
  // a desktop reader window saves the library it loaded when it opened, and
  // that copy undid deletes made in the library window since (#8531). An
  // un-delete (re-import, upload, restore) stamps `updatedAt` after it. So does
  // reading the book, which is no un-delete: `options.reading` names those.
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
      if (book.updatedAt < onDisk.deletedAt) continue;
    }
    if (onDisk?.deletedAt && book.deletedAt && onDisk.deletedAt > book.deletedAt) continue;
    if (!onDisk || onDisk.deletedAt || book.deletedAt) {
      merged.set(book.hash, book);
    } else if (options?.reading && !options.reading.hashes.has(book.hash)) {
      merged.set(book.hash, mergeRows(onDisk, book));
    } else {
      merged.set(book.hash, mergeRows(book, onDisk));
    }
  }
  await safeSaveJSON(fs, getLibraryFilename(), 'Books', Array.from(merged.values()));
}
