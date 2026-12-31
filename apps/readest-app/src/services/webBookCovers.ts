import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import { getCoverFilename } from '@/utils/book';
import { LRUCache } from '@/utils/lru';
import { partialMD5 } from '@/utils/md5';
import { getInitializedAppService } from './environment';

type CoverBook = Pick<Book, 'hash' | 'coverHash' | 'coverDownloadedAt'>;
const covers = new LRUCache<string, Promise<File | null>>(96);

async function savedThumbnail(service: AppService, hash: string, cover: File) {
  if (
    navigator.userAgent.includes('Firefox/') ||
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas === 'undefined'
  )
    return cover;
  const folder = `cover-thumbnails/${hash}`;
  const path = `${folder}/${await partialMD5(cover)}-${cover.size}.jpg`;
  const saved = await service.openFile(path, 'Cache').catch(() => null);
  if (saved?.size) return saved;
  const image = await createImageBitmap(cover);
  try {
    const scale = Math.min(1, 768 / Math.max(image.width, image.height));
    if (scale === 1) return cover;
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale)),
    );
    const ctx = canvas.getContext('2d');
    if (!ctx) return cover;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const thumbnail = new File(
      [await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })],
      cover.name,
      { type: 'image/jpeg' },
    );
    void service
      .deleteDir(folder, 'Cache')
      .then(() => service.writeFile(path, 'Cache', thumbnail))
      .catch(() => undefined);
    return thumbnail;
  } finally {
    image.close();
  }
}

export function readWebCover(book: CoverBook, thumbnail = false) {
  const service = getInitializedAppService();
  if (!book.hash || service?.appPlatform !== 'web') return;
  const key = `${book.hash}:${book.coverHash ?? ''}:${book.coverDownloadedAt ?? ''}:${thumbnail}`;
  const cached = covers.get(key);
  if (cached) return cached;
  const request = service
    .openFile(getCoverFilename(book), 'Books')
    .then((file) =>
      file.size
        ? thumbnail
          ? savedThumbnail(service, book.hash, file).catch(() => file)
          : file
        : null,
    )
    .catch(() => null);
  covers.set(key, request);
  void request.then((file) => {
    if ((!file || file.size > 512 * 1024) && covers.get(key) === request) covers.delete(key);
  });
  return request;
}
