import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB (PLAN.md Section 8)

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const SEGMENT_FILE_RE = /^seg-\d{3}\.mov$/;

export function isSegmentFilename(filename: string): boolean {
  return SEGMENT_FILE_RE.test(filename);
}

export function sanitizeId(input: string, label: string): string {
  if (!input || !SAFE_SEGMENT_RE.test(input) || input.includes('..')) {
    throw new Error(`Invalid ${label}: '${input}'`);
  }
  return input;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Generates the Mac-owned target paths for an uploaded file.
 * Never trusts paths supplied by the phone (PLAN.md Section 4.6).
 */
export function resolveUploadPaths(
  recordingsDir: string,
  sessionId: string,
  deviceName: string,
  filename: string,
): { dir: string; partialPath: string; finalPath: string } {
  const safeSession = sanitizeId(sessionId, 'sessionId');
  const safeDevice = sanitizeId(deviceName.replace(/[^a-zA-Z0-9_-]+/g, '-'), 'deviceName');
  const safeFile = sanitizeId(filename, 'filename');
  const allowedFiles = new Set(['timing.jsonl', 'device.json', 'events.jsonl', 'recovery.json']);
  const isSegment = isSegmentFilename(safeFile);
  if (!allowedFiles.has(safeFile) && !isSegment) {
    throw new Error(`Disallowed upload filename: '${safeFile}'`);
  }
  const dir = path.join(recordingsDir, safeSession, 'originals', safeDevice);
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir,
    partialPath: path.join(dir, `${safeFile}.partial`),
    finalPath: path.join(dir, safeFile),
  };
}

export function getNextOffsetBytes(partialPath: string): number {
  try {
    return fs.statSync(partialPath).size;
  } catch {
    return 0;
  }
}

export function appendVerifiedChunk(
  partialPath: string,
  offset: number,
  chunk: Buffer,
  expectedSha256: string,
): { ok: true; nextOffsetBytes: number } | { ok: false; code: number; error: string; nextOffsetBytes: number } {
  const currentSize = getNextOffsetBytes(partialPath);
  if (offset !== currentSize) {
    return {
      ok: false,
      code: 409,
      error: `Offset mismatch: expected ${currentSize}, got ${offset}`,
      nextOffsetBytes: currentSize,
    };
  }
  const actualHash = sha256Buffer(chunk);
  if (expectedSha256 && actualHash.toLowerCase() !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      code: 422,
      error: `Chunk SHA-256 mismatch: expected ${expectedSha256}, got ${actualHash}`,
      nextOffsetBytes: currentSize,
    };
  }
  const fd = fs.openSync(partialPath, 'a');
  try {
    fs.writeSync(fd, chunk, 0, chunk.length, offset);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, nextOffsetBytes: currentSize + chunk.length };
}

export async function finalizeVerifiedUpload(
  partialPath: string,
  finalPath: string,
  expectedSha256: string,
  expectedSizeBytes?: number,
): Promise<{ ok: true; sha256: string; sizeBytes: number } | { ok: false; error: string }> {
  if (!fs.existsSync(partialPath)) {
    return { ok: false, error: 'Partial upload file not found' };
  }
  const stat = fs.statSync(partialPath);
  if (expectedSizeBytes !== undefined && stat.size !== expectedSizeBytes) {
    return { ok: false, error: `Size mismatch: expected ${expectedSizeBytes}, got ${stat.size}` };
  }
  const actualSha = await sha256File(partialPath);
  if (actualSha.toLowerCase() !== expectedSha256.toLowerCase()) {
    return { ok: false, error: `Whole-file SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}` };
  }
  // If an identical read-only file already exists, leave it alone
  if (fs.existsSync(finalPath)) {
    try {
      fs.chmodSync(finalPath, 0o644);
    } catch {
      // ignore
    }
  }
  fs.renameSync(partialPath, finalPath);
  // Originals are read-only after verification (PLAN.md Section 7.7 & 8)
  fs.chmodSync(finalPath, 0o444);
  return { ok: true, sha256: actualSha, sizeBytes: stat.size };
}

/**
 * Links a verified recording file into the user-friendly folder layout:
 *   `<recordingsDir>/Phones Capture Data/<Phone Name>/<sessionId>/<filename>`
 * Uses a hardlink on the same volume so it takes zero extra disk space.
 */
