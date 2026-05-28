import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock logger
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock child_process.execFile
const mockExecFile = vi.fn();
vi.mock('child_process', () => ({
  execFile: (...args: any[]) => mockExecFile(...args),
}));

// Mock fs for PlainTextExtractor tests
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: {
      ...actual,
      statSync: vi.fn(actual.statSync),
      openSync: vi.fn(actual.openSync),
      readSync: vi.fn(actual.readSync),
      closeSync: vi.fn(actual.closeSync),
    },
  };
});

import fs from 'fs';
import {
  classifyPdf,
  extractDocumentText,
  EXTRACTION_TIMEOUT_MS,
  MAX_EXTRACTED_CHARS,
  MIN_CHARS_PER_PAGE,
  PdfOcrExtractor,
  PdfTextExtractor,
  PlainTextExtractor,
  validateExtractionTools,
  _setToolsAvailable,
} from './document-extraction.js';

describe('document-extraction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _setToolsAvailable({ pdftotext: true, tesseract: true });
  });

  describe('classifyPdf', () => {
    it('classifies text-rich PDF as text', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          // 200 chars, 1 page — well above threshold
          cb(null, 'A'.repeat(200), '');
        },
      );

      const result = await classifyPdf('/tmp/test.pdf');
      expect(result).toBe('text');
    });

    it('classifies sparse PDF as scanned', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          // Only 10 chars — below MIN_CHARS_PER_PAGE
          cb(null, 'short text', '');
        },
      );

      const result = await classifyPdf('/tmp/test.pdf');
      expect(result).toBe('scanned');
    });

    it('counts pages via form feeds', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          // 3 pages, 150 chars total = 50 chars/page = exactly at threshold
          cb(
            null,
            'A'.repeat(50) + '\f' + 'B'.repeat(50) + '\f' + 'C'.repeat(50),
            '',
          );
        },
      );

      const result = await classifyPdf('/tmp/test.pdf');
      expect(result).toBe('text');
    });

    it('classifies as scanned when pdftotext fails', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(new Error('pdftotext not found'), '', '');
        },
      );

      const result = await classifyPdf('/tmp/test.pdf');
      expect(result).toBe('scanned');
    });

    it('classifies empty output as scanned', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, '   \n  ', '');
        },
      );

      const result = await classifyPdf('/tmp/test.pdf');
      expect(result).toBe('scanned');
    });
  });

  describe('PdfTextExtractor', () => {
    it('extracts text and counts pages', async () => {
      const content = 'Page 1 content\fPage 2 content';
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, content, '');
        },
      );

      const extractor = new PdfTextExtractor();
      const result = await extractor.extract('/tmp/test.pdf');

      expect(result.method).toBe('pdftotext');
      expect(result.pageCount).toBe(2);
      expect(result.text).toBe(content);
      expect(result.truncated).toBe(false);
    });

    it('truncates long text', async () => {
      const longText = 'A'.repeat(MAX_EXTRACTED_CHARS + 500);
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, longText, '');
        },
      );

      const extractor = new PdfTextExtractor();
      const result = await extractor.extract('/tmp/test.pdf');

      expect(result.truncated).toBe(true);
      expect(result.text).toContain('[...truncated]');
      expect(result.text.length).toBeLessThan(longText.length);
    });

    it('calls pdftotext with correct args', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, 'text', '');
        },
      );

      const extractor = new PdfTextExtractor();
      await extractor.extract('/tmp/test.pdf');

      expect(mockExecFile).toHaveBeenCalledWith(
        'pdftotext',
        ['/tmp/test.pdf', '-'],
        expect.objectContaining({ timeout: EXTRACTION_TIMEOUT_MS }),
        expect.any(Function),
      );
    });

    it('rejects on pdftotext failure', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(new Error('pdftotext error'), '', 'error output');
        },
      );

      const extractor = new PdfTextExtractor();
      await expect(extractor.extract('/tmp/test.pdf')).rejects.toThrow();
    });
  });

  describe('PdfOcrExtractor', () => {
    it('extracts text via tesseract', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, 'OCR result text\n', '');
        },
      );

      const extractor = new PdfOcrExtractor();
      const result = await extractor.extract('/tmp/scan.pdf');

      expect(result.method).toBe('tesseract-ocr');
      expect(result.text).toBe('OCR result text');
    });

    it('calls tesseract with correct args', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, 'text', '');
        },
      );

      const extractor = new PdfOcrExtractor();
      await extractor.extract('/tmp/scan.pdf');

      expect(mockExecFile).toHaveBeenCalledWith(
        'tesseract',
        ['/tmp/scan.pdf', 'stdout'],
        expect.objectContaining({ timeout: EXTRACTION_TIMEOUT_MS }),
        expect.any(Function),
      );
    });
  });

  describe('PlainTextExtractor', () => {
    it('advertises plain text and markdown MIME types', () => {
      const extractor = new PlainTextExtractor();
      expect(extractor.supportedMimeTypes).toEqual(
        expect.arrayContaining([
          'text/plain',
          'text/markdown',
          'text/x-markdown',
        ]),
      );
    });

    it('reads file content', async () => {
      (fs.statSync as any).mockReturnValue({ size: 100 });
      (fs.openSync as any).mockReturnValue(42);
      (fs.readSync as any).mockImplementation((_fd: number, buf: Buffer) => {
        const content = Buffer.from('Plain text content');
        content.copy(buf);
        return content.length;
      });
      (fs.closeSync as any).mockReturnValue(undefined);

      const extractor = new PlainTextExtractor();
      const result = await extractor.extract('/tmp/test.txt');

      expect(result.method).toBe('direct-read');
      expect(result.text).toBe('Plain text content');
      expect(result.truncated).toBe(false);
    });
  });

  describe('extractDocumentText', () => {
    it('uses PlainTextExtractor for text/plain', async () => {
      (fs.statSync as any).mockReturnValue({ size: 5 });
      (fs.openSync as any).mockReturnValue(42);
      (fs.readSync as any).mockImplementation((_fd: number, buf: Buffer) => {
        const content = Buffer.from('hello');
        content.copy(buf);
        return content.length;
      });
      (fs.closeSync as any).mockReturnValue(undefined);

      const result = await extractDocumentText('/tmp/test.txt', 'text/plain');
      expect(result.method).toBe('direct-read');
    });

    it.each(['text/markdown', 'text/x-markdown'])(
      'uses PlainTextExtractor for %s',
      async (mime) => {
        const md = '# Heading';
        (fs.statSync as any).mockReturnValue({ size: md.length });
        (fs.openSync as any).mockReturnValue(42);
        (fs.readSync as any).mockImplementation((_fd: number, buf: Buffer) => {
          const content = Buffer.from(md);
          content.copy(buf);
          return content.length;
        });
        (fs.closeSync as any).mockReturnValue(undefined);

        const result = await extractDocumentText('/tmp/notes.md', mime);
        expect(result.method).toBe('direct-read');
        expect(result.text).toBe(md);
      },
    );

    it('uses PdfTextExtractor for text-based PDFs', async () => {
      // classify → text, then extract
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, 'A'.repeat(200), '');
        },
      );

      const result = await extractDocumentText(
        '/tmp/test.pdf',
        'application/pdf',
      );
      expect(result.method).toBe('pdftotext');
    });

    it('uses PdfOcrExtractor for scanned PDFs', async () => {
      let callCount = 0;
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          callCount++;
          if (callCount === 1) {
            // classifyPdf call — return sparse text
            cb(null, 'x', '');
          } else {
            // tesseract call
            cb(null, 'OCR text', '');
          }
        },
      );

      const result = await extractDocumentText(
        '/tmp/scan.pdf',
        'application/pdf',
      );
      expect(result.method).toBe('tesseract-ocr');
    });

    it('throws when pdftotext unavailable', async () => {
      _setToolsAvailable({ pdftotext: false, tesseract: true });

      await expect(
        extractDocumentText('/tmp/test.pdf', 'application/pdf'),
      ).rejects.toThrow('pdftotext not installed');
    });

    it('throws when tesseract unavailable for scanned PDF', async () => {
      _setToolsAvailable({ pdftotext: true, tesseract: false });
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, 'x', ''); // sparse → scanned
        },
      );

      await expect(
        extractDocumentText('/tmp/scan.pdf', 'application/pdf'),
      ).rejects.toThrow('tesseract not installed');
    });

    it('throws for unsupported MIME type', async () => {
      await expect(
        extractDocumentText('/tmp/test.docx', 'application/vnd.ms-word'),
      ).rejects.toThrow('Unsupported MIME type');
    });
  });

  describe('validateExtractionTools', () => {
    it('returns available tools', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(null, 'version 1.0', '');
        },
      );

      const result = await validateExtractionTools();
      expect(result.pdftotext).toBe(true);
      expect(result.tesseract).toBe(true);
    });

    it('detects missing tools', async () => {
      mockExecFile.mockImplementation(
        (_cmd: string, _args: string[], _opts: any, cb: any) => {
          cb(new Error('not found'), '', '');
        },
      );

      const result = await validateExtractionTools();
      expect(result.pdftotext).toBe(false);
      expect(result.tesseract).toBe(false);
    });
  });

  describe('constants', () => {
    it('exports expected values', () => {
      expect(EXTRACTION_TIMEOUT_MS).toBe(180_000);
      expect(MAX_EXTRACTED_CHARS).toBe(200_000);
      expect(MIN_CHARS_PER_PAGE).toBe(50);
    });
  });
});
