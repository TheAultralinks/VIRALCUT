import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { analyzeVideo } from './lib/analyze.mjs';
import { exportClip, makeSample, ASPECTS } from './lib/clip.mjs';
import {
  isCaptionStyle,
  timeText,
  transcribeWords,
  wordsInWindow,
  linesFromWords,
} from './lib/lyrics.mjs';

const PORT = Number(process.env.PORT || 3001);
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(ROOT, 'data');
const JOBS = path.join(DATA, 'jobs');
const MAX_UPLOAD = 500 * 1024 * 1024;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;

const jobs = new Map();
const renders = new Map();

await fs.mkdir(JOBS, { recursive: true });

async function sweep() {
  const entries = await fs.readdir(JOBS, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(JOBS, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (stat && now - stat.mtimeMs > JOB_TTL_MS) {
      jobs.delete(entry.name);
      await fs.rm(full, { recursive: true, force: true });
    }
  }
}
await sweep();
setInterval(sweep, 60 * 60 * 1000).unref();

const upload = multer({
  storage: multer.diskStorage({
    destination: async (req, file, cb) => {
      const job = jobs.get(req.jobId);
      fs.mkdir(job.dir, { recursive: true }).then(() => cb(null, job.dir)).catch(cb);
    },
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || '.mp4').toLowerCase().slice(0, 6);
      cb(null, `source${ext}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD },
  fileFilter: (req, file, cb) => {
    if (!/^(video|application\/octet-stream)/.test(file.mimetype)) {
      cb(new Error('Upload a video file (mp4, mov, webm or mkv).'));
      return;
    }
    cb(null, true);
  },
});

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public'), { etag: true }));
app.use('/media', express.static(DATA, { maxAge: '1h', fallthrough: false }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, ai: Boolean(process.env.OPENAI_API_KEY) });
});

function runAnalysis(job) {
  job.status = 'analyzing';
  job.stage = 'probe';
  job.progress = 4;
  job.stageLabel = 'Uploading';

  analyzeVideo(job.id, job.source, job.ext, (stage, progress, label) => {
    job.stage = stage;
    job.progress = progress;
    job.stageLabel = label;
  })
    .then((analysis) => {
      job.analysis = analysis;
      job.status = 'done';
      job.progress = 100;
      job.stage = 'done';
      job.stageLabel = 'Ready';
    })
    .catch((error) => {
      job.status = 'error';
      job.error = String(error?.message || error);
    });
}

app.post('/api/analyze', (req, res, next) => {
  const id = randomUUID().slice(0, 12);
  jobs.set(id, {
    id,
    dir: path.join(JOBS, id),
    status: 'uploading',
    progress: 2,
    stage: 'upload',
    stageLabel: 'Receiving the file',
    createdAt: Date.now(),
  });
  req.jobId = id;

  upload.single('video')(req, res, async (error) => {
    const job = jobs.get(id);
    if (error) {
      jobs.delete(id);
      await fs.rm(job.dir, { recursive: true, force: true }).catch(() => {});
      res.status(400).json({ error: error.message || 'Upload failed' });
      return;
    }
    if (!req.file) {
      jobs.delete(id);
      res.status(400).json({ error: 'No video was uploaded.' });
      return;
    }
    const ext = path.extname(req.file.filename) || '.mp4';
    job.source = req.file.path;
    job.ext = ext;
    job.sizeBytes = req.file.size;
    runAnalysis(job);
    res.json({ jobId: id });
  });
});

app.get('/api/sample', async (req, res) => {
  try {
    const id = randomUUID().slice(0, 12);
    const dir = path.join(JOBS, id);
    await fs.mkdir(dir, { recursive: true });
    const source = path.join(dir, 'source.mp4');
    await makeSample(source);
    const job = {
      id,
      dir,
      source,
      ext: '.mp4',
      status: 'analyzing',
      createdAt: Date.now(),
      progress: 2,
      stageLabel: 'Building a sample',
    };
    jobs.set(id, job);
    runAnalysis(job);
    res.json({ jobId: id, sample: true });
  } catch (error) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    res.status(404).json({ error: 'That job expired. Upload the video again.' });
    return;
  }
  res.json({
    id: job.id,
    status: job.status,
    stage: job.stage,
    stageLabel: job.stageLabel,
    progress: job.progress,
    error: job.error || null,
    result:
      job.analysis && {
        ...job.analysis,
        sourceUrl: `/media/jobs/${job.id}/source${job.ext}`,
        moments: job.analysis.moments.map((moment) => ({
          ...moment,
          thumbUrl: moment.thumb ? `/media/jobs/${job.id}/${moment.thumb}` : null,
        })),
      },
  });
});

/**
 * Resolves the caption track for a window: typed lyrics first, then a
 * Whisper transcript when a model key exists.
 */
async function resolveCaptions(job, captions, { start, end, duration, aspect }) {
  if (!captions || captions.enabled === false) return { lines: [], style: 'pop', mode: 'off' };
  const style = isCaptionStyle(captions.style) ? captions.style : 'pop';

  const typed = String(captions.text || '').trim();
  if (typed) {
    const lines = await timeText(job.source, start, end, typed, aspect, duration);
    return { lines, style, mode: 'timed' };
  }

  const transcript = await transcribeWords(job.dir, job.source).catch(() => ({ ok: false }));
  if (transcript.ok) {
    const words = wordsInWindow(transcript.words, start, end, duration);
    return { lines: linesFromWords(words, aspect, duration), style, mode: 'auto' };
  }
  return { lines: [], style, mode: process.env.OPENAI_API_KEY ? 'empty' : 'needs-text' };
}

function clampWindow(input, moment, sourceDuration) {
  const start = Number(input?.start);
  const end = Number(input?.end);
  const from = Number.isFinite(start) ? Math.min(Math.max(0, start), sourceDuration - 1) : moment.start;
  const to = Number.isFinite(end) ? Math.min(Math.max(from + 1, end), sourceDuration) : moment.end;
  return { start: Math.round(from * 100) / 100, end: Math.round(to * 100) / 100 };
}

app.post('/api/lyrics', async (req, res) => {
  const { jobId, momentId, aspect, text } = req.body || {};
  const job = jobs.get(jobId);
  if (!job || !job.analysis) {
    res.status(404).json({ error: 'Analysis not found. Run the video again.' });
    return;
  }
  const moment = job.analysis.moments.find((m) => m.id === momentId);
  if (!moment) {
    res.status(404).json({ error: 'Moment not found.' });
    return;
  }
  const format = ASPECTS[aspect] ? aspect : '9:16';
  const window = clampWindow(req.body, moment, job.analysis.meta.duration);
  const duration = Math.round((window.end - window.start) * 100) / 100;
  try {
    const result = await resolveCaptions(
      job,
      { enabled: true, style: req.body?.style, text },
      { ...window, duration, aspect: format },
    );
    res.json({ ...result, ...window, duration });
  } catch (error) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

app.post('/api/export', async (req, res) => {
  const { jobId, momentId, aspect, captions } = req.body || {};
  const job = jobs.get(jobId);
  if (!job || !job.analysis) {
    res.status(404).json({ error: 'Analysis not found. Run the video again.' });
    return;
  }
  const moment = job.analysis.moments.find((m) => m.id === momentId);
  if (!moment) {
    res.status(404).json({ error: 'Moment not found.' });
    return;
  }
  if (!ASPECTS[aspect]) {
    res.status(400).json({ error: 'Unsupported format.' });
    return;
  }
  const sourceDuration = job.analysis.meta.duration;
  const window = clampWindow(req.body, moment, sourceDuration);
  const duration = Math.round((window.end - window.start) * 100) / 100;
  if (duration < 1.5) {
    res.status(400).json({ error: 'That window is too short — keep at least 2 seconds.' });
    return;
  }
  if (duration > 180) {
    res.status(400).json({ error: 'Clips are capped at 3 minutes. Pull the end back.' });
    return;
  }

  const slug = aspect.replace(':', 'x');
  const clipsDir = path.join(job.dir, 'clips');
  await fs.mkdir(clipsDir, { recursive: true });

  try {
    const track = await resolveCaptions(job, captions, { ...window, duration, aspect });
    const signature = createHash('sha1')
      .update(JSON.stringify({ w: window, style: track.style, lines: track.lines }))
      .digest('hex')
      .slice(0, 8);
    const file = `${momentId}-${slug}-${signature}.mp4`;
    const outPath = path.join(clipsDir, file);

    if (!renders.has(outPath)) {
      renders.set(
        outPath,
        (async () => {
          const existing = await fs.stat(outPath).catch(() => null);
          if (!existing) {
            await exportClip(job.source, moment, aspect, outPath, {
              start: window.start,
              end: window.end,
              captions: track.lines.length ? { lines: track.lines, style: track.style } : null,
            });
          }
        })().finally(() => renders.delete(outPath)),
      );
    }
    await renders.get(outPath);
    const stat = await fs.stat(outPath);
    res.json({
      url: `/media/jobs/${job.id}/clips/${file}`,
      downloadUrl: `/api/download/${job.id}/${file}`,
      filename: `viralcut-${momentId}-${slug}.mp4`,
      bytes: stat.size,
      moment: { ...moment, start: window.start, end: window.end, duration },
      aspect,
      start: window.start,
      end: window.end,
      duration,
      captions: { mode: track.mode, style: track.style, lines: track.lines },
    });
  } catch (error) {
    res.status(500).json({ error: String(error?.message || error) });
  }
});

app.get('/api/download/:jobId/:file', async (req, res) => {
  const jobId = String(req.params.jobId || '');
  const file = path.basename(String(req.params.file || ''));
  if (!/^[\w-]{4,40}$/.test(jobId) || !/^[\w.-]+\.mp4$/i.test(file)) {
    res.status(400).json({ error: 'That download link is not valid.' });
    return;
  }
  const full = path.join(JOBS, jobId, 'clips', file);
  const stat = await fs.stat(full).catch(() => null);
  if (!stat || !stat.isFile()) {
    res.status(404).json({ error: 'That clip is no longer on disk. Export the moment again.' });
    return;
  }
  res.download(full, file.startsWith('viralcut-') ? file : `viralcut-${file}`, (error) => {
    if (error && !res.headersSent) res.status(500).end();
  });
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  res.status(500).json({ error: String(error?.message || error) });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`ViralCut running on http://0.0.0.0:${PORT}`);
});
