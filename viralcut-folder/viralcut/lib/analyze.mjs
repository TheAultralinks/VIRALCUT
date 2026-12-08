import fs from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG, run, probe, decodePcm, detectScenes } from './ffmpeg.mjs';
import { makeThumbnail } from './clip.mjs';

const FRAME_SECONDS = 0.1;
const SAMPLE_RATE = 16000;
const SILENCE_DB = -46;
const MAX_ANALYSIS_SECONDS = 30 * 60;

const LABELS = {
  loud: 'Big reaction',
  peaks: 'Payoff moment',
  dynamics: 'Rollercoaster take',
  scenes: 'Visual switch-up',
  activity: 'Talking-head winner',
  start: 'Instant hook',
};

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function mean(values) {
  if (!values.length) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}


function buildSeries(pcm) {
  const samplesPerFrame = SAMPLE_RATE * FRAME_SECONDS;
  const frames = Math.floor(pcm.length / 2 / samplesPerFrame);
  const db = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    const base = i * samplesPerFrame * 2;
    for (let s = 0; s < samplesPerFrame; s += 1) {
      const value = pcm.readInt16LE(base + s * 2) / 32768;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / samplesPerFrame);
    db[i] = rms > 0 ? Math.max(-70, 20 * Math.log10(rms)) : -70;
  }
  return db;
}

function prefixSums(values) {
  const sums = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i += 1) sums[i + 1] = sums[i] + values[i];
  return sums;
}

function windowStats(sums, count, from, to) {
  if (to <= from) return { total: 0, avg: 0 };
  const total = sums[to] - sums[from];
  return { total, avg: total / (to - from) };
}

/** Score every plausible clip window and keep the best, non-overlapping ones. */
function scoreMoments(db, duration, scenes, limit) {
  const step = FRAME_SECONDS;
  const sums = prefixSums(db);
  const sumsSquared = prefixSums(Array.from(db, (v) => v * v));
  const sortedDb = Array.from(db).sort((a, b) => a - b);
  const loudThreshold = sortedDb[Math.floor(sortedDb.length * 0.95)] ?? 0;

  // Shorter sources can only hold so many long clips: cap the window length
  // so a single take still splits into several distinct moments.
  const maxLength = Math.max(8, Math.min(44, duration / 2.4));
  const lengths = [10, 13, 16, 20, 24, 28, 33, 38, 44].filter((l) => l <= maxLength);
  if (!lengths.length) lengths.push(Math.max(6, Math.min(duration, 10)));

  const candidates = [];
  for (const length of lengths) {
    const stride = 1.5;
    for (const start of range(0, Math.max(0, duration - length), stride)) {
      const end = Math.min(duration, start + length);
      if (end - start < 6) continue;
      const from = Math.floor(start / step);
      const to = Math.min(db.length, Math.floor(end / step));
      const stats = windowStats(sums, db.length, from, to);
      if (stats.total === 0) continue;

      const meanSquared = windowStats(sumsSquared, db.length, from, to).avg;
      const dynamics = Math.sqrt(Math.max(0, meanSquared - stats.avg * stats.avg));

      let active = 0;
      let peaks = 0;
      let loudest = -70;
      const hookSpan = Math.max(1, Math.floor((to - from) * 0.2));
      const hookEnd = Math.min(to, from + hookSpan);
      for (let i = from; i < to; i += 1) {
        if (db[i] > SILENCE_DB) active += 1;
        if (db[i] > loudThreshold) peaks += 1;
        if (db[i] > loudest) loudest = db[i];
      }
      let hookLoudest = -70;
      for (let i = from; i < hookEnd; i += 1) {
        if (db[i] > hookLoudest) hookLoudest = db[i];
      }

      const tailFrom = Math.max(from, to - Math.floor((to - from) * 0.15));
      const tail = windowStats(sums, db.length, tailFrom, to).avg;
      const scenesInWindow = scenes.filter((t) => t >= start && t < end).length;

      candidates.push({
        start,
        end,
        length: end - start,
        loud: stats.avg,
        dynamics,
        activity: active / Math.max(1, to - from),
        peaks: peaks / Math.max(1, to - from),
        scenes: scenesInWindow,
        hook: hookLoudest / 70,
        payoff: clamp((tail - stats.avg) / 12, -1, 1),
      });
    }
  }
  if (!candidates.length) return [];

  const rankKeys = ['loud', 'dynamics', 'activity', 'peaks', 'scenes', 'hook', 'payoff'];
  for (const candidate of candidates) candidate.ranks = {};
  for (const key of rankKeys) {
    const order = candidates
      .map((_, index) => index)
      .sort((a, b) => candidates[a][key] - candidates[b][key] || a - b);
    order.forEach((index, position) => {
      candidates[index].ranks[key] = candidates.length > 1 ? position / (candidates.length - 1) : 0.5;
    });
  }
  for (const candidate of candidates) {
    const { ranks } = candidate;
    const sweetSpot = Math.exp(-((candidate.length - 25) ** 2) / (2 * 11 ** 2));
    candidate.score =
      (0.26 * ranks.loud +
        0.18 * ranks.dynamics +
        0.16 * ranks.peaks +
        0.10 * ranks.activity +
        0.12 * ranks.scenes +
        0.10 * ranks.hook +
        0.08 * ranks.payoff) *
      (0.78 + 0.22 * sweetSpot);
  }

  candidates.sort((a, b) => b.score - a.score);

  const picked = [];
  for (const candidate of candidates) {
    if (picked.length >= limit) break;
    const clashes = picked.some((other) => {
      const overlap = Math.min(candidate.end, other.end) - Math.max(candidate.start, other.start);
      return overlap > 0.5;
    });
    if (!clashes) picked.push(candidate);
  }
  picked.sort((a, b) => a.start - b.start);

  return picked.map((candidate, index) => {
    const { ranks } = candidate;
    const dominant = ['loud', 'payoff', 'dynamics', 'scenes', 'activity', 'hook'].reduce(
      (best, key) => (ranks[key] > ranks[best] ? key : best),
      'loud',
    );
    const cuts = Math.round(candidate.scenes);
    const loudnessGain = candidate.loud - mean(Array.from(db));
    return {
      id: `m${index + 1}`,
      start: Math.round(candidate.start * 10) / 10,
      end: Math.round(candidate.end * 10) / 10,
      duration: Math.round((candidate.end - candidate.start) * 10) / 10,
      score: Math.round(clamp(58 + candidate.score * 40, 58, 98)),
      label: LABELS[dominant] || LABELS.loud,
      reason:
        `${loudnessGain >= 0 ? '+' : ''}${loudnessGain.toFixed(1)} dB vs. average · ` +
        `${Math.round(candidate.activity * 100)}% audio activity · ` +
        `${cuts} cut${cuts === 1 ? '' : 's'}`,
      features: {
        loudness: Math.round(candidate.loud * 10) / 10,
        dynamics: Math.round(candidate.dynamics * 10) / 10,
        activity: Math.round(candidate.activity * 100) / 100,
        peaks: Math.round(candidate.peaks * 100) / 100,
        cuts,
      },
    };
  });
}

