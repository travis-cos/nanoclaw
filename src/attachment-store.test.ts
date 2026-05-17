import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock config to use temp dirs — factory cannot reference outer variables (hoisted)
vi.mock('./config.js', async () => {
  const os = await import('os');
  const path = await import('path');
  return {
    DATA_DIR: path.join(os.tmpdir(), 'nanoclaw-store-test'),
  };
});

// Mock logger
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  AttachmentSidecar,
  cleanupOrphanedFiles,
  cleanupStaging,
  ensureAttachmentDirs,
  keepAttachment,
  KEPT_DIR,
  readSidecar,
  STAGING_DIR,
  STAGING_MAX_AGE_MS,
  writeSidecar,
} from './attachment-store.js';

// Derive tmpBase from the mocked STAGING_DIR
const tmpBase = path.dirname(path.dirname(STAGING_DIR));

function makeSidecar(
  overrides: Partial<AttachmentSidecar> = {},
): AttachmentSidecar {
  return {
    uuid: 'test-uuid-1234',
    originalFilename: 'report.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    chatJid: 'tg:-100123',
    senderName: 'Alice',
    receivedAt: new Date().toISOString(),
    extractionMethod: 'pdftotext',
    extractedChars: 500,
    truncated: false,
    kept: false,
    ...overrides,
  };
}

