// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { Book, BookConfig, BookNote } from '@/types/book';
import { FileSyncEngine } from '@/services/sync/file/engine';
import type { FileSyncProvider } from '@/services/sync/file/provider';
import type { LocalStore } from '@/services/sync/file/localStore';
import type { RemoteBookConfig, RemoteLibraryIndex } from '@/services/sync/file/wire';

/**
 * Behavior-preservation gate for the WebDAV→FileSyncEngine port (originally
 * webdav-metadata-sync.test.ts for issue #4756). Instead of mocking the
 * WebDAV transport client, we drive `FileSyncEngine` with a fake
 * `FileSyncProvider` (routed by path) and a fake `LocalStore`, asserting the
 * same last-writer-wins reconciliation on `book.updatedAt` and the same
 * pull-merge-before-push discipline.
 */

const makeLocalBook = (overrides: Partial<Book> = {}): Book => ({
  hash: 'h1',
  format: 'EPUB',
  title: 'Old Title',
  sourceTitle: 'Old Title',
  author: 'Old Author',
  createdAt: 1,
  updatedAt: 100,
  ...overrides,
});

const makeRemoteIndex = (book: Book, updatedAt = book.updatedAt): RemoteLibraryIndex => ({
  schemaVersion: 1,
  updatedAt,
  books: [book],
});

const makeNote = (id: string, updatedAt: number): BookNote => ({
  id,
  type: 'annotation',
  cfi: `cfi-${id}`,
  note: '',
  createdAt: updatedAt,
  updatedAt,
});

const makeRemoteConfig = (overrides: Partial<RemoteBookConfig> = {}): RemoteBookConfig => ({
  schemaVersion: 1,
  bookHash: 'h1',
  config: { updatedAt: 100 },
  booknotes: [],
  writerDeviceId: 'mobile',
  writerVersion: 'readest-webdav-1',
  updatedAt: 100,
  ...overrides,
});

/**
 * A fake provider routed by path: readText resolves the index for
 * library.json and the supplied envelope for config.json. writeText captures
 * whichever artefact a test cares about. No streaming methods, so the engine
 * uses the buffered path (and the store's null loaders skip uploads).
 */
const makeProvider = (
  index: RemoteLibraryIndex | null,
  remoteConfig: RemoteBookConfig | null,
  capture: { index?: RemoteLibraryIndex | null; config?: RemoteBookConfig | null },
): FileSyncProvider => ({
  rootPath: '/',
  readText: vi.fn(async (path: string) => {
    if (path.endsWith('library.json')) return index ? JSON.stringify(index) : null;
    if (path.endsWith('config.json')) return remoteConfig ? JSON.stringify(remoteConfig) : null;
    return null;
  }),
  readBinary: vi.fn(async () => new ArrayBuffer(8)),
  head: vi.fn(async () => null),
  list: vi.fn(async () => []),
  writeText: vi.fn(async (path: string, body: string) => {
    if (path.endsWith('library.json')) capture.index = JSON.parse(body) as RemoteLibraryIndex;
    if (path.endsWith('config.json')) capture.config = JSON.parse(body) as RemoteBookConfig;
  }),
  writeBinary: vi.fn(async () => {}),
  ensureDir: vi.fn(async () => {}),
  deleteDir: vi.fn(async () => {}),
});

