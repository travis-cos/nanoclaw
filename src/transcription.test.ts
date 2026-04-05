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

import { transcribeAudio } from './transcription.js';

describe('transcribeAudio', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.WHISPER_BIN;
    delete process.env.WHISPER_MODEL;
  });

  it('calls whisper-cli with correct default args', async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: any, cb: any) => {
        cb(null, 'Hello world\n', '');
      },
    );

    const result = await transcribeAudio('/tmp/test.wav');

    expect(result.text).toBe('Hello world');
    expect(mockExecFile).toHaveBeenCalledWith(
      'whisper-cli',
      expect.arrayContaining([
        '-f',
        '/tmp/test.wav',
        '--no-timestamps',
        '-nt',
        '-l',
        'auto',
      ]),
      expect.objectContaining({ timeout: 10 * 60_000 }),
      expect.any(Function),
    );
  });

  it('uses WHISPER_BIN env var when set', async () => {
    process.env.WHISPER_BIN = '/opt/whisper/bin/whisper';
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: any, cb: any) => {
        cb(null, 'test', '');
      },
    );

    await transcribeAudio('/tmp/test.wav');

    expect(mockExecFile).toHaveBeenCalledWith(
      '/opt/whisper/bin/whisper',
      expect.any(Array),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('uses WHISPER_MODEL env var when set', async () => {
    process.env.WHISPER_MODEL = '/data/ggml-medium.bin';
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: any, cb: any) => {
        cb(null, 'test', '');
      },
    );

    await transcribeAudio('/tmp/test.wav');

    expect(mockExecFile).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['-m', '/data/ggml-medium.bin']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('rejects when whisper-cli fails', async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: any, cb: any) => {
        cb(new Error('whisper-cli not found'), '', 'error output');
      },
    );

    await expect(transcribeAudio('/tmp/test.wav')).rejects.toThrow(
      'Transcription failed',
    );
  });

  it('rejects when whisper-cli returns empty output', async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: any, cb: any) => {
        cb(null, '   \n  ', '');
      },
    );

    await expect(transcribeAudio('/tmp/test.wav')).rejects.toThrow(
      'empty result',
    );
  });

  it('trims whitespace from transcript', async () => {
    mockExecFile.mockImplementation(
      (_cmd: string, _args: string[], _opts: any, cb: any) => {
        cb(null, '  Hello world  \n\n', '');
      },
    );

    const result = await transcribeAudio('/tmp/test.wav');
    expect(result.text).toBe('Hello world');
  });
});