function range(from, to, step) {
  const out = [];
  for (let value = from; value <= to; value += step) out.push(value);
  return out;
}

/** Silent footage still gets cut: windows are ranked by how much changes on screen. */
function scoreSilent(duration, scenes) {
  const count = clamp(Math.round(duration / 22), 1, 6);
  const span = duration / count;
  const moments = [];
  for (let index = 0; index < count; index += 1) {
    const start = index * span;
    const end = Math.min(duration, start + span);
    const cuts = scenes.filter((t) => t >= start && t < end).length;
    moments.push({
      id: `m${index + 1}`,
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      duration: Math.round((end - start) * 10) / 10,
      score: Math.round(clamp(62 + cuts * 4, 62, 92)),
      label: 'Visual switch-up',
      reason: `${cuts} cut${cuts === 1 ? '' : 's'} · no audio track to score`,
      features: { loudness: null, dynamics: null, activity: 0, peaks: 0, cuts },
    });
  }
  return moments;
}

function buildWaveform(db, buckets = 900) {
  const out = [];
  if (!db.length) return out;
  const size = Math.max(1, Math.floor(db.length / buckets));
  for (let i = 0; i < db.length; i += size) {
    let peak = -70;
    const end = Math.min(db.length, i + size);
    for (let j = i; j < end; j += 1) if (db[j] > peak) peak = db[j];
    out.push(Math.round(clamp((peak + 55) / 55, 0, 1) ** 0.85 * 100) / 100);
  }
  return out;
}

const AI_BASE = (process.env.OPENAI_BASE_URL || 'https://freebuff.com/api/v1/paid').replace(/\/+$/, '');

/**
 * Optional pass: transcribe the audio with Whisper and ask a model for the
 * hook lines that go on each clip. Timing always stays driven by the audio
 * analysis, so a slow or failed AI pass never breaks the clipper.
 */