const makeStore = (overrides: Partial<LocalStore> = {}): LocalStore => ({
  loadConfig: async (): Promise<BookConfig> => ({ updatedAt: 50, booknotes: [] }),
  saveBookConfig: async () => {},
  loadBookFile: async () => null,
  resolveLocalBookPath: async () => null,
  saveBookFile: async () => {},
  prepareLocalBookPath: async () => '/local/path',
  loadBookCover: async () => null,
  saveBookCover: async () => {},
  addBookToLibrary: async () => {},
  updateBookMetadata: async () => {},
  deleteBookLocally: async () => {},
  markBooksUploaded: async () => {},
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FileSyncEngine metadata reconciliation (#4756)', () => {
  test('pulls newer remote metadata for a book the device already has', async () => {
    const local = makeLocalBook({ updatedAt: 100 });
    const remote = makeLocalBook({ title: 'New Title', author: 'New Author', updatedAt: 200 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote, 200), null, capture);

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const saveBookCover = vi.fn(async (_book: Book, _bytes: ArrayBuffer) => {});
    const store = makeStore({ updateBookMetadata, saveBookCover });

    const engine = new FileSyncEngine(provider, store);
    const result = await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).toHaveBeenCalledTimes(1);
    const merged = updateBookMetadata.mock.calls[0]![0];
    expect(merged.title).toBe('New Title');
    expect(merged.author).toBe('New Author');
    expect(result.metadataUpdated).toBe(1);
    expect(saveBookCover).toHaveBeenCalledTimes(1);

    expect(capture.index).not.toBeNull();
    const indexedBook = capture.index!.books.find((b) => b.hash === 'h1')!;
    expect(indexedBook.title).toBe('New Title');
  });

  test('pulls newer remote group membership for a book the device already has (#4942)', async () => {
    const local = makeLocalBook({ updatedAt: 100 });
    const remote = makeLocalBook({ groupId: 'g1', groupName: 'Sci-Fi', updatedAt: 200 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote, 200), null, capture);

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const store = makeStore({ updateBookMetadata });

    const engine = new FileSyncEngine(provider, store);
    const result = await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).toHaveBeenCalledTimes(1);
    const merged = updateBookMetadata.mock.calls[0]![0];
    expect(merged.groupId).toBe('g1');
    expect(merged.groupName).toBe('Sci-Fi');
    expect(result.metadataUpdated).toBe(1);

    const indexedBook = capture.index!.books.find((b) => b.hash === 'h1')!;
    expect(indexedBook.groupId).toBe('g1');
    expect(indexedBook.groupName).toBe('Sci-Fi');
  });

  test('pulls newer remote reading progress onto the library row (#5067)', async () => {
    // The peer read to 62% and pushed its row. Without this, the shelf keeps
    // rendering 0% until the user opens the book (which copies the synced
    // config.progress onto the row), even though the row itself re-sorts to
    // the front because the merge applies the remote updatedAt.
    const local = makeLocalBook({ updatedAt: 100 });
    const remote = makeLocalBook({ progress: [62, 100], updatedAt: 200 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote, 200), null, capture);

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const store = makeStore({ updateBookMetadata });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).toHaveBeenCalledTimes(1);
    expect(updateBookMetadata.mock.calls[0]![0].progress).toEqual([62, 100]);
    expect(capture.index!.books.find((b) => b.hash === 'h1')!.progress).toEqual([62, 100]);
  });

  test('pulls a peer readingStatus change even when local metadata is newer (#4634 semantics)', async () => {
    // Peer marked the book Finished (status clock 250), then this device
    // edited the title (book clock 300 > remote 200). Whole-book LWW alone
    // would never apply the status change.
    const local = makeLocalBook({
      title: 'Edited Locally',
      readingStatus: 'reading',
      readingStatusUpdatedAt: 100,
      updatedAt: 300,
    });
    const remote = makeLocalBook({
      title: 'Stale Remote Title',
      readingStatus: 'finished',
      readingStatusUpdatedAt: 250,
      updatedAt: 200,
    });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote, 200), null, capture);

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const store = makeStore({ updateBookMetadata });

    const engine = new FileSyncEngine(provider, store);
    const result = await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).toHaveBeenCalledTimes(1);
    const merged = updateBookMetadata.mock.calls[0]![0];
    expect(merged.readingStatus).toBe('finished');
    expect(merged.readingStatusUpdatedAt).toBe(250);
    expect(merged.title).toBe('Edited Locally');
    expect(result.metadataUpdated).toBe(1);

    const indexedBook = capture.index!.books.find((b) => b.hash === 'h1')!;
    expect(indexedBook.readingStatus).toBe('finished');
    expect(indexedBook.title).toBe('Edited Locally');
  });

  test('pulls newer remote tags for a book the device already has', async () => {
    const local = makeLocalBook({ tags: ['old'], updatedAt: 100 });
    const remote = makeLocalBook({ tags: ['sf', 'fav'], updatedAt: 200 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote, 200), null, capture);

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const store = makeStore({ updateBookMetadata });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).toHaveBeenCalledTimes(1);
    expect(updateBookMetadata.mock.calls[0]![0].tags).toEqual(['sf', 'fav']);
    const indexedBook = capture.index!.books.find((b) => b.hash === 'h1')!;
    expect(indexedBook.tags).toEqual(['sf', 'fav']);
  });

  test('does not overwrite local metadata when the local copy is newer', async () => {
    const local = makeLocalBook({ title: 'Local Newer', updatedAt: 300 });
    const remote = makeLocalBook({ title: 'Remote Older', updatedAt: 200 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote, 200), null, capture);

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const store = makeStore({ updateBookMetadata });

    const engine = new FileSyncEngine(provider, store);
    const result = await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).not.toHaveBeenCalled();
    expect(result.metadataUpdated).toBe(0);
    const indexedBook = capture.index!.books.find((b) => b.hash === 'h1')!;
    expect(indexedBook.title).toBe('Local Newer');
  });
});

