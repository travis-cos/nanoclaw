/**
 * Document text extraction — pluggable interface with PDF and plaintext implementations.
 *
 * Classifies PDFs as text-based or scanned, then dispatches to the appropriate
 * extractor. All CLI tools invoked via execFile with argument arrays (no shell).
 */
import { execFile } from 'child_process';
import fs from 'fs';

import { logger } from './logger.js';

export const EXTRACTION_TIMEOUT_MS = 180_000; // 180 seconds
export const MAX_EXTRACTED_CHARS = 200_000; // 200K char cap
export const MIN_CHARS_PER_PAGE = 50; // below this → scanned

export interface TextExtractor {
  supportedMimeTypes: string[];
  extract(filePath: string): Promise<ExtractionResult>;
}

export interface ExtractionResult {
  text: string;
  pageCount?: number;
  method: 'pdftotext' | 'tesseract-ocr' | 'direct-read';
  truncated: boolean;
}

/**
 * MIME types that PlainTextExtractor can handle as a direct UTF-8 read.
 * Markdown variants are included — they are plain text with formatting conventions.
 */
export const PLAIN_TEXT_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'text/x-markdown',
] as const;

/** Track which tools are available (set by validateExtractionTools). */
let toolsAvailable = { pdftotext: false, tesseract: false };

function truncateText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_EXTRACTED_CHARS) {
    return { text, truncated: false };
  }
  return {
    text: text.slice(0, MAX_EXTRACTED_CHARS) + '\n[...truncated]',
    truncated: true,
  };
}

function execFileAsync(
  cmd: string,
  args: string[],
  timeout = EXTRACTION_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout, maxBuffer: MAX_EXTRACTED_CHARS * 2 },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/**
 * Classify a PDF as text-based or scanned.
 * Runs pdftotext and checks if output has meaningful content.
 */
export async function classifyPdf(
  filePath: string,
): Promise<'text' | 'scanned'> {
  try {
    const { stdout } = await execFileAsync('pdftotext', [filePath, '-']);
    const text = stdout.trim();
    // Rough page estimate: pdftotext inserts form feeds between pages
    const pages = Math.max(1, (stdout.match(/\f/g) || []).length + 1);
    const charsPerPage = text.length / pages;
    return charsPerPage >= MIN_CHARS_PER_PAGE ? 'text' : 'scanned';
  } catch {
    return 'scanned'; // If pdftotext fails, assume scanned
  }
}

/** Extract text from a text-based PDF using pdftotext (poppler-utils). */
export class PdfTextExtractor implements TextExtractor {
  supportedMimeTypes = ['application/pdf'];

  async extract(filePath: string): Promise<ExtractionResult> {
    const { stdout } = await execFileAsync('pdftotext', [filePath, '-']);
    const pages = Math.max(1, (stdout.match(/\f/g) || []).length + 1);
    const { text, truncated } = truncateText(stdout.trim());
    return { text, pageCount: pages, method: 'pdftotext', truncated };
  }
}

/** Extract text from a scanned PDF using tesseract OCR. */
export class PdfOcrExtractor implements TextExtractor {
  supportedMimeTypes = ['application/pdf'];

  async extract(filePath: string): Promise<ExtractionResult> {
    const { stdout } = await execFileAsync('tesseract', [filePath, 'stdout']);
    const { text, truncated } = truncateText(stdout.trim());
    return { text, method: 'tesseract-ocr', truncated };
  }
}

/** Extract text from plain text files by direct read. */
export class PlainTextExtractor implements TextExtractor {
  supportedMimeTypes = [...PLAIN_TEXT_MIME_TYPES];

  async extract(filePath: string): Promise<ExtractionResult> {
    const stat = fs.statSync(filePath);
    // Read only up to the char cap to avoid memory issues
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(stat.size, MAX_EXTRACTED_CHARS + 1));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const raw = buf.subarray(0, bytesRead).toString('utf-8');
    const { text, truncated } = truncateText(raw);
    return { text, method: 'direct-read', truncated };
  }
}

/**
 * High-level extraction: selects extractor based on MIME type and PDF classification.
 */
export async function extractDocumentText(
  filePath: string,
  mimeType: string,
): Promise<ExtractionResult> {
  if ((PLAIN_TEXT_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return new PlainTextExtractor().extract(filePath);
  }

  if (mimeType === 'application/pdf') {
    if (!toolsAvailable.pdftotext) {
      throw new Error('PDF extraction unavailable: pdftotext not installed');
    }

    const classification = await classifyPdf(filePath);

    if (classification === 'text') {
      return new PdfTextExtractor().extract(filePath);
    }

    // Scanned PDF — try OCR
    if (toolsAvailable.tesseract) {
      return new PdfOcrExtractor().extract(filePath);
    }

    throw new Error('OCR unavailable: tesseract not installed (scanned PDF)');
  }

  throw new Error(`Unsupported MIME type: ${mimeType}`);
}

/**
 * Validate that required CLI tools are available.
 * Called at startup. Logs warnings but never crashes.
 */
export async function validateExtractionTools(): Promise<{
  pdftotext: boolean;
  tesseract: boolean;
}> {
  const check = async (cmd: string, args: string[]): Promise<boolean> => {
    try {
      await execFileAsync(cmd, args, 5000);
      return true;
    } catch {
      return false;
    }
  };

  const [pdftotext, tesseract] = await Promise.all([
    check('pdftotext', ['-v']),
    check('tesseract', ['--version']),
  ]);

  toolsAvailable = { pdftotext, tesseract };

  if (!pdftotext) {
    logger.warn('pdftotext not found — PDF text extraction disabled');
  }
  if (!tesseract) {
    logger.warn('tesseract not found — OCR for scanned PDFs disabled');
  }

  return toolsAvailable;
}

/** For testing: override tool availability flags. */
export function _setToolsAvailable(tools: {
  pdftotext: boolean;
  tesseract: boolean;
}): void {
  toolsAvailable = tools;
}
