// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { saveLibraryBooks } from '@/services/libraryService';
import { saveBookConfig } from '@/services/bookService';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { FileSystem } from '@/types/system';

const book = {
  hash: 'fixture',
  format: 'EPUB',
  title: 'Fixture',
  author: 'Test',
  createdAt: 1,
  updatedAt: 1,
} satisfies Book;

const note = (id: string, updatedAt: number, deletedAt?: number): BookNote => ({
  id,
  bookHash: book.hash,
  type: 'annotation',
  cfi: 'epubcfi(/6/2)',
  text: id,
  note: '',
  createdAt: 1,
  updatedAt,
  deletedAt,
});

function disk(initial: string) {
  let value = initial;
  const writeFile = vi.fn(async (_path: string, _base: string, content: string) => {
    value = content;
  });
  return {
    fs: {
      exists: async () => true,
      readFile: async () => value,
      writeFile,
    } as unknown as FileSystem,
    read: () => JSON.parse(value) as BookConfig,
    writeFile,
  };
}

describe('OpenRead local config merge', () => {
  it('checks actual file presence when tabs disagree about a download', async () => {
    vi.stubEnv('NEXT_PUBLIC_OPENREAD_WORKERS', '1');
    try {
      for (const exists of [true, false]) {
        const stored = disk(JSON.stringify([{ ...book, downloadedAt: 10, updatedAt: 10 }]));
        stored.fs.exists = async () => exists;
        await saveLibraryBooks(stored.fs, [{ ...book, downloadedAt: null, updatedAt: 20 }]);
        const rows = JSON.parse(stored.writeFile.mock.calls.at(-1)![2]);
        expect(rows[0].downloadedAt).toBe(exists ? 10 : null);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('keeps settings edited in another tab during a progress save', async () => {
    const stored = disk(
      JSON.stringify({
        schemaVersion: 2,
        viewSettingsUpdatedAt: 30,
        viewSettings: { defaultFontSize: 24 },
      }),
    );
    await saveBookConfig(
      stored.fs,
      book,
      {
        location: 'later',
        updatedAt: 40,
        viewSettingsUpdatedAt: 20,
        viewSettings: { defaultFontSize: 16 },
      },
      undefined,
      true,
    );
    expect(stored.read()).toMatchObject({
      location: 'later',
      viewSettings: { defaultFontSize: 24 },
      viewSettingsUpdatedAt: 30,
    });
  });
  it('merges separate notes while retaining the newest reading position and tombstones', async () => {
    const stored = disk(
      JSON.stringify({
        schemaVersion: 2,
        updatedAt: 20,
        location: 'newer',
        progress: [20, 100],
        readingProgressUpdatedAt: 20,
        booknotes: [note('peer', 20), note('deleted', 20, 20)],
      }),
    );
    await saveBookConfig(
      stored.fs,
      book,
      {
        updatedAt: 30,
        location: 'older',
        progress: [5, 100],
        readingProgressUpdatedAt: 5,
        booknotes: [note('mine', 30), note('deleted', 5)],
      },
      undefined,
      true,
    );
    expect(stored.read()).toMatchObject({
      location: 'newer',
      progress: [20, 100],
      readingProgressUpdatedAt: 20,
    });
    expect(
      stored
        .read()
        .booknotes?.map((n) => n.id)
        .sort(),
    ).toEqual(['deleted', 'mine', 'peer']);
    expect(stored.read().booknotes?.find((n) => n.id === 'deleted')?.deletedAt).toBe(20);
  });

  it('does not let a second legacy migration replace an already edited note', async () => {
    const old: BookNote = { ...note('highlight', 1), style: 'highlight', note: 'old' };
    const split = { ...note('split', 2), note: 'old split note' };
    const stored = disk(
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: 2,
        booknotes: [old, split],
      }),
    );
    await saveBookConfig(
      stored.fs,
      book,
      {
        schemaVersion: 3,
        updatedAt: 30,
        booknotes: [
          { ...old, note: 'edited', updatedAt: 30 },
          { ...split, deletedAt: 20, updatedAt: 20 },
        ],
      },
      undefined,
      true,
    );
    expect(stored.read().booknotes?.find((n) => n.id === 'highlight')?.note).toBe('edited');
    expect(stored.read().booknotes?.find((n) => n.id === 'split')?.deletedAt).toBe(20);
  });

  it('does not overwrite an invalid stored config', async () => {
    const stored = disk('{broken');
    await expect(
      saveBookConfig(stored.fs, book, { updatedAt: 1 }, undefined, true),
    ).rejects.toThrow();
    expect(stored.writeFile).not.toHaveBeenCalled();
  });
});