describe('FileSyncEngine soft-delete propagation', () => {
  test('tombstones a soft-deleted book in the pushed index', async () => {
    const deleted = makeLocalBook({ deletedAt: 500, updatedAt: 100 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(null, null, capture);

    const engine = new FileSyncEngine(provider, makeStore());
    await engine.syncLibrary([deleted], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'd1',
    });

    // The deletion travels to peers as a tombstone in library.json.
    const indexed = capture.index!.books.find((b) => b.hash === 'h1')!;
    expect(indexed.deletedAt).toBe(500);
  });

  test('does not re-download a soft-deleted book whose remote dir still exists', async () => {
    const deleted = makeLocalBook({ deletedAt: 500, updatedAt: 100 });
    const capture: { index?: RemoteLibraryIndex | null } = {};
    const provider = makeProvider(null, null, capture);
    // The GC sweep is separate, so the deleted book's hash dir + file still
    // exist remotely. Passing the deleted book in (it stays in allBooksMap)
    // must keep the discovery pass from re-adding it as a cloud-shelf candidate.
    provider.list = vi.fn(async (path: string) => {
      if (path.endsWith('/books'))
        return [{ name: 'h1', path: '/Readest/books/h1', isDirectory: true }];
      if (path.endsWith('/h1'))
        return [{ name: 'book.epub', path: '/Readest/books/h1/book.epub', isDirectory: false }];
      return [];
    });
    const addBookToLibrary = vi.fn(async (_book: Book) => {});
    const store = makeStore({ addBookToLibrary });

    const engine = new FileSyncEngine(provider, store);
    const result = await engine.syncLibrary([deleted], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'd1',
    });

    expect(addBookToLibrary).not.toHaveBeenCalled();
    expect(result.booksAdded).toBe(0);
    expect(capture.index!.books.find((b) => b.hash === 'h1')!.deletedAt).toBe(500);
  });
});

