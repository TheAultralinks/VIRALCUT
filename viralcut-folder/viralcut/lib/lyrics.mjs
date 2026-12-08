import fs from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG, run } from './ffmpeg.mjs';

/**
 * Caption engine.
 *
 * Two ways to get lines:
 *   1. A model key is configured: Whisper transcribes with word timestamps.
 *   2. No key: the words the user typed are timed to the actual speech regions
 *      of the clip (silencedetect + per-word weighting), which is what makes
 *      pasted lyrics land on beat without a timeline.
 *
 * Both paths end in the same shape and burn into the export as ASS so the
 * captions sweep word by word like the clip-editor presets.
 */

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
export const FONT_DIR = path.join(ROOT, 'assets', 'fonts');
const FONT_NAME = 'Anton';
const AI_BASE = (process.env.OPENAI_BASE_URL || 'https://freebuff.com/api/v1/paid').replace(/\/+$/, '');

export const CAPTION_STYLES = {
  pop: {
    label: 'Lime sweep',
    primary: '&H00FFFFFF',
    secondary: '&H003FFFD4',
    outline: '&H00101014',
    back: '&H00000000',
    border: 1,
    outlineScale: 0.0036,
    shadowScale: 0.0018,
    sizeScale: 0.052,
    marginScale: 0.21,
    spacing: 0.6,
  },
  pink: {
    label: 'Hot pink sweep',
    primary: '&H00FFFFFF',
    secondary: '&H00813DFF',
    outline: '&H00101014',
    back: '&H00000000',
    border: 1,
    outlineScale: 0.0036,
    shadowScale: 0.0018,
    sizeScale: 0.052,
    marginScale: 0.21,
    spacing: 0.6,
  },
  box: {
    label: 'Highlight box',
    primary: '&H00000000',
    secondary: '&H00000000',
    outline: '&H003FFFD4',
    back: '&H003FFFD4',
    border: 3,
    outlineScale: 0.006,
    shadowScale: 0,
    sizeScale: 0.046,
    marginScale: 0.21,
    spacing: 0.4,
  },
};