describe('attachment-store', () => {
  beforeEach(() => {
    fs.mkdirSync(tmpBase, { recursive: true });
    ensureAttachmentDirs();
  });

  afterEach(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  describe('ensureAttachmentDirs', () => {
    it('creates staging and kept directories', () => {
      expect(fs.existsSync(STAGING_DIR)).toBe(true);
      expect(fs.existsSync(KEPT_DIR)).toBe(true);
    });

    it('is idempotent', () => {
      ensureAttachmentDirs();
      expect(fs.existsSync(STAGING_DIR)).toBe(true);
    });
  });

  describe('writeSidecar / readSidecar', () => {
    it('writes and reads a sidecar', () => {
      const sidecar = makeSidecar();
      writeSidecar(sidecar);
      const result = readSidecar('test-uuid-1234');
      expect(result).toEqual(sidecar);
    });

    it('returns null for non-existent sidecar', () => {
      expect(readSidecar('nonexistent')).toBeNull();
    });

    it('overwrites existing sidecar', () => {
      writeSidecar(makeSidecar({ extractedChars: 100 }));
      writeSidecar(makeSidecar({ extractedChars: 999 }));
      const result = readSidecar('test-uuid-1234');
      expect(result?.extractedChars).toBe(999);
    });
  });

  describe('keepAttachment', () => {
    it('moves file and sidecar to kept/{date}/', () => {
      const sidecar = makeSidecar();
      writeSidecar(sidecar);
      // Create a fake attachment file
      fs.writeFileSync(
        path.join(STAGING_DIR, 'test-uuid-1234.pdf'),
        'fake pdf',
      );

      const result = keepAttachment('test-uuid-1234');
      expect(result.ok).toBe(true);

      // Staging should be empty
      expect(fs.existsSync(path.join(STAGING_DIR, 'test-uuid-1234.json'))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(STAGING_DIR, 'test-uuid-1234.pdf'))).toBe(
        false,
      );

      // Kept directory should have the files
      const dateDir = new Date().toISOString().slice(0, 10);
      const keptDir = path.join(KEPT_DIR, dateDir);
      expect(fs.existsSync(path.join(keptDir, 'test-uuid-1234.json'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(keptDir, 'test-uuid-1234.pdf'))).toBe(
        true,
      );

      // Sidecar should have kept=true
      const keptSidecar = JSON.parse(
        fs.readFileSync(path.join(keptDir, 'test-uuid-1234.json'), 'utf-8'),
      );
      expect(keptSidecar.kept).toBe(true);
    });

    it('returns error when sidecar not found', () => {
      const result = keepAttachment('nonexistent');
      expect(result.ok).toBe(false);
      expect(result.error).toContain('Sidecar not found');
    });

    it('returns error when attachment file missing', () => {
      writeSidecar(makeSidecar());
      // No attachment file created
      const result = keepAttachment('test-uuid-1234');
      expect(result.ok).toBe(false);
      expect(result.error).toContain('Attachment file not found');
    });

    it('is idempotent for already-kept attachments', () => {
      writeSidecar(makeSidecar({ kept: true }));
      const result = keepAttachment('test-uuid-1234');
      expect(result.ok).toBe(true);
    });
  });

  describe('cleanupStaging', () => {
    it('deletes expired non-kept files', () => {
      const expired = makeSidecar({
        uuid: 'expired-uuid',
        receivedAt: new Date(
          Date.now() - STAGING_MAX_AGE_MS - 1000,
        ).toISOString(),
      });
      writeSidecar(expired);
      fs.writeFileSync(path.join(STAGING_DIR, 'expired-uuid.pdf'), 'old');

      const deleted = cleanupStaging();
      expect(deleted).toBe(1);
      expect(fs.existsSync(path.join(STAGING_DIR, 'expired-uuid.json'))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(STAGING_DIR, 'expired-uuid.pdf'))).toBe(
        false,
      );
    });

    it('preserves non-expired files', () => {
      const fresh = makeSidecar({ uuid: 'fresh-uuid' });
      writeSidecar(fresh);
      fs.writeFileSync(path.join(STAGING_DIR, 'fresh-uuid.pdf'), 'new');

      const deleted = cleanupStaging();
      expect(deleted).toBe(0);
      expect(fs.existsSync(path.join(STAGING_DIR, 'fresh-uuid.json'))).toBe(
        true,
      );
    });

    it('preserves kept files even if expired', () => {
      const kept = makeSidecar({
        uuid: 'kept-uuid',
        kept: true,
        receivedAt: new Date(
          Date.now() - STAGING_MAX_AGE_MS - 1000,
        ).toISOString(),
      });
      writeSidecar(kept);
      fs.writeFileSync(path.join(STAGING_DIR, 'kept-uuid.pdf'), 'kept');

      const deleted = cleanupStaging();
      expect(deleted).toBe(0);
    });

    it('returns 0 when staging is empty', () => {
      expect(cleanupStaging()).toBe(0);
    });

    it('handles corrupt sidecar gracefully', () => {
      fs.writeFileSync(path.join(STAGING_DIR, 'corrupt.json'), 'not json{{{');
      expect(cleanupStaging()).toBe(0);
    });
  });

  describe('cleanupOrphanedFiles', () => {
    it('deletes files without sidecars', () => {
      fs.writeFileSync(path.join(STAGING_DIR, 'orphan-uuid.pdf'), 'orphan');

      const deleted = cleanupOrphanedFiles();
      expect(deleted).toBe(1);
      expect(fs.existsSync(path.join(STAGING_DIR, 'orphan-uuid.pdf'))).toBe(
        false,
      );
    });

    it('preserves files with matching sidecars', () => {
      writeSidecar(makeSidecar({ uuid: 'valid-uuid' }));
      fs.writeFileSync(path.join(STAGING_DIR, 'valid-uuid.pdf'), 'valid');

      const deleted = cleanupOrphanedFiles();
      expect(deleted).toBe(0);
      expect(fs.existsSync(path.join(STAGING_DIR, 'valid-uuid.pdf'))).toBe(
        true,
      );
    });

    it('ignores .json and .tmp files', () => {
      fs.writeFileSync(path.join(STAGING_DIR, 'random.tmp'), 'temp');
      const deleted = cleanupOrphanedFiles();
      expect(deleted).toBe(0);
    });

    it('returns 0 when staging directory is empty', () => {
      expect(cleanupOrphanedFiles()).toBe(0);
    });
  });
});