describe('FileSyncEngine config merge before push (Sync now must not blind-overwrite)', () => {
  test('unions remote booknotes into the pushed config instead of clobbering them', async () => {
    // Local book is newer than the index, so incremental includes it in the
    // push set (the only case where merge-before-push matters); the metadata
    // pass stays a no-op since the index copy isn't newer.
    const local = makeLocalBook({ updatedAt: 200 });
    const capture: { config?: RemoteBookConfig | null } = {};
    const provider = makeProvider(
      makeRemoteIndex(makeLocalBook({ updatedAt: 100 }), 100),
      makeRemoteConfig({ config: { updatedAt: 100 }, booknotes: [makeNote('remote-note', 100)] }),
      capture,
    );
    const store = makeStore({
      loadConfig: async (): Promise<BookConfig> => ({
        updatedAt: 50,
        booknotes: [makeNote('local-note', 50)],
      }),
    });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], { strategy: 'silent', syncBooks: false, deviceId: 'pc' });

    expect(capture.config).not.toBeNull();
    const ids = capture.config!.booknotes.map((n) => n.id).sort();
    expect(ids).toEqual(['local-note', 'remote-note']);
  });

  test('does not regress newer remote progress with an older local push', async () => {
    // Local newer than the index -> pushed under incremental. The remote
    // config is nonetheless ahead on progress, so the pull-merge must carry the
    // remote page, not regress it.
    const local = makeLocalBook({ updatedAt: 200 });
    const capture: { config?: RemoteBookConfig | null } = {};
    const provider = makeProvider(
      makeRemoteIndex(makeLocalBook({ updatedAt: 100 }), 100),
      makeRemoteConfig({ config: { updatedAt: 200, progress: [50, 100] }, booknotes: [] }),
      capture,
    );
    const store = makeStore({
      loadConfig: async (): Promise<BookConfig> => ({
        updatedAt: 50,
        progress: [10, 100],
        booknotes: [],
      }),
    });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], { strategy: 'silent', syncBooks: false, deviceId: 'pc' });

    expect(capture.config!.config.progress).toEqual([50, 100]);
  });

  test('send strategy keeps the blind push (local authoritative, no pull-merge)', async () => {
    const local = makeLocalBook({ updatedAt: 100 });
    const capture: { config?: RemoteBookConfig | null } = {};
    const provider = makeProvider(
      null,
      makeRemoteConfig({ config: { updatedAt: 200 }, booknotes: [makeNote('remote-note', 200)] }),
      capture,
    );
    const store = makeStore({
      loadConfig: async (): Promise<BookConfig> => ({
        updatedAt: 50,
        booknotes: [makeNote('local-note', 50)],
      }),
    });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], { strategy: 'send', syncBooks: false, deviceId: 'pc' });

    const ids = capture.config!.booknotes.map((n) => n.id);
    expect(ids).toEqual(['local-note']);
  });
});

// #6414: grouping, tagging and metadata / cover edits no longer bump
// `updatedAt` (the Date Read sort key), so the engine has to notice them on
// their own clocks in both directions.
describe('FileSyncEngine field-only edits (#6414)', () => {
  test('pulls a group-only change without re-downloading the cover or config', async () => {
    const local = makeLocalBook({ updatedAt: 100 });
    const remote = makeLocalBook({
      groupId: 'g1',
      groupName: 'Sci-Fi',
      groupUpdatedAt: 300,
      updatedAt: 100,
    });
    const provider = makeProvider(makeRemoteIndex(remote), null, {});

    const updateBookMetadata = vi.fn(async (_book: Book) => {});
    const saveBookCover = vi.fn(async (_book: Book, _bytes: ArrayBuffer) => {});
    const store = makeStore({ updateBookMetadata, saveBookCover });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(updateBookMetadata).toHaveBeenCalledTimes(1);
    expect(updateBookMetadata.mock.calls[0]![0]).toMatchObject({
      groupId: 'g1',
      groupName: 'Sci-Fi',
      groupUpdatedAt: 300,
      updatedAt: 100,
    });
    expect(saveBookCover).not.toHaveBeenCalled();
  });

  test('publishes a group-only local edit to the index without pushing the config', async () => {
    const local = makeLocalBook({
      groupId: 'g1',
      groupName: 'Sci-Fi',
      groupUpdatedAt: 300,
      updatedAt: 100,
    });
    const remote = makeLocalBook({ updatedAt: 100 });
    const capture: { index?: RemoteLibraryIndex | null; config?: RemoteBookConfig | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote), null, capture);

    const engine = new FileSyncEngine(provider, makeStore());
    await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(capture.index?.books.find((b) => b.hash === 'h1')).toMatchObject({
      groupId: 'g1',
      groupName: 'Sci-Fi',
      groupUpdatedAt: 300,
    });
    expect(capture.config).toBeUndefined();
  });

  test('pushes the config and cover for a metadata-only local edit', async () => {
    const local = makeLocalBook({ title: 'Edited', metadataUpdatedAt: 300, updatedAt: 100 });
    const remote = makeLocalBook({ updatedAt: 100 });
    const capture: { index?: RemoteLibraryIndex | null; config?: RemoteBookConfig | null } = {};
    const provider = makeProvider(makeRemoteIndex(remote), null, capture);

    const loadBookCover = vi.fn(async () => null);
    const store = makeStore({ loadBookCover });

    const engine = new FileSyncEngine(provider, store);
    await engine.syncLibrary([local], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'pc-device',
    });

    expect(capture.config).toBeTruthy();
    expect(loadBookCover).toHaveBeenCalled();
  });
});

