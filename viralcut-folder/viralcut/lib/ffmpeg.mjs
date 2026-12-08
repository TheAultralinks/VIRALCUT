import { spawn } from 'node:child_process';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

export const FFMPEG = ffmpegPath || 'ffmpeg';
export const FFPROBE = ffprobeStatic?.path || 'ffprobe';

/**
 * Run an ffmpeg/ffprobe process and collect its output.
 * Rejects with the tail of stderr so failures are diagnosable.
 */
export function run(bin, args, { collectStdout = true, maxStdout = 512 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stdoutBytes = 0;
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      if (!collectStdout) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxStdout) chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 24000) stderr = stderr.slice(-24000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout: Buffer.concat(chunks), stderr });
      } else {
        const tail = stderr.split('\n').filter(Boolean).slice(-6).join('\n');
        reject(new Error(`${path.basename(bin)} exited with ${code}\n${tail}`));
      }
    });
  });
}

export async function probe(file) {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    file,
  ]);
  const info = JSON.parse(stdout.toString('utf8'));
  const video = info.streams.find((s) => s.codec_type === 'video');
  const audio = info.streams.find((s) => s.codec_type === 'audio');
  if (!video) throw new Error('That file has no video stream.');

  const duration = Number(info.format?.duration || video.duration || 0);
  const [num, den] = String(video.avg_frame_rate || video.r_frame_rate || '30/1')
    .split('/')
    .map(Number);
  const fps = den ? Math.round((num / den) * 100) / 100 : 30;

  return {
    duration,
    width: video.width,
    height: video.height,
    fps,
    videoCodec: video.codec_name || 'unknown',
    audioCodec: audio?.codec_name || null,
    hasAudio: Boolean(audio),
    sizeBytes: Number(info.format?.size || 0),
    container: info.format?.format_name || 'unknown',
  };
}

/** Decode mono 16 kHz PCM so we can score loudness without a second pass. */
export async function decodePcm(file, maxSeconds) {
  const { stdout } = await run(FFMPEG, [
    '-hide_banner', '-nostats',
    '-i', file,
    '-map', '0:a:0',
    '-ac', '1',
    '-ar', '16000',
    '-t', String(Math.max(1, Math.ceil(maxSeconds))),
    '-f', 's16le',
    '-',
  ]);
  return stdout;
}

/** Timestamps (seconds) of visual scene changes, detected on a tiny proxy for speed. */
export async function detectScenes(file, maxSeconds) {
  const { stderr } = await run(FFMPEG, [
    '-hide_banner', '-nostats',
    '-i', file,
    '-an',
    '-t', String(Math.max(1, Math.ceil(maxSeconds))),
    '-vf', "fps=5,scale=256:-2,select='gt(scene,0.30)',showinfo",
    '-f', 'null',
    '-',
  ], { collectStdout: false });

  const times = [];
  const re = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = re.exec(stderr))) {
    const t = Number(match[1]);
    if (Number.isFinite(t)) times.push(Math.round(t * 100) / 100);
  }
  return times;
}
