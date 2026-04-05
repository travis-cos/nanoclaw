/**
 * Voice transcription module using whisper.cpp
 *
 * Provides:
 * - transcribeAudio(wavPath) — low-level: transcribe a WAV file
 * - transcribeFromUrl(url) — high-level: download → convert → transcribe → cleanup
 *
 * Configured via WHISPER_BIN and WHISPER_MODEL env vars.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';

import { logger } from './logger.js';

export interface TranscriptionResult {
  text: string;
}

const WHISPER_TIMEOUT = 10 * 60_000;

function getWhisperBin(): string {
  return process.env.WHISPER_BIN || 'whisper-cli';
}

function getWhisperModel(): string {
  return (
    process.env.WHISPER_MODEL ||
    path.join(process.cwd(), 'data', 'models', 'ggml-small.bin')
  );
}

/**
 * Transcribe a WAV audio file using whisper.cpp.
 * The file must be 16kHz mono WAV (convert with ffmpeg before calling).
 */
export function transcribeAudio(wavPath: string): Promise<TranscriptionResult> {
  const bin = getWhisperBin();
  const model = getWhisperModel();
  const args = [
    '-m',
    model,
    '-f',
    wavPath,
    '--no-timestamps',
    '-nt',
    '-l',
    'auto',
  ];

  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: WHISPER_TIMEOUT }, (err, stdout, stderr) => {
      if (err) {
        logger.error(
          { err, stderr: stderr?.slice(-500) },
          'whisper.cpp transcription failed',
        );
        reject(new Error(`Transcription failed: ${err.message}`));
        return;
      }

      const text = stdout.trim();
      if (!text) {
        reject(new Error('Transcription returned empty result'));
        return;
      }

      resolve({ text });
    });
  });
}

/**
 * Download a file from a URL to a temp path.
 */
function downloadFile(url: string, ext: string): Promise<string> {
  const tmpPath = path.join(os.tmpdir(), `nanoclaw-voice-${Date.now()}${ext}`);

  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(tmpPath);
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          file.close();
          fs.unlink(tmpPath, () => {});
          reject(new Error(`File download failed: HTTP ${res.statusCode}`));
          return;
        }
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => resolve(tmpPath));
        });
      })
      .on('error', (err) => {
        file.close();
        fs.unlink(tmpPath, () => {});
        reject(err);
      });
  });
}

/**
 * Convert audio to 16kHz mono WAV for whisper.cpp.
 */
function convertToWav(inputPath: string): Promise<string> {
  const wavPath = inputPath.replace(/\.[^.]+$/, '.wav');
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-i', inputPath, '-ar', '16000', '-ac', '1', '-f', 'wav', wavPath, '-y'],
      { timeout: 2 * 60_000 },
      (err) => {
        if (err) {
          reject(new Error(`ffmpeg conversion failed: ${err.message}`));
          return;
        }
        resolve(wavPath);
      },
    );
  });
}

/**
 * Remove temp files, swallowing errors.
 */
function cleanupFiles(...paths: string[]): void {
  for (const p of paths) {
    fs.unlink(p, () => {});
  }
}

/**
 * Full pipeline: download audio from URL → convert to WAV → transcribe → cleanup.
 * Returns the transcript text.
 */
export async function transcribeFromUrl(
  url: string,
  ext = '.oga',
): Promise<string> {
  let audioPath: string | undefined;
  let wavPath: string | undefined;
  try {
    audioPath = await downloadFile(url, ext);
    wavPath = await convertToWav(audioPath);
    const result = await transcribeAudio(wavPath);
    return result.text;
  } finally {
    if (audioPath || wavPath)
      cleanupFiles(...([audioPath, wavPath].filter(Boolean) as string[]));
  }
}
