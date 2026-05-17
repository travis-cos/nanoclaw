/**
 * Document downloader — streams files from Telegram to staging with
 * size cap, timeout, and UUID filenames.
 */
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import path from 'path';

export const MAX_DOCUMENT_SIZE = 20 * 1024 * 1024; // 20 MB
export const DOWNLOAD_TIMEOUT_MS = 60_000; // 60 seconds

export interface DownloadResult {
  localPath: string;
  uuid: string;
  sizeBytes: number;
}

/**
 * Stream-download a file to staging with UUID filename.
 *
 * - Rejects immediately if Content-Length exceeds MAX_DOCUMENT_SIZE
 * - Counts bytes on the wire and aborts if streaming size exceeds cap
 * - 60s timeout via AbortController
 * - No intermediate buffering — pipes directly to disk
 */
export function downloadDocument(
  url: string,
  stagingDir: string,
  originalExtension: string,
): Promise<DownloadResult> {
  const uuid = crypto.randomUUID();
  const ext = originalExtension.startsWith('.')
    ? originalExtension
    : `.${originalExtension}`;
  const localPath = path.join(stagingDir, `${uuid}${ext}`);

  return new Promise((resolve, reject) => {
    const ac = new AbortController();
    const timer = setTimeout(() => {
      ac.abort();
      reject(new Error('Download timed out'));
    }, DOWNLOAD_TIMEOUT_MS);

    const file = fs.createWriteStream(localPath);
    let receivedBytes = 0;
    let settled = false;

    const cleanup = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      file.close();
      fs.unlink(localPath, () => {});
      reject(err);
    };

    const req = https.get(url, { signal: ac.signal }, (res) => {
      if (res.statusCode !== 200) {
        cleanup(new Error(`Download failed: HTTP ${res.statusCode}`));
        res.resume(); // drain
        return;
      }

      // Early reject on Content-Length
      const contentLength = parseInt(
        res.headers['content-length'] || '0',
        10,
      );
      if (contentLength > MAX_DOCUMENT_SIZE) {
        cleanup(new Error(`File too large: ${contentLength} bytes`));
        res.resume();
        return;
      }

      res.on('data', (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_DOCUMENT_SIZE) {
          cleanup(
            new Error(`File too large: exceeded ${MAX_DOCUMENT_SIZE} bytes`),
          );
          res.destroy();
        }
      });

      res.pipe(file);

      file.on('finish', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        file.close(() => {
          resolve({ localPath, uuid, sizeBytes: receivedBytes });
        });
      });
    });

    req.on('error', (err) => {
      if (err.name === 'AbortError') return; // already handled by timer
      cleanup(err);
    });

    file.on('error', (err) => cleanup(err));
  });
}
