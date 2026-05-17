/**
 * Attachment storage lifecycle management.
 *
 * Files land in staging/ with JSON sidecars. They can be kept permanently
 * or auto-deleted after 24 hours by the daily cleanup job.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { logger } from './logger.js';

export const STAGING_DIR = path.join(DATA_DIR, 'attachments', 'staging');
export const KEPT_DIR = path.join(DATA_DIR, 'attachments', 'kept');
export const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
export const CLEANUP_HOUR = parseInt(
  process.env.ATTACHMENT_CLEANUP_HOUR || '3',
  10,
);

export interface AttachmentSidecar {
  uuid: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  chatJid: string;
  senderName: string;
  receivedAt: string;
  extractionMethod: string;
  extractedChars: number;
  truncated: boolean;
  kept: boolean;
}

/** Ensure staging and kept directories exist. */
export function ensureAttachmentDirs(): void {
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  fs.mkdirSync(KEPT_DIR, { recursive: true });
}

/** Write a JSON sidecar alongside the attachment in staging. */
export function writeSidecar(sidecar: AttachmentSidecar): void {
  const filePath = path.join(STAGING_DIR, `${sidecar.uuid}.json`);
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(sidecar, null, 2));
  fs.renameSync(tempPath, filePath);
}

/** Read a sidecar by UUID from staging. Returns null if not found. */
export function readSidecar(uuid: string): AttachmentSidecar | null {
  const filePath = path.join(STAGING_DIR, `${uuid}.json`);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Move an attachment from staging to kept/{YYYY-MM-DD}/.
 * Updates the sidecar's kept flag.
 */
export function keepAttachment(uuid: string): { ok: boolean; error?: string } {
  const sidecar = readSidecar(uuid);
  if (!sidecar) {
    return { ok: false, error: 'Sidecar not found' };
  }
  if (sidecar.kept) {
    return { ok: true }; // Already kept — idempotent
  }

  // Find the attachment file (uuid.{ext})
  const attachmentFile = findAttachmentFile(STAGING_DIR, uuid);
  if (!attachmentFile) {
    return { ok: false, error: 'Attachment file not found in staging' };
  }

  const dateDir = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const destDir = path.join(KEPT_DIR, dateDir);
  fs.mkdirSync(destDir, { recursive: true });

  const sidecarSrc = path.join(STAGING_DIR, `${uuid}.json`);
  const sidecarDest = path.join(destDir, `${uuid}.json`);
  const fileDest = path.join(destDir, path.basename(attachmentFile));

  // Update sidecar before moving
  sidecar.kept = true;
  fs.writeFileSync(sidecarSrc, JSON.stringify(sidecar, null, 2));

  fs.renameSync(attachmentFile, fileDest);
  fs.renameSync(sidecarSrc, sidecarDest);

  logger.info({ uuid, dest: destDir }, 'Attachment moved to kept storage');
  return { ok: true };
}

/**
 * Delete staging files older than STAGING_MAX_AGE_MS where kept=false.
 * Returns count of deleted file pairs.
 */
export function cleanupStaging(): number {
  let deleted = 0;
  const now = Date.now();

  let files: string[];
  try {
    files = fs.readdirSync(STAGING_DIR);
  } catch {
    return 0;
  }

  const sidecarFiles = files.filter((f) => f.endsWith('.json'));

  for (const sidecarFile of sidecarFiles) {
    const filePath = path.join(STAGING_DIR, sidecarFile);
    try {
      const sidecar: AttachmentSidecar = JSON.parse(
        fs.readFileSync(filePath, 'utf-8'),
      );
      if (sidecar.kept) continue;

      const age = now - new Date(sidecar.receivedAt).getTime();
      if (age < STAGING_MAX_AGE_MS) continue;

      // Delete attachment file
      const attachmentFile = findAttachmentFile(STAGING_DIR, sidecar.uuid);
      if (attachmentFile) {
        fs.unlinkSync(attachmentFile);
      }
      // Delete sidecar
      fs.unlinkSync(filePath);
      deleted++;
      logger.info(
        { uuid: sidecar.uuid, ageHours: Math.round(age / 3600000) },
        'Deleted expired staging attachment',
      );
    } catch (err) {
      logger.error({ file: sidecarFile, err }, 'Error during staging cleanup');
    }
  }

  return deleted;
}

/**
 * Delete files in staging that have no matching sidecar (orphans from unclean shutdown).
 * Returns count of deleted files.
 */
export function cleanupOrphanedFiles(): number {
  let deleted = 0;

  let files: string[];
  try {
    files = fs.readdirSync(STAGING_DIR);
  } catch {
    return 0;
  }

  // Collect all UUIDs that have sidecars
  const sidecarUuids = new Set(
    files
      .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
      .map((f) => f.replace('.json', '')),
  );

  // Non-sidecar, non-tmp files without a matching sidecar are orphans
  for (const file of files) {
    if (file.endsWith('.json') || file.endsWith('.tmp')) continue;

    const uuid = file.replace(/\.[^.]+$/, ''); // strip extension
    if (!sidecarUuids.has(uuid)) {
      try {
        fs.unlinkSync(path.join(STAGING_DIR, file));
        deleted++;
        logger.warn({ file }, 'Deleted orphaned staging file');
      } catch (err) {
        logger.error({ file, err }, 'Error deleting orphaned file');
      }
    }
  }

  return deleted;
}

/** Find the attachment file for a UUID in a directory (uuid.{ext}). */
function findAttachmentFile(dir: string, uuid: string): string | null {
  try {
    const files = fs.readdirSync(dir);
    const match = files.find(
      (f) =>
        f.startsWith(uuid) && !f.endsWith('.json') && !f.endsWith('.tmp'),
    );
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}
