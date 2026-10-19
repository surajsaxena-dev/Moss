/**
 * Upload of one file from Finder to a repo, in chunks of 1 MB: `fs.upload.begin`
 * with the size, one `fs.upload.chunk` for each part (base64 of the bytes),
 * and `fs.upload.end`. Rumi checks the size, the name and the consent each
 * time. A failure or a stop calls `fs.upload.abort`, so no half file stays.
 */
import { kernel } from '@rumi/app-sdk';
import { CHUNK } from './model.ts';

export interface Uploaded {
  path: string;
  size: number;
  sha: string;
  created: boolean;
}

/** Base64 of some bytes, in steps that a long array can not break. */
export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export async function uploadFile(
  repoId: string,
  file: Blob,
  path: string,
  overwrite: boolean,
  onBytes: (sent: number) => void,
  signal?: AbortSignal,
): Promise<Uploaded> {
  const { uploadId } = await kernel.call<{ uploadId: string }>(
    'fs.upload.begin',
    { repoId, path, size: file.size, overwrite },
    30_000,
  );
  try {
    let sent = 0;
    for (let at = 0; at < file.size; at += CHUNK) {
      if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
      const part = new Uint8Array(await file.slice(at, at + CHUNK).arrayBuffer());
      await kernel.call('fs.upload.chunk', { uploadId, data: toBase64(part) }, 60_000);
      sent += part.length;
      onBytes(sent);
    }
    const done = await kernel.call<Uploaded>('fs.upload.end', { uploadId }, 60_000);
    onBytes(file.size);
    return done;
  } catch (error) {
    await kernel.call('fs.upload.abort', { uploadId }, 10_000).catch(() => {});
    throw error;
  }
}