export function linkIntoPhoneFolder(
  recordingsDir: string,
  sessionId: string,
  deviceName: string,
  filename: string,
  sourcePath: string,
): string {
  const safeSession = sanitizeId(sessionId, 'sessionId');
  const safeFile = sanitizeId(filename, 'filename');
  const folderName = deviceName.replace(/[/\\:*?"<>|]/g, '-').replace(/\.\./g, '-').trim() || 'Unknown Phone';
  const targetDir = path.join(recordingsDir, 'Phones Capture Data', folderName, safeSession);
  fs.mkdirSync(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, safeFile);
  try {
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    fs.linkSync(sourcePath, targetPath);
  } catch {
    fs.copyFileSync(sourcePath, targetPath);
  }
  return targetPath;
}

export interface StitchResult {
  ok: true;
  stitched: boolean;
  outputPath: string;
  segmentCount: number;
  sizeBytes: number;
  durationSec?: number;
  removedSegments?: string[];
}

/**
 * Losslessly concatenates numbered `seg-NNN.mov` files in `dir` using FFmpeg stream copy.
 * If only one segment is present, returns it as-is with `stitched: false`.
 * Once `full.mov` is verified via `ffprobe` (duration > 0 and non-empty), removes raw
 * `seg-NNN.mov` files and `concat-list.txt` when `cleanupSegments` is true (default)
 * so disk usage isn't doubled. If FFmpeg or verification fails, raw segments are kept.
 */
export async function stitchSegmentsLossless(
  dir: string,
  outputFilename = 'full.mov',
  options: { cleanupSegments?: boolean } = {},
): Promise<StitchResult | { ok: false; error: string }> {
  const cleanupSegments = options.cleanupSegments !== false;
  const safeOut = sanitizeId(outputFilename, 'outputFilename');
  const entries = fs.readdirSync(dir).filter((f) => isSegmentFilename(f)).sort();
  if (entries.length === 0) {
    return { ok: false, error: 'No segment files found to stitch' };
  }
  if (entries.length === 1) {
    const onlyPath = path.join(dir, entries[0]);
    return {
      ok: true,
      stitched: false,
      outputPath: onlyPath,
      segmentCount: 1,
      sizeBytes: fs.statSync(onlyPath).size,
    };
  }

  const listPath = path.join(dir, 'concat-list.txt');
  const outPath = path.join(dir, safeOut);
  const tmpOutPath = path.join(dir, `${safeOut}.tmp.mov`);
  const listContent = entries
    .map((f) => `file '${f.replace(/'/g, "'\\''")}'`)
    .join('\n') + '\n';
  fs.writeFileSync(listPath, listContent, 'utf8');

  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-c', 'copy',
      '-movflags', '+faststart',
      tmpOutPath,
    ]);
    if (fs.existsSync(outPath)) {
      try {
        fs.chmodSync(outPath, 0o644);
      } catch {
        // ignore
      }
    }
    fs.renameSync(tmpOutPath, outPath);
    fs.chmodSync(outPath, 0o444);

    let durationSec: number | undefined;
    try {
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        outPath,
      ]);
      const parsed = Number.parseFloat(stdout.trim());
      if (Number.isFinite(parsed)) durationSec = parsed;
    } catch {
      // ffprobe metadata check is best-effort
    }

    const outSize = fs.statSync(outPath).size;
    const removedSegments: string[] = [];
    // Only delete raw segments after confirming full.mov is non-empty and has a valid duration.
    if (cleanupSegments && outSize > 0 && durationSec !== undefined && durationSec > 0) {
      for (const seg of entries) {
        const segPath = path.join(dir, seg);
        try {
          fs.chmodSync(segPath, 0o644);
          fs.unlinkSync(segPath);
          removedSegments.push(seg);
        } catch {
          // leave if unable to remove
        }
      }
      try {
        fs.unlinkSync(listPath);
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      stitched: true,
      outputPath: outPath,
      segmentCount: entries.length,
      sizeBytes: outSize,
      durationSec,
      removedSegments,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpOutPath)) fs.unlinkSync(tmpOutPath);
    } catch {
      // ignore
    }
    return { ok: false, error: `FFmpeg concat failed: ${(err as Error).message}` };
  }
}
