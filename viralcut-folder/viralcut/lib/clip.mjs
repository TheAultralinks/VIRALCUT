import fs from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG, run } from './ffmpeg.mjs';
import { writeCaptionFile, assFilter } from './lyrics.mjs';

export const ASPECTS = {
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
};

/**
 * Vertical / square deliverables cover-crop around the upper third, where
 * faces usually sit in UGC. Widescreen deliverables never punch in: they are
 * letterboxed on a blurred fill so no action is lost.
 */
function filterFor(aspect, { hasAudio }) {
  const { width: W, height: H } = ASPECTS[aspect];
  if (aspect === '16:9') {
    return `[0:v]split=2[bg][fg];` +
      `[bg]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=32:2,eq=brightness=-0.14[bgb];` +
      `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[fgs];` +
      `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[v]`;
  }
  return `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,` +
    `crop=${W}:${H}:(iw-${W})/2:(ih-${H})*0.35,setsar=1,format=yuv420p[v]`;
}

/**
 * Cuts one window at full quality. `options.start` / `options.end` let the
 * editor extend or trim the automated moment, and `options.captions` burns the
 * karaoke lyric track into the pixels.
 */
export async function exportClip(source, moment, aspect, outPath, options = {}) {
  if (!ASPECTS[aspect]) throw new Error(`Unsupported format ${aspect}`);
  const start = Number.isFinite(options.start) ? options.start : moment.start;
  const end = Number.isFinite(options.end) ? options.end : moment.end;
  const duration = Math.max(1, end - start);
  const { width, height } = ASPECTS[aspect];
  let filter = filterFor(aspect, { hasAudio: true });
  let mapLabel = '[v]';

  if (options.captions?.lines?.length) {
    const assFile = outPath.replace(/\.mp4$/i, '') + '.ass';
    await writeCaptionFile({
      file: assFile,
      lines: options.captions.lines,
      aspect,
      width,
      height,
      style: options.captions.style,
      duration,
    });
    filter += `;[v]${assFilter(assFile)}[vc]`;
    mapLabel = '[vc]';
  }

  const args = [
    '-hide_banner', '-nostats', '-y',
    '-ss', start.toFixed(3),
    '-i', source,
    '-t', duration.toFixed(3),
    '-filter_complex', filter,
    '-map', mapLabel,
    '-map', '0:a:0?',
    '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-r', '30',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-movflags', '+faststart',
    outPath,
  ];
  await run(FFMPEG, args, { collectStdout: false });
  const stat = await fs.stat(outPath);
  return { bytes: stat.size };
}

export async function makeThumbnail(source, time, outPath) {
  await run(FFMPEG, [
    '-hide_banner', '-nostats', '-y',
    '-ss', time.toFixed(3),
    '-i', source,
    '-frames:v', '1',
    '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280',
    '-q:v', '3',
    outPath,
  ], { collectStdout: false });
}

/** Builds a synthetic 72 second UGC-style clip so the app is testable out of the box. */
export async function makeSample(outPath) {
  const font = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
  let hasFont = true;
  try {
    await fs.access(font);
  } catch {
    hasFont = false;
  }

  const label = hasFont
    ? `,drawbox=x=0:y=0:w=iw:h=ih:color=black@0.25:t=fill,` +
      `drawtext=fontfile=${font}:text='SAMPLE FOOTAGE':fontcolor=white:fontsize=64:x=(w-text_w)/2:y=h-180,` +
      `drawtext=fontfile=${font}:text='drop your own clip to start':fontcolor=0xd4ff3f:fontsize=34:x=(w-text_w)/2:y=h-100`
    : '';

  const audio =
    `aevalsrc=` +
    // slow excitement swells + fast "speech" pulse, silence between takes
    `'0.34*sin(2*PI*190*t)*(0.25+0.75*pow(max(0,sin(2*PI*0.09*t)),2))*(0.30+0.70*pow(max(0,sin(2*PI*2.4*t)),3))*if(lt(mod(t,13),9),1,0.04)` +
    `|0.30*sin(2*PI*193*t)*(0.25+0.75*pow(max(0,sin(2*PI*0.09*t)),2))*(0.30+0.70*pow(max(0,sin(2*PI*2.4*t)),3))*if(lt(mod(t,13),9),1,0.04)'` +
    `:d=72:s=48000`;

  await run(FFMPEG, [
    '-hide_banner', '-nostats', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=30',
    '-f', 'lavfi', '-i', audio,
    '-t', '48',
    '-vf', `hue=s=0.45${label}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    outPath,
  ], { collectStdout: false });

  return path.resolve(outPath);
}