export function isCaptionStyle(value) {
  return typeof value === 'string' && Object.hasOwn(CAPTION_STYLES, value);
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round2 = (value) => Math.round(value * 100) / 100;

/* ------------------------------------------------------------------ */
/* speech regions                                                      */
/* ------------------------------------------------------------------ */

/** Gaps of silence are where a karaoke line must not advance. */
export async function speechRegions(source, start, end) {
  const span = Math.max(0.5, end - start);
  let stderr = '';
  try {
    ({ stderr } = await run(
      FFMPEG,
      [
        '-hide_banner', '-nostats',
        '-ss', start.toFixed(3),
        '-t', span.toFixed(3),
        '-i', source,
        '-map', '0:a:0',
        '-af', 'silencedetect=noise=-33dB:d=0.30',
        '-f', 'null',
        '-',
      ],
      { collectStdout: false },
    ));
  } catch {
    return [{ start: 0, end: span }];
  }

  const silences = [];
  let open = null;
  const lineRe = /silence_(start|end):\s*(-?[0-9.]+)/g;
  let match;
  while ((match = lineRe.exec(stderr))) {
    const time = Number(match[2]);
    if (!Number.isFinite(time)) continue;
    if (match[1] === 'start') open = clamp(time, 0, span);
    else if (open !== null) {
      silences.push([open, clamp(time, 0, span)]);
      open = null;
    }
  }
  if (open !== null) silences.push([open, span]);

  const regions = [];
  let cursor = 0;
  for (const [from, to] of silences) {
    if (from - cursor > 0.12) regions.push({ start: cursor, end: from });
    cursor = Math.max(cursor, to);
  }
  if (span - cursor > 0.12) regions.push({ start: cursor, end: span });
  const voiced = regions.reduce((sum, r) => sum + (r.end - r.start), 0);
  if (voiced < span * 0.15) return [{ start: 0, end: span }];
  return regions;
}

/* ------------------------------------------------------------------ */
/* word timing                                                         */
/* ------------------------------------------------------------------ */

function tokenize(text) {
  return String(text || '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/** Weight by characters so longer words hold the screen a little longer. */
function weightsFor(words) {
  return words.map((word) => Math.max(1.4, word.replace(/[^\p{L}\p{N}]/gu, '').length + 0.9));
}

/**
 * Maps a word sequence onto voiced time so silence is skipped. Each word gets
 * a slot in the *voiced* timeline, then that slot is projected back to wall
 * clock, which is why the captions pause when nobody is talking.
 */
function alignToRegions(words, regions, duration) {
  const weights = weightsFor(words);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  const voicedTotal = regions.reduce((sum, r) => sum + (r.end - r.start), 0) || duration;

  const toWall = (voicedTime) => {
    let remaining = voicedTime;
    for (const region of regions) {
      const length = region.end - region.start;
      if (remaining <= length) return region.start + remaining;
      remaining -= length;
    }
    return regions.length ? regions[regions.length - 1].end : duration;
  };

  let cursor = 0;
  return words.map((text, index) => {
    const span = (weights[index] / totalWeight) * voicedTotal;
    const start = toWall(cursor);
    const end = toWall(cursor + span);
    cursor += span;
    return {
      text,
      start: round2(start),
      end: round2(Math.max(start + 0.08, end)),
    };
  });
}

/** Groups words into short caption lines, the way short-form editors chunk them. */
function groupLines(words, duration, { maxWords = 3, maxChars = 18 } = {}) {
  const lines = [];
  let current = null;

  const flush = () => {
    if (!current || !current.words.length) {
      current = null;
      return;
    }
    const first = current.words[0];
    const last = current.words[current.words.length - 1];
    lines.push({
      text: current.words.map((w) => w.text).join(' '),
      start: first.start,
      end: round2(Math.min(duration, Math.max(last.end + 0.18, first.start + 0.35))),
      words: current.words,
    });
    current = null;
  };

  for (const word of words) {
    if (current) {
      const chars = current.chars + 1 + word.text.length;
      const gap = word.start - current.words[current.words.length - 1].end;
      if (current.words.length >= maxWords || chars > maxChars || gap > 0.9) flush();
    }
    if (!current) current = { chars: 0, words: [] };
    current.chars += (current.words.length ? 1 : 0) + word.text.length;
    current.words.push(word);
    if (/[.!?]$/.test(word.text)) flush();
  }
  flush();

  // Never let two lines sit on screen at once: trim overlaps.
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (lines[i].end > lines[i + 1].start) lines[i].end = Math.max(lines[i].start + 0.2, lines[i + 1].start - 0.04);
  }
  return lines;
}

/** Builds caption lines from raw text, timed to the clip's speech. */
export async function timeText(source, start, end, text, aspect, duration) {
  const words = tokenize(text);
  if (!words.length) return [];
  const regions = await speechRegions(source, start, end);
  const timed = alignToRegions(words, regions, duration);
  return groupLines(timed, duration, limitsFor(aspect));
}

/* ------------------------------------------------------------------ */
/* transcription                                                       */
/* ------------------------------------------------------------------ */

async function audioFor(jobDir, source) {
  const target = path.join(jobDir, 'lyrics.mp3');
  const stat = await fs.stat(target).catch(() => null);
  if (stat && stat.size > 1000) return target;
  await run(
    FFMPEG,
    [
      '-hide_banner', '-nostats', '-y',
      '-i', source,
      '-map', '0:a:0',
      '-ac', '1', '-ar', '16000', '-b:a', '32k',
      target,
    ],
    { collectStdout: false },
  );
  return target;
}

/**
 * Whisper word timestamps for the whole source. Cached on the job because a
 * user usually tweaks the window a few times before exporting.
 */
export async function transcribeWords(jobDir, source) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { ok: false, reason: 'no-key', words: [] };

  const cached = path.join(jobDir, 'lyrics-words.json');
  const existing = await fs.stat(cached).catch(() => null);
  if (existing) {
    try {
      const parsed = JSON.parse(await fs.readFile(cached, 'utf8'));
      if (Array.isArray(parsed.words) && parsed.words.length) return { ok: true, words: parsed.words };
    } catch {
      /* re-transcribe below */
    }
  }

  const audioPath = await audioFor(jobDir, source);
  const bytes = await fs.readFile(audioPath);
  if (bytes.length > 24 * 1024 * 1024) return { ok: false, reason: 'too-large', words: [] };

  const form = new FormData();
  form.set('file', new Blob([bytes], { type: 'audio/mpeg' }), 'audio.mp3');
  form.set('model', 'whisper-1');
  form.set('response_format', 'verbose_json');
  form.set('timestamp_granularities[]', 'word');

  const response = await fetch(`${AI_BASE}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(90000),
  });
  if (!response.ok) throw new Error(`Could not transcribe this clip (HTTP ${response.status}).`);
  const payload = await response.json();

  const words = [];
  if (Array.isArray(payload.words)) {
    for (const item of payload.words) {
      const text = String(item.word || '').trim();
      const start = Number(item.start);
      const end = Number(item.end);
      if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
      words.push({ text, start: round2(start), end: round2(Math.max(start + 0.06, end)) });
    }
  } else if (Array.isArray(payload.segments)) {
    for (const segment of payload.segments) {
      const text = String(segment.text || '').trim();
      const parts = tokenize(text);
      if (!parts.length) continue;
      const from = Number(segment.start) || 0;
      const to = Number(segment.end) || from + 1;
      const per = (to - from) / parts.length;
      parts.forEach((text, index) => {
        words.push({
          text,
          start: round2(from + per * index),
          end: round2(from + per * (index + 1)),
        });
      });
    }
  }

  if (!words.length) return { ok: false, reason: 'empty', words: [] };
  await fs.writeFile(cached, JSON.stringify({ words })).catch(() => {});
  return { ok: true, words };
}

/** Transcript words restricted to the clip window and rebased to 0. */
export function wordsInWindow(words, start, end, duration) {
  return words
    .filter((word) => word.end > start + 0.05 && word.start < end - 0.05)
    .map((word) => ({
      text: word.text,
      start: round2(clamp(word.start - start, 0, duration)),
      end: round2(clamp(word.end - start, 0, duration)),
    }))
    .filter((word) => word.end - word.start > 0.05);
}

export function linesFromWords(words, aspect, duration) {
  return groupLines(words, duration, limitsFor(aspect));
}

function limitsFor(aspect) {
  if (aspect === '9:16') return { maxWords: 3, maxChars: 17 };
  if (aspect === '1:1') return { maxWords: 4, maxChars: 22 };
  return { maxWords: 5, maxChars: 30 };
}

/* ------------------------------------------------------------------ */
/* ASS rendering                                                       */
/* ------------------------------------------------------------------ */

function assTime(seconds) {
  const total = Math.max(0, seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const cs = Math.round((total - Math.floor(total)) * 100);
  const pad = (n, size = 2) => String(n).padStart(size, '0');
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs)}`;
}

function escapeAss(text) {
  return String(text).replace(/[\\{}]/g, '').replace(/\r?\n/g, ' ');
}

function karaokeLine(line, style, duration) {
  const source = line.words?.length
    ? line.words
    : tokenize(line.text).map((text, index, all) => ({
        text,
        start: line.start + ((line.end - line.start) / all.length) * index,
        end: line.start + ((line.end - line.start) / all.length) * (index + 1),
      }));

  const parts = [];
  let cursor = line.start;
  for (const word of source) {
    const start = clamp(word.start, line.start, line.end);
    const end = clamp(word.end, start + 0.02, line.end);
    if (start - cursor > 0.03) parts.push(`{\\k${Math.round((start - cursor) * 100)}}`);
    const cs = Math.max(2, Math.round((end - start) * 100));
    parts.push(`{\\kf${cs}}${escapeAss(word.text).toUpperCase()}`);
    cursor = end;
    // A space keeps the sweep from ending flush against the next word.
    if (source.indexOf(word) < source.length - 1) parts.push(' ');
  }
  if (cursor < line.end - 0.02) parts.push(`{\\k${Math.round((line.end - cursor) * 100)}}`);
  return `{\\fad(60,80)}${parts.join('')}`;
}

/**
 * Writes the .ass file that ffmpeg burns in. PlayRes matches the output frame
 * so the same numbers work at 1080-wide vertical, square and widescreen.
 */
export async function writeCaptionFile({ file, lines, aspect, width, height, style = 'pop', duration }) {
  const preset = CAPTION_STYLES[style] || CAPTION_STYLES.pop;
  const fontSize = Math.round(height * preset.sizeScale);
  const outline = Math.max(2, Math.round(Math.min(width, height) * preset.outlineScale));
  const shadow = Math.max(0, Math.round(Math.min(width, height) * preset.shadowScale));
  const marginV = Math.round(height * preset.marginScale);
  const marginH = Math.round(width * 0.05);

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Cap,${FONT_NAME},${fontSize},${preset.primary},${preset.secondary},${preset.outline},${preset.back},-1,0,0,0,100,100,${preset.spacing},0,${preset.border},${outline},${shadow},2,${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const events = lines.map(
    (line) =>
      `Dialogue: 0,${assTime(line.start)},${assTime(Math.min(duration, line.end))},Cap,,0,0,0,,${karaokeLine(line, preset, duration)}`,
  );

  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, [...header, ...events, ''].join('\n'));
  return file;
}

/** ffmpeg filter argument. Paths here are generated, but escape the separators. */
export function assFilter(file) {
  const escaped = file.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  return `ass='${escaped}':fontsdir='${FONT_DIR.replace(/'/g, "\\'")}'`;
}