test.each([
  ['read', false],
  ['write', false],
  ['read', true],
  ['write', true],
] as const)('OpenRead retries after temporary config %s failure (conditional=%s)', async (failure, conditional) => {
  const local = makeLocalBook({ updatedAt: 100 });
  const remote = makeLocalBook({ updatedAt: 200, title: 'Updated peer' });
  const remoteConfig = makeRemoteConfig({
    config: { updatedAt: 200, location: 'epubcfi(/6/4)' },
    booknotes: [makeNote('peer', 200)],
  });
  const capture: { index?: RemoteLibraryIndex | null } = {};
  const provider = makeProvider(makeRemoteIndex(remote), remoteConfig, capture);
  if (conditional) {
    let etag = 'v1';
    let remoteIndex = makeRemoteIndex(remote);
    provider.head = async (path) => (path.endsWith('library.json') ? { etag } : null);
    provider.readText = async (path) =>
      path.endsWith('library.json')
        ? JSON.stringify(remoteIndex)
        : path.endsWith('config.json')
          ? JSON.stringify(remoteConfig)
          : null;
    provider.readVersionedText = async (path) => ({
      text: await provider.readText(path),
      etag,
      conditional: true,
    });
    provider.writeVersionedText = async (path, body, expected) => {
      expect(expected).toBe(etag);
      if (path.endsWith('library.json')) {
        remoteIndex = JSON.parse(body);
        capture.index = remoteIndex;
        etag += 'x';
      }
    };
  }
  const read = vi.fn(
    async (): Promise<BookConfig> => ({ updatedAt: 100, booknotes: [makeNote('local', 100)] }),
  );
  const save = vi.fn(async (_book: Book, _config: BookConfig) => {});
  if (failure === 'read') read.mockRejectedValueOnce(new Error('temporary IndexedDB read failure'));
  else save.mockRejectedValueOnce(new Error('temporary IndexedDB write failure'));
  let row = local;
  const store = makeStore({
    loadConfig: read,
    saveBookConfig: save,
    updateBookMetadata: async (b) => {
      row = b;
    },
  });
  const engine = new FileSyncEngine(provider, store);
  const opts = {
    strategy: 'silent' as const,
    syncBooks: true,
    indexedBooksOnly: true,
    deviceId: 'pc',
  };
  const first = await engine.syncLibrary([row], opts);
  expect(row.updatedAt).toBe(100);
  expect(first.failures).toBe(1);
  expect(capture.index?.books[0]?.updatedAt ?? 200).toBe(200);
  const second = await engine.syncLibrary([row], opts);
  expect(row.updatedAt).toBe(200);
  expect(second.failures).toBe(0);
  expect(
    save.mock.calls
      .at(-1)?.[1]
      .booknotes?.map((n) => n.id)
      .sort(),
  ).toEqual(['local', 'peer']);
});
const auditProvider = (remote: Book, config: RemoteBookConfig, malformed = false) => {
  let idx = makeRemoteIndex(remote),
    etag = 1,
    raw = malformed ? '{' : JSON.stringify(config);
  const provider = makeProvider(idx, config, {});
  provider.head = async (path) => (path.endsWith('library.json') ? { etag: String(etag) } : null);
  provider.readText = async (path) =>
    path.endsWith('library.json') ? JSON.stringify(idx) : path.endsWith('config.json') ? raw : null;
  provider.readVersionedText = async (path) => ({
    text: await provider.readText(path),
    etag: String(etag),
    conditional: true,
  });
  provider.writeVersionedText = async (path, body, expected) => {
    expect(expected).toBe(String(etag));
    if (path.endsWith('library.json')) idx = JSON.parse(body);
    else if (path.endsWith('config.json')) raw = body;
    etag++;
  };
  return {
    provider,
    repair: () => {
      raw = JSON.stringify(config);
    },
    index: () => idx,
    config: () => JSON.parse(raw),
  };
};
const auditOpts = {
  strategy: 'silent' as const,
  indexedBooksOnly: true,
  syncBooks: true,
  deviceId: 'pc',
};
const auditRemote = makeRemoteConfig({
  config: { updatedAt: 200 },
  booknotes: [makeNote('peer', 200)],
});
test('conditional R2: malformed config repaired without index change must be pulled', async () => {
  let row = makeLocalBook({ updatedAt: 100 });
  const h = auditProvider(makeLocalBook({ updatedAt: 200 }), auditRemote, true);
  let localConfig: BookConfig = { updatedAt: 100, booknotes: [makeNote('local', 100)] };
  const engine = new FileSyncEngine(
    h.provider,
    makeStore({
      loadConfig: async () => localConfig,
      saveBookConfig: async (_, c) => {
        localConfig = c;
      },
      updateBookMetadata: async (b) => {
        row = b;
      },
    }),
  );
  const first = await engine.syncLibrary([row], auditOpts);
  h.repair();
  await engine.syncLibrary([row], auditOpts);
  expect({
    failures: first.failures,
    pulled: localConfig.booknotes?.map((n) => n.id).sort(),
  }).toEqual({ failures: 1, pulled: ['local', 'peer'] });
});
test('conditional R2: newer local edit retries when merged config cannot be saved', async () => {
  const row = makeLocalBook({ updatedAt: 300 });
  const h = auditProvider(makeLocalBook({ updatedAt: 200 }), auditRemote);
  let localConfig: BookConfig = { updatedAt: 300, booknotes: [makeNote('local', 300)] };
  const save = vi
    .fn(async (_: Book, c: BookConfig) => {
      localConfig = c;
    })
    .mockRejectedValueOnce(new Error('temporary save'));
  const engine = new FileSyncEngine(
    h.provider,
    makeStore({ loadConfig: async () => localConfig, saveBookConfig: save }),
  );
  const first = await engine.syncLibrary([row], auditOpts);
  await engine.syncLibrary([row], auditOpts);
  expect({
    failures: first.failures,
    pulled: localConfig.booknotes?.map((n) => n.id).sort(),
  }).toEqual({ failures: 1, pulled: ['local', 'peer'] });
});
test('conditional R2: a newly discovered remote book retries its config after temporary read failure', async () => {
  const h = auditProvider(makeLocalBook({ updatedAt: 200 }), auditRemote);
  h.provider.list = async () => [
    {
      name: 'Old Title.epub',
      path: '/Readest/books/h1/Old Title.epub',
      isDirectory: false,
      size: 100,
    },
  ];
  const read = h.provider.readText;
  let fail = true;
  h.provider.readText = async (path) => {
    if (fail && path.endsWith('config.json')) {
      fail = false;
      throw new Error('temporary connection failure');
    }
    return read(path);
  };
  let rows: Book[] = [];
  let localConfig: BookConfig = { updatedAt: 0, booknotes: [] };
  const engine = new FileSyncEngine(
    h.provider,
    makeStore({
      loadConfig: async () => localConfig,
      saveBookConfig: async (_, c) => {
        localConfig = c;
      },
      addBookToLibrary: async (b) => {
        rows = [b];
      },
      updateBookMetadata: async (b) => {
        rows = [b];
      },
    }),
  );
  const first = await engine.syncLibrary(rows, auditOpts);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ openreadConfigPending: true, downloadedAt: null });
  expect(h.index().books[0]).not.toHaveProperty('openreadConfigPending');
  await engine.syncLibrary(rows, auditOpts);
  expect(rows[0]?.openreadConfigPending).toBeUndefined();
  expect({
    failures: first.failures,
    bookCount: rows.length,
    pulled: localConfig.booknotes?.map((n) => n.id),
  }).toEqual({ failures: 1, bookCount: 1, pulled: ['peer'] });
});