async function enrichWithAI(jobDir, moments, meta) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { used: false, reason: 'no-key' };
  if (!meta.hasAudio || !moments.length) return { used: false, reason: 'no-audio' };

  try {
    const audioPath = path.join(jobDir, 'audio.mp3');
    await run(FFMPEG, [
      '-hide_banner', '-nostats', '-y',
      '-i', path.join(jobDir, 'source' + meta.ext),
      '-map', '0:a:0',
      '-ac', '1', '-ar', '16000', '-b:a', '32k',
      audioPath,
    ], { collectStdout: false });

    const bytes = await fs.readFile(audioPath);
    if (bytes.length > 24 * 1024 * 1024) throw new Error('audio too large for transcription');

    const form = new FormData();
    form.set('file', new Blob([bytes], { type: 'audio/mpeg' }), 'audio.mp3');
    form.set('model', 'whisper-1');
    form.set('response_format', 'verbose_json');

    const transcription = await fetch(`${AI_BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    if (!transcription.ok) throw new Error(`transcription HTTP ${transcription.status}`);
    const transcript = await transcription.json();
    const segments = Array.isArray(transcript.segments)
      ? transcript.segments.map((s) => `[${Number(s.start).toFixed(1)}s] ${String(s.text).trim()}`)
      : [];
    if (!segments.length) throw new Error('empty transcript');

    const prompt = {
      moments: moments.map((m) => ({
        id: m.id,
        start: m.start,
        end: m.end,
        label: m.label,
        score: m.score,
      })),
    };
    const completion = await fetch(`${AI_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        temperature: 0.6,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You edit UGC into short-form clips for TikTok, Reels and Shorts. ' +
              'You get a timestamped transcript and a list of candidate clips. ' +
              'Reply as JSON: {"clips":[{"id":"m1","title":"<=6 word hook","hook":"one punchy caption line, max 90 chars"}]}. ' +
              'Keep the given ids. Titles must be specific to what is said, never generic. No hashtags, no emoji.',
          },
          {
            role: 'user',
            content: `Transcript:\n${segments.join('\n')}\n\nCandidate clips:\n${JSON.stringify(prompt, null, 2)}`,
          },
        ],
        signal: AbortSignal.timeout(45000),
      }),
      signal: AbortSignal.timeout(50000),
    });
    if (!completion.ok) throw new Error(`chat HTTP ${completion.status}`);
    const payload = await completion.json();
    const content = payload?.choices?.[0]?.message?.content;
    const parsed = JSON.parse(content ?? '{}');
    const clips = Array.isArray(parsed.clips) ? parsed.clips : [];

    let applied = 0;
    for (const clip of clips) {
      const target = moments.find((m) => m.id === clip.id);
      if (!target) continue;
      if (typeof clip.title === 'string' && clip.title.trim()) {
        target.title = clip.title.trim().slice(0, 60);
        applied += 1;
      }
      if (typeof clip.hook === 'string' && clip.hook.trim()) {
        target.hook = clip.hook.trim().slice(0, 140);
      }
    }
    return { used: applied > 0, reason: applied > 0 ? 'ok' : 'empty', transcript: segments.length };
  } catch (error) {
    return { used: false, reason: 'failed', detail: String(error.message || error).slice(0, 200) };
  }
}

export async function analyzeVideo(jobId, sourcePath, ext, update) {
  const meta = await probe(sourcePath);
  update('probe', 8, 'Reading the video');
  if (meta.duration < 8) throw new Error('That video is too short to clip — 8 seconds minimum.');
  if (meta.duration > MAX_ANALYSIS_SECONDS) {
    throw new Error(`Clips are limited to ${MAX_ANALYSIS_SECONDS / 60} minutes per video.`);
  }

  let db = new Float32Array(0);
  if (meta.hasAudio) {
    update('audio', 18, 'Decoding the audio track');
    const pcm = await decodePcm(sourcePath, meta.duration);
    db = buildSeries(pcm);
    update('audio', 44, 'Measuring energy in 0.1s frames');
  }

  update('scenes', 55, 'Scanning for cuts and scene changes');
  const scenes = await detectScenes(sourcePath, meta.duration);
  update('scenes', 64, 'Ranking every possible clip window');

  const averageDb = mean(Array.from(db));
  const moments = db.length
    ? scoreMoments(db, meta.duration, scenes, 6)
    : scoreSilent(meta.duration, scenes);

  update('thumbs', 76, 'Cutting posters for the top moments');
  const jobDir = path.dirname(sourcePath);
  const thumbsDir = path.join(jobDir, 'thumbs');
  await fs.mkdir(thumbsDir, { recursive: true });
  for (const moment of moments) {
    const midpoint = (moment.start + moment.end) / 2;
    const file = `${moment.id}.jpg`;
    try {
      await makeThumbnail(sourcePath, midpoint, path.join(thumbsDir, file));
      moment.thumb = `thumbs/${file}`;
    } catch {
      moment.thumb = null;
    }
  }

  update('ai', 88, 'Ranking the moments');
  const ai = await enrichWithAI(jobDir, moments, { ...meta, ext });

  const analysis = {
    meta: {
      ...meta,
      ext,
      averageDb: Math.round(averageDb * 10) / 10,
      scannedCuts: scenes.length,
      analyzedSeconds: meta.duration,
    },
    waveform: buildWaveform(db),
    moments,
    ai,
  };

  await fs.writeFile(path.join(jobDir, 'analysis.json'), JSON.stringify(analysis, null, 2));
  update('done', 100, 'Ready');
  return analysis;
}
