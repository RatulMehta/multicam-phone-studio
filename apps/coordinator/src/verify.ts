import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';

const execFileAsync = promisify(execFile);

export interface VerificationResult {
  ok: boolean;
  checks: {
    hasVideoStream: boolean;
    hasAudioStream: boolean;
    durationOk: boolean;
    frameCountOk: boolean;
    fullDecodeOk: boolean;
  };
  details: {
    durationSec: number | null;
    videoFrames: number | null;
    decodeError: string;
  };
  errors: string[];
}

export async function verifyMediaFile(
  filePath: string,
  expected?: { durationSec?: number; videoFrames?: number },
): Promise<VerificationResult> {
  const errors: string[] = [];
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      checks: { hasVideoStream: false, hasAudioStream: false, durationOk: false, frameCountOk: false, fullDecodeOk: false },
      details: { durationSec: null, videoFrames: null, decodeError: 'File missing' },
      errors: ['File missing'],
    };
  }

  let hasVideoStream = false;
  let hasAudioStream = false;
  let durationSec: number | null = null;
  let videoFrames: number | null = null;

  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_format',
      '-show_streams',
      '-count_frames',
      '-of', 'json',
      filePath,
    ]);
    const info = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; nb_read_frames?: string }>;
    };
    durationSec = info.format?.duration ? Number.parseFloat(info.format.duration) : null;
    for (const s of info.streams ?? []) {
      if (s.codec_type === 'video') {
        hasVideoStream = true;
        if (s.nb_read_frames) videoFrames = Number.parseInt(s.nb_read_frames, 10);
      } else if (s.codec_type === 'audio') {
        hasAudioStream = true;
      }
    }
  } catch (err) {
    errors.push(`ffprobe failed: ${(err as Error).message}`);
  }

  if (!hasVideoStream) errors.push('Missing video stream');
  if (!hasAudioStream) errors.push('Missing audio stream');

  let durationOk = true;
  if (expected?.durationSec !== undefined && durationSec !== null) {
    durationOk = Math.abs(durationSec - expected.durationSec) <= 1.0;
    if (!durationOk) errors.push(`Duration drift > 1s: got ${durationSec}s vs expected ${expected.durationSec}s`);
  }

  let frameCountOk = true;
  if (expected?.videoFrames !== undefined && expected.videoFrames > 0 && videoFrames !== null) {
    const ratio = Math.abs(videoFrames - expected.videoFrames) / expected.videoFrames;
    frameCountOk = ratio <= 0.001;
    if (!frameCountOk) errors.push(`Frame count mismatch > 0.1%: got ${videoFrames} vs expected ${expected.videoFrames}`);
  }

  let fullDecodeOk = false;
  let decodeError = '';
  try {
    const { stderr } = await execFileAsync('ffmpeg', ['-v', 'error', '-i', filePath, '-f', 'null', '-']);
    fullDecodeOk = stderr.trim() === '';
    decodeError = stderr.trim();
    if (!fullDecodeOk) errors.push(`Decode errors: ${decodeError}`);
  } catch (err) {
    decodeError = (err as Error).message;
    errors.push(`Full decode failed: ${decodeError}`);
  }

  return {
    ok: hasVideoStream && hasAudioStream && durationOk && frameCountOk && fullDecodeOk && errors.length === 0,
    checks: { hasVideoStream, hasAudioStream, durationOk, frameCountOk, fullDecodeOk },
    details: { durationSec, videoFrames, decodeError },
    errors,
  };
}
