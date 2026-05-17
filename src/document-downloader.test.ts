import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock logger
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock https
const mockGet = vi.fn();
vi.mock('https', () => ({
  default: { get: (...args: any[]) => mockGet(...args) },
  get: (...args: any[]) => mockGet(...args),
}));

import {
  downloadDocument,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOCUMENT_SIZE,
} from './document-downloader.js';

let stagingDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-dl-test-'));
});

afterEach(() => {
  fs.rmSync(stagingDir, { recursive: true, force: true });
});

function makeResponse(opts: {
  statusCode?: number;
  contentLength?: number;
  data?: Buffer[];
}) {
  const res = new EventEmitter() as any;
  res.statusCode = opts.statusCode ?? 200;
  res.headers = {};
  if (opts.contentLength !== undefined) {
    res.headers['content-length'] = String(opts.contentLength);
  }
  res.pipe = vi.fn((dest: any) => {
    for (const chunk of opts.data ?? [Buffer.from('hello')]) {
      res.emit('data', chunk);
      dest.write(chunk);
    }
    setTimeout(() => dest.emit('finish'), 5);
    return dest;
  });
  res.resume = vi.fn();
  res.destroy = vi.fn();
  return res;
}

describe('downloadDocument', () => {
  it('downloads file with UUID filename', async () => {
    const data = Buffer.from('PDF content here');
    const res = makeResponse({ data: [data], contentLength: data.length });

    mockGet.mockImplementation((_url: string, _opts: any, cb: any) => {
      cb(res);
      return new EventEmitter();
    });

    const result = await downloadDocument(
      'https://example.com/file.pdf',
      stagingDir,
      '.pdf',
    );

    expect(result.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.localPath).toContain(stagingDir);
    expect(result.localPath).toMatch(/\.pdf$/);
    expect(result.sizeBytes).toBe(data.length);
    expect(fs.existsSync(result.localPath)).toBe(true);
  });

  it('adds dot to extension if missing', async () => {
    const res = makeResponse({ data: [Buffer.from('txt')] });
    mockGet.mockImplementation((_url: string, _opts: any, cb: any) => {
      cb(res);
      return new EventEmitter();
    });

    const result = await downloadDocument(
      'https://example.com/file.txt',
      stagingDir,
      'txt',
    );
    expect(result.localPath).toMatch(/\.txt$/);
  });

  it('rejects on non-200 status', async () => {
    const res = makeResponse({ statusCode: 404 });
    mockGet.mockImplementation((_url: string, _opts: any, cb: any) => {
      cb(res);
      return new EventEmitter();
    });

    await expect(
      downloadDocument('https://example.com/nope', stagingDir, '.pdf'),
    ).rejects.toThrow('HTTP 404');
  });

  it('rejects when Content-Length exceeds limit', async () => {
    const res = makeResponse({
      contentLength: MAX_DOCUMENT_SIZE + 1,
      data: [],
    });
    mockGet.mockImplementation((_url: string, _opts: any, cb: any) => {
      cb(res);
      return new EventEmitter();
    });

    await expect(
      downloadDocument('https://example.com/big.pdf', stagingDir, '.pdf'),
    ).rejects.toThrow('File too large');
  });

  it('rejects when streaming bytes exceed limit', async () => {
    const bigChunk = Buffer.alloc(MAX_DOCUMENT_SIZE + 1, 'x');
    const res = makeResponse({ data: [bigChunk] });
    mockGet.mockImplementation((_url: string, _opts: any, cb: any) => {
      cb(res);
      return new EventEmitter();
    });

    await expect(
      downloadDocument('https://example.com/huge.pdf', stagingDir, '.pdf'),
    ).rejects.toThrow('exceeded');
  });

  it('rejects on network error', async () => {
    mockGet.mockImplementation((_url: string, _opts: any, _cb: any) => {
      const req = new EventEmitter();
      setTimeout(() => req.emit('error', new Error('ECONNRESET')), 5);
      return req;
    });

    await expect(
      downloadDocument('https://example.com/fail.pdf', stagingDir, '.pdf'),
    ).rejects.toThrow('ECONNRESET');
  });

  it('cleans up partial file on failure', async () => {
    const res = makeResponse({ statusCode: 500 });
    mockGet.mockImplementation((_url: string, _opts: any, cb: any) => {
      cb(res);
      return new EventEmitter();
    });

    try {
      await downloadDocument(
        'https://example.com/fail.pdf',
        stagingDir,
        '.pdf',
      );
    } catch {
      // expected
    }

    // Staging dir should have no leftover files
    const files = fs.readdirSync(stagingDir);
    expect(files.length).toBe(0);
  });

  it('exports expected constants', () => {
    expect(MAX_DOCUMENT_SIZE).toBe(20 * 1024 * 1024);
    expect(DOWNLOAD_TIMEOUT_MS).toBe(60_000);
  });
});