test('conditional R2: a full browser cache cannot hide verified cloud books or their progress', async () => {
  const h = auditProvider(
    makeLocalBook({ updatedAt: 200, progress: [11, 17] }),
    makeRemoteConfig({
      config: { updatedAt: 300, progress: [13, 17], location: 'epubcfi(/6/6)', readingProgressUpdatedAt: 300 },
      booknotes: [makeNote('peer', 200)],
    }),
  );
  h.provider.list = async () => [
    {
      name: 'Old Title.epub',
      path: '/Readest/books/h1/Old Title.epub',
      isDirectory: false,
      size: 100,
    },
  ];
  let row: Book[] = [];
  let quotaFull = true;
  let localConfig: BookConfig = { updatedAt: 0, booknotes: [] };
  const quota = () => new DOMException('browser storage full', 'QuotaExceededError');
  const store = makeStore({
    loadConfig: async () => localConfig,
    saveBookCover: async () => {
      if (quotaFull) throw quota();
    },
    saveBookConfig: async (_, config) => {
      if (quotaFull) throw quota();
      localConfig = config;
    },
    addBookToLibrary: async (book) => {
      row = [book];
    },
    updateBookMetadata: async (book) => {
      row = [book];
    },
  });
  const first = await new FileSyncEngine(h.provider, store).syncLibrary([], auditOpts);
  expect(first).toMatchObject({ failures: 1, booksAdded: 1 });
  expect(row[0]).toMatchObject({
    title: 'Old Title',
    updatedAt: 200,
    uploadedAt: expect.any(Number),
    downloadedAt: null,
    openreadConfigPending: true,
    progress: [13, 17],
  });
  expect(h.index().books).toHaveLength(1);
  expect(h.index().books[0]?.progress).toEqual([11, 17]);
  expect(h.index().books[0]).not.toHaveProperty('openreadConfigPending');
  expect(h.config().booknotes.map((n: BookNote) => n.id)).toEqual(['peer']);
  // Model a browser restart with the device-local shelf cache persisted, but
  // the per-book config still unavailable.
  row = JSON.parse(JSON.stringify(row));
  const second = await new FileSyncEngine(h.provider, store).syncLibrary(row, auditOpts);
  expect(second.failures).toBe(1);
  expect(row[0]?.openreadConfigPending).toBe(true);
  quotaFull = false;
  const third = await new FileSyncEngine(h.provider, store).syncLibrary(row, auditOpts);
  expect(third.failures).toBe(0);
  expect(row[0]?.openreadConfigPending).toBeUndefined();
  expect(localConfig.booknotes?.map((n) => n.id)).toEqual(['peer']);
  expect(h.index().books[0]?.updatedAt).toBe(200);
});
