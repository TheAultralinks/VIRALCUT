const MAX_UPLOAD = 500 * 1024 * 1024;
const STAGES = ['audio', 'scenes', 'thumbs', 'ai'];

const els = {
  upload: document.getElementById('stageUpload'),
  analyzing: document.getElementById('stageAnalyzing'),
  results: document.getElementById('stageResults'),
  drop: document.getElementById('drop'),
  file: document.getElementById('file'),
  pick: document.getElementById('pick'),
  sample: document.getElementById('sample'),
  uploadProgress: document.getElementById('uploadProgress'),
  uploadBar: document.getElementById('uploadBar'),
  uploadPct: document.getElementById('uploadPct'),
  uploadLabel: document.getElementById('uploadLabel'),
  analyzingBar: document.getElementById('analyzingBar'),
  analyzingPct: document.getElementById('analyzingPct'),
  analyzingStage: document.getElementById('analyzingStage'),
  analyzingTitle: document.getElementById('analyzingTitle'),
  analyzingError: document.getElementById('analyzingError'),
  steps: document.getElementById('steps'),
  resultsTitle: document.getElementById('resultsTitle'),
  resultsSub: document.getElementById('resultsSub'),
  newVideo: document.getElementById('newVideo'),
  player: document.getElementById('sourcePlayer'),
  wave: document.getElementById('wave'),
  waveRegions: document.getElementById('waveRegions'),
  playhead: document.getElementById('playhead'),
  metaGrid: document.getElementById('metaGrid'),
  moments: document.getElementById('moments'),
  modal: document.getElementById('modal'),
  modalStage: document.getElementById('modalStage'),
  modalVideo: document.getElementById('modalVideo'),
  modalTitle: document.getElementById('modalTitle'),
  modalEyebrow: document.getElementById('modalEyebrow'),
  modalSeg: document.getElementById('modalSeg'),
  modalExport: document.getElementById('modalExport'),
  modalReplay: document.getElementById('modalReplay'),
  modalNote: document.getElementById('modalNote'),
  modalClose: document.getElementById('modalClose'),
  toast: document.getElementById('toast'),
  engineChip: document.getElementById('engineChip'),
  aiFoot: document.getElementById('aiFoot'),
  trimStart: document.getElementById('trimStart'),
  trimEnd: document.getElementById('trimEnd'),
  trimReadout: document.getElementById('trimReadout'),
  trimStartVal: document.getElementById('trimStartVal'),
  trimEndVal: document.getElementById('trimEndVal'),
  trimAuto: document.getElementById('trimAuto'),
  captionToggle: document.getElementById('captionToggle'),
  captionBody: document.getElementById('captionBody'),
  captionStyle: document.getElementById('captionStyle'),
  captionAuto: document.getElementById('captionAuto'),
  captionText: document.getElementById('captionText'),
  captionHint: document.getElementById('captionHint'),
  captionLines: document.getElementById('captionLines'),
  captionPreview: document.getElementById('captionPreview'),
};

const state = {
  jobId: null,
  result: null,
  formats: new Map(),
  selected: null,
  format: '9:16',
  busy: false,
  lastFile: null,
};

/**
 * Per-moment overrides. The analyser still picks the moment; this is where the
 * editor's window and caption track live so the export matches what they see.
 */
const edits = new Map();
const MIN_CLIP = 1.5;

function editFor(moment) {
  let edit = edits.get(moment.id);
  if (!edit) {
    edit = {
      start: moment.start,
      end: moment.end,
      captions: { enabled: false, style: 'pop', text: '', lines: [], mode: 'off' },
    };
    edits.set(moment.id, edit);
  }
  return edit;
}

const secs = (value) => Math.round(value * 10) / 10;

const fmt = (seconds) => {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};

const bytes = (n) => {
  if (!n) return '0 MB';
  const mb = n / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
};

let toastTimer;
function toast(message, bad = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle('bad', bad);
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, bad ? 6000 : 3200);
}

function showStage(name) {
  els.upload.hidden = name !== 'upload';
  els.analyzing.hidden = name !== 'analyzing';
  els.results.hidden = name !== 'results';
  if (name === 'results') window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ---------------- upload ---------------- */

function resetUploadUi() {
  els.uploadProgress.hidden = true;
  els.drop.querySelector('.drop-inner').hidden = false;
  els.pick.disabled = false;
  els.sample.disabled = false;
}

function uploadFile(file) {
  if (!file) return;
  if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)) {
    toast('That file is not a video. Try mp4, mov, webm or mkv.', true);
    return;
  }
  if (file.size > MAX_UPLOAD) {
    toast('That file is over 500 MB. Trim it down and try again.', true);
    return;
  }

  state.lastFile = file;
  els.drop.querySelector('.drop-inner').hidden = true;
  els.uploadProgress.hidden = false;
  els.uploadLabel.textContent = 'Uploading ' + file.name;
  els.uploadPct.textContent = '0%';
  els.uploadBar.style.width = '0%';
  els.pick.disabled = true;
  els.sample.disabled = true;

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/analyze');
  xhr.responseType = 'json';

  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    const pct = Math.min(99, Math.round((event.loaded / event.total) * 100));
    els.uploadBar.style.width = pct + '%';
    els.uploadPct.textContent = pct + '%';
    if (pct >= 99) els.uploadLabel.textContent = 'Analysing the moments…';
  };

  xhr.onload = () => {
    const payload = xhr.response || {};
    if (xhr.status >= 200 && xhr.status < 300 && payload.jobId) {
      beginAnalysis(payload.jobId);
    } else {
      resetUploadUi();
      toast(payload.error || 'Upload failed. Try again.', true);
    }
  };

  xhr.onerror = () => {
    resetUploadUi();
    toast('Upload failed — check the connection and try again.', true);
  };

  const form = new FormData();
  form.append('video', file);
  xhr.send(form);
}

async function useSample() {
  els.pick.disabled = true;
  els.sample.disabled = true;
  els.sample.textContent = 'Building sample…';
  try {
    const response = await fetch('/api/sample');
    const payload = await response.json();
    if (!response.ok || !payload.jobId) throw new Error(payload.error || 'Could not build the sample.');
    beginAnalysis(payload.jobId, true);
  } catch (error) {
    resetUploadUi();
    els.sample.textContent = 'Use sample footage';
    toast(String(error.message || error), true);
  } finally {
    els.pick.disabled = false;
    els.sample.disabled = false;
  }
}

/* ---------------- analysis ---------------- */

function beginAnalysis(jobId, sample = false) {
  state.jobId = jobId;
  state.result = null;
  state.formats.clear();
  edits.clear();
  showStage('analyzing');
  els.analyzingTitle.textContent = sample ? 'Analysing the sample footage…' : 'Listening to your footage…';
  els.analyzingError.hidden = true;
  setProgress(4, 'Receiving the file', sample ? 'upload' : 'audio');

  const started = Date.now();
  const poll = async () => {
    if (state.jobId !== jobId) return;
    try {
      const response = await fetch(`/api/jobs/${jobId}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Analysis failed.');
      if (payload.status === 'error') throw new Error(payload.error || 'Analysis failed.');
      if (payload.status === 'done' && payload.result) {
        renderResults(payload.result, Date.now() - started);
        return;
      }
      setProgress(payload.progress || 0, payload.stageLabel || 'Working', payload.stage);
      setTimeout(poll, 800);
    } catch (error) {
      els.analyzingError.hidden = false;
      els.analyzingError.textContent = String(error.message || error);
      els.analyzingStage.textContent = 'Stopped. Use “New video” to try again.';
      toast(String(error.message || error), true);
    }
  };
  setTimeout(poll, 700);
}

function setProgress(progress, label, stage) {
  const pct = Math.max(2, Math.min(100, Math.round(progress)));
  els.analyzingBar.style.width = pct + '%';
  els.analyzingPct.textContent = pct + '%';
  els.analyzingStage.textContent = label;
  const order = { probe: -1, audio: 0, scenes: 1, thumbs: 2, ai: 3, done: 4 };
  const current = order[stage] ?? 0;
  [...els.steps.children].forEach((li) => {
    const index = STAGES.indexOf(li.dataset.step);
    li.classList.toggle('done', current > index || current >= 4);
    li.classList.toggle('active', current === index);
  });
}

/* ---------------- results ---------------- */

function renderResults(result, elapsedMs) {
  state.result = result;
  showStage('results');

  const { meta, moments } = result;
  const best = moments.reduce((max, m) => Math.max(max, m.score), 0);
  els.resultsTitle.textContent = `${moments.length} viral moment${moments.length === 1 ? '' : 's'} found`;
  els.resultsSub.textContent =
    `${fmt(meta.duration)} source · ${meta.width}×${meta.height} · ${meta.fps} fps · ` +
    `best score ${best} · analysed in ${(elapsedMs / 1000).toFixed(1)}s`;

  els.player.src = result.sourceUrl;
  els.playhead.textContent = `0:00 / ${fmt(meta.duration)}`;

  els.metaGrid.innerHTML = '';
  const facts = [
    ['Footage', `${fmt(meta.duration)} · ${meta.width}×${meta.height}`],
    ['Audio', meta.hasAudio ? `${meta.audioCodec} · avg ${meta.averageDb} dB` : 'no audio track'],
    ['Cuts scanned', String(meta.scannedCuts)],
    ['File', bytes(meta.sizeBytes)],
    ['Hook lines', result.ai?.used ? 'AI written' : 'auto labels'],
  ];
  for (const [label, value] of facts) {
    const div = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    div.append(dt, dd);
    els.metaGrid.append(div);
  }

  els.aiFoot.textContent = result.ai?.used
    ? 'Hook lines were written from the transcript by the configured model.'
    : 'No model key configured — moments are ranked by audio and cut detection, with auto labels.';

  renderWaveform(result);
  renderMoments(result);
}

function renderWaveform(result) {
  const { waveform, moments, meta } = result;
  const canvas = els.wave;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 600;
  const height = 96;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const bars = waveform.length || 1;
  const barWidth = width / bars;
  const mid = height / 2;

  for (let i = 0; i < bars; i += 1) {
    const value = waveform[i] || 0;
    const h = Math.max(1.5, value * (height - 18));
    ctx.fillStyle = 'rgba(212, 255, 63, 0.34)';
    ctx.fillRect(i * barWidth, mid - h / 2, Math.max(1, barWidth - 0.4), h);
  }

  els.waveRegions.innerHTML = '';
  for (const [index, moment] of moments.entries()) {
    const left = (moment.start / meta.duration) * 100;
    const widthPct = ((moment.end - moment.start) / meta.duration) * 100;
    const region = document.createElement('button');
    region.className = 'region';
    region.style.left = left + '%';
    region.style.width = widthPct + '%';
    region.type = 'button';
    region.dataset.id = moment.id;
    region.title = `${moment.label} · ${moment.score}`;
    const tag = document.createElement('span');
    tag.textContent = String(index + 1).padStart(2, '0');
    region.append(tag);
    els.waveRegions.append(region);
  }
}

function renderMoments(result) {
  els.moments.innerHTML = '';
  for (const [index, moment] of result.moments.entries()) {
    const card = document.createElement('article');
    card.className = 'moment';
    card.dataset.id = moment.id;

    const poster = document.createElement('button');
    poster.type = 'button';
    poster.className = 'poster';
    poster.dataset.act = 'preview';
    poster.setAttribute('aria-label', `Preview ${moment.label}`);
    if (moment.thumbUrl) {
      const img = document.createElement('img');
      img.src = moment.thumbUrl;
      img.alt = '';
      img.loading = 'lazy';
      poster.append(img);
    }
    const rank = document.createElement('span');
    rank.className = 'rank';
    rank.textContent = String(index + 1).padStart(2, '0');
    const play = document.createElement('span');
    play.className = 'play';
    play.textContent = '▶';
    poster.append(rank, play);

    const body = document.createElement('div');
    body.className = 'moment-body';

    const head = document.createElement('div');
    head.className = 'moment-head';
    const title = document.createElement('h3');
    title.textContent = moment.title || moment.label;
    const score = document.createElement('span');
    score.className = 'score';
    score.textContent = moment.score;
    score.title = 'Viral score';
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = `${fmt(moment.start)}–${fmt(moment.end)} · ${Math.round(moment.duration)}s`;
    head.append(title, score, time);

    body.append(head);

    if (moment.hook) {
      const hook = document.createElement('p');
      hook.className = 'hook';
      hook.textContent = moment.hook;
      body.append(hook);
    }

    const why = document.createElement('p');
    why.className = 'why';
    why.textContent = moment.reason;
    body.append(why);

    const actions = document.createElement('div');
    actions.className = 'moment-actions';

    const seg = document.createElement('div');
    seg.className = 'seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Export format');
    for (const aspect of ['9:16', '1:1', '16:9']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.format = aspect;
      button.textContent = aspect;
      if (aspect === '9:16') button.classList.add('on');
      seg.append(button);
    }

    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'btn ghost small';
    preview.dataset.act = 'preview';
    preview.textContent = 'Preview';

    const exportButton = document.createElement('button');
    exportButton.type = 'button';
    exportButton.className = 'btn primary small';
    exportButton.dataset.act = 'export';
    exportButton.textContent = 'Export';

    actions.append(seg, preview, exportButton);

    const note = document.createElement('p');
    note.className = 'export-note';
    note.hidden = true;

    body.append(actions, note);
    card.append(poster, body);
    els.moments.append(card);
  }
}

/* ---------------- interactions ---------------- */

els.pick.addEventListener('click', (event) => {
  event.stopPropagation();
  els.file.click();
});

els.drop.addEventListener('click', (event) => {
  if (event.target.closest('button')) return;
  if (els.uploadProgress.hidden) els.file.click();
});

els.drop.addEventListener('keydown', (event) => {
  if ((event.key === 'Enter' || event.key === ' ') && els.uploadProgress.hidden) {
    event.preventDefault();
    els.file.click();
  }
});

els.file.addEventListener('change', () => {
  uploadFile(els.file.files?.[0]);
  els.file.value = '';
});

els.sample.addEventListener('click', (event) => {
  event.stopPropagation();
  useSample();
});

['dragenter', 'dragover'].forEach((type) => {
  els.drop.addEventListener(type, (event) => {
    event.preventDefault();
    els.drop.classList.add('dragging');
  });
});

['dragleave', 'drop'].forEach((type) => {
  els.drop.addEventListener(type, (event) => {
    event.preventDefault();
    if (type === 'dragleave' && event.relatedTarget && els.drop.contains(event.relatedTarget)) return;
    els.drop.classList.remove('dragging');
  });
});

els.drop.addEventListener('drop', (event) => {
  const file = event.dataTransfer?.files?.[0];
  if (file) uploadFile(file);
});

window.addEventListener('paste', (event) => {
  const file = [...(event.clipboardData?.files || [])][0];
  if (file && els.results.hidden && els.analyzing.hidden) uploadFile(file);
});

els.newVideo.addEventListener('click', () => {
  state.jobId = null;
  state.result = null;
  state.formats.clear();
  edits.clear();
  resetUploadUi();
  els.sample.textContent = 'Use sample footage';
  els.player.removeAttribute('src');
  els.player.load();
  showStage('upload');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

els.waveRegions.addEventListener('click', (event) => {
  const region = event.target.closest('.region');
  if (!region) return;
  const moment = state.result?.moments.find((m) => m.id === region.dataset.id);
  if (moment) openPreview(moment);
});

els.moments.addEventListener('click', (event) => {
  const card = event.target.closest('.moment');
  if (!card) return;
  const moment = state.result?.moments.find((m) => m.id === card.dataset.id);
  if (!moment) return;

  const formatButton = event.target.closest('[data-format]');
  if (formatButton) {
    state.formats.set(moment.id, formatButton.dataset.format);
    card.querySelectorAll('[data-format]').forEach((button) => {
      button.classList.toggle('on', button === formatButton);
    });
    return;
  }

  if (event.target.closest('[data-act="preview"]')) {
    openPreview(moment);
    return;
  }

  if (event.target.closest('[data-act="export"]')) {
    exportMoment(moment, state.formats.get(moment.id) || '9:16', card);
  }
});

/* ---------------- preview modal ---------------- */

let previewEnd = 0;

function openPreview(moment) {
  state.selected = moment;
  state.format = state.formats.get(moment.id) || '9:16';
  els.modal.hidden = false;
  els.modalEyebrow.textContent = `Moment ${state.result.moments.indexOf(moment) + 1} · score ${moment.score}`;
  els.modalTitle.textContent = moment.title || moment.label;
  els.modalNote.textContent = moment.hook
    ? moment.hook
    : 'Framing preview — the exported file is re-cut at full resolution.';

  for (const button of els.modalSeg.children) {
    button.classList.toggle('on', button.dataset.format === state.format);
  }
  applyModalAspect();

  const edit = editFor(moment);
  renderTrim(edit);
  renderCaptionTools();

  const video = els.modalVideo;
  video.src = state.result.sourceUrl;
  previewEnd = edit.end;
  const seekAndPlay = () => {
    video.currentTime = editFor(moment).start;
    video.play().catch(() => {});
    video.removeEventListener('loadedmetadata', seekAndPlay);
  };
  video.addEventListener('loadedmetadata', seekAndPlay);
  if (video.readyState >= 1) seekAndPlay();
  document.body.style.overflow = 'hidden';
}

function applyModalAspect() {
  els.modalStage.classList.remove('aspect-916', 'aspect-11', 'aspect-169');
  els.modalStage.classList.add(
    state.format === '9:16' ? 'aspect-916' : state.format === '1:1' ? 'aspect-11' : 'aspect-169',
  );
}

/* ---------------- clip length + lyrics ---------------- */

function renderTrim(edit) {
  const moment = state.selected;
  if (!moment) return;
  const duration = state.result.meta.duration;
  els.trimStart.min = '0';
  els.trimStart.max = String(Math.max(0, duration - MIN_CLIP));
  els.trimEnd.min = String(MIN_CLIP);
  els.trimEnd.max = String(duration);
  els.trimStart.value = String(edit.start);
  els.trimEnd.value = String(edit.end);

  const length = edit.end - edit.start;
  const autoLength = moment.end - moment.start;
  const delta = Math.round(length - autoLength);
  const label = `${length.toFixed(1)}s`;
  els.trimReadout.textContent = delta === 0 ? `${label} · auto` : `${label} · ${delta > 0 ? '+' : ''}${delta}s vs auto`;
  els.trimStartVal.textContent = fmt(edit.start);
  els.trimEndVal.textContent = fmt(edit.end);
}

function setTrim(which, value) {
  const moment = state.selected;
  if (!moment) return;
  const edit = editFor(moment);
  const duration = state.result.meta.duration;
  if (which === 'start') {
    edit.start = Math.min(Math.max(0, value), edit.end - MIN_CLIP);
  } else {
    edit.end = Math.max(Math.min(duration, value), edit.start + MIN_CLIP);
  }
  edit.start = secs(edit.start);
  edit.end = secs(edit.end);
  renderTrim(edit);
  if (!els.modal.hidden) {
    if (which === 'start') els.modalVideo.currentTime = edit.start;
    previewEnd = edit.end;
  }
  if (edit.captions.enabled) {
    const hadLines = edit.captions.lines.length > 0;
    edit.captions.lines = [];
    els.captionPreview.dataset.line = '';
    els.captionPreview.innerHTML = '';
    renderCaptionLines(edit);
    if (edit.captions.text.trim()) {
      els.captionHint.textContent = 'Re-timing the lyrics to the new cut…';
      clearTimeout(lyricsTimer);
      lyricsTimer = setTimeout(runAutoLyrics, 900);
    } else if (hadLines) {
      els.captionHint.textContent = 'Window changed — run Auto lyrics again so the words line up with the new cut.';
    }
    updateCaptionPreview(els.modalVideo.currentTime - edit.start);
  }
}

let lyricsTimer = null;

function renderCaptionLines(edit) {
  const captions = edit.captions;
  els.captionLines.innerHTML = '';
  for (const line of captions.lines) {
    const li = document.createElement('li');
    const time = document.createElement('span');
    time.textContent = fmt(line.start);
    const text = document.createElement('span');
    text.textContent = line.text;
    li.append(time, text);
    li.dataset.start = String(line.start);
    li.dataset.end = String(line.end);
    els.captionLines.append(li);
  }
}

function renderCaptionTools() {
  const moment = state.selected;
  if (!moment) return;
  const edit = editFor(moment);
  const captions = edit.captions;
  els.captionToggle.checked = captions.enabled;
  els.captionBody.hidden = !captions.enabled;
  els.captionStyle.value = captions.style;
  if (els.captionText.value !== captions.text) els.captionText.value = captions.text;
  els.captionPreview.className = `caption-preview style-${captions.style}`;
  els.captionPreview.dataset.line = '';
  els.captionPreview.innerHTML = '';
  renderCaptionLines(edit);
  els.captionHint.textContent = captions.lines.length
    ? `${captions.lines.length} caption line${captions.lines.length === 1 ? '' : 's'} timed to the cut.`
    : 'Type the lyrics, or run Auto lyrics to pull them from the audio.';
  updateCaptionPreview(els.modalVideo.currentTime - edit.start);
}

function updateCaptionPreview(localTime) {
  const moment = state.selected;
  const captions = moment ? editFor(moment).captions : null;
  if (!captions?.enabled || !captions.lines.length) {
    els.captionPreview.hidden = true;
    return;
  }
  const line = captions.lines.find((l) => localTime >= l.start && localTime <= l.end) || null;
  if (!line) {
    els.captionPreview.hidden = true;
    return;
  }
  els.captionPreview.hidden = false;
  if (els.captionPreview.dataset.line !== line.text) {
    els.captionPreview.dataset.line = line.text;
    els.captionPreview.innerHTML = '';
    const words = line.words.length
      ? line.words
      : line.text.split(' ').map((text, index, all) => ({
          text,
          start: line.start + ((line.end - line.start) / all.length) * index,
        }));
    for (const word of words) {
      const span = document.createElement('span');
      span.textContent = word.text;
      span.dataset.at = String(word.start);
      els.captionPreview.append(span);
    }
  }
  for (const span of els.captionPreview.children) {
    span.classList.toggle('lit', localTime >= Number(span.dataset.at));
  }
  for (const li of els.captionLines.children) {
    li.classList.toggle('now', localTime >= Number(li.dataset.start) && localTime <= Number(li.dataset.end));
  }
}

async function runAutoLyrics() {
  const moment = state.selected;
  if (!moment || !state.jobId) return;
  const edit = editFor(moment);
  els.captionAuto.disabled = true;
  els.captionAuto.textContent = 'Timing…';
  try {
    const response = await fetch('/api/lyrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: state.jobId,
        momentId: moment.id,
        aspect: state.format,
        start: edit.start,
        end: edit.end,
        style: edit.captions.style,
        text: edit.captions.text,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || 'Could not build the lyrics.');
    edit.captions.lines = payload.lines || [];
    edit.captions.mode = payload.mode;
    if (!edit.captions.lines.length) {
      els.captionHint.textContent =
        payload.mode === 'needs-text'
          ? 'No model key here, so type or paste the lyrics — they get timed to the speech in this cut.'
          : 'Nothing to caption in this window. Type the lyrics instead.';
      toast(
        payload.mode === 'needs-text'
          ? 'Automatic transcription needs a model key. Type the lyrics and ViralCut times them.'
          : 'No speech found in this window — type the lyrics instead.',
        true,
      );
    } else {
      els.captionHint.textContent =
        payload.mode === 'auto'
          ? `${edit.captions.lines.length} lines from the transcript, timed word by word.`
          : `${edit.captions.lines.length} lines timed to the speech in this cut.`;
      toast(`Lyrics ready · ${edit.captions.lines.length} lines`);
    }
    renderCaptionLines(edit);
    els.captionPreview.dataset.line = '';
    updateCaptionPreview(els.modalVideo.currentTime - edit.start);
  } catch (error) {
    els.captionHint.textContent = String(error.message || error);
    toast(String(error.message || error), true);
  } finally {
    els.captionAuto.disabled = false;
    els.captionAuto.textContent = 'Auto lyrics';
  }
}

function closeModal() {
  els.modal.hidden = true;
  els.captionPreview.hidden = true;
  els.modalVideo.pause();
  els.modalVideo.removeAttribute('src');
  els.modalVideo.load();
  document.body.style.overflow = '';
}

els.modalVideo.addEventListener('timeupdate', () => {
  if (els.modalVideo.currentTime >= previewEnd - 0.05) {
    els.modalVideo.pause();
  }
  if (state.selected) updateCaptionPreview(els.modalVideo.currentTime - editFor(state.selected).start);
});

els.trimStart.addEventListener('input', () => setTrim('start', Number(els.trimStart.value)));
els.trimEnd.addEventListener('input', () => setTrim('end', Number(els.trimEnd.value)));

els.modal.addEventListener('click', (event) => {
  const chip = event.target.closest('.chip[data-which]');
  if (!chip || !state.selected) return;
  const edit = editFor(state.selected);
  const current = chip.dataset.which === 'start' ? edit.start : edit.end;
  setTrim(chip.dataset.which, current + Number(chip.dataset.delta));
});

els.trimAuto.addEventListener('click', () => {
  if (!state.selected) return;
  const edit = editFor(state.selected);
  edit.start = state.selected.start;
  edit.end = state.selected.end;
  renderTrim(edit);
  els.modalVideo.currentTime = edit.start;
  previewEnd = edit.end;
  els.captionHint.textContent = edit.captions.lines.length
    ? 'Back to the suggested cut — run Auto lyrics again to retime the words.'
    : 'Back to the suggested cut.';
});

els.captionToggle.addEventListener('change', () => {
  if (!state.selected) return;
  const edit = editFor(state.selected);
  edit.captions.enabled = els.captionToggle.checked;
  els.captionBody.hidden = !edit.captions.enabled;
  updateCaptionPreview(els.modalVideo.currentTime - edit.start);
  if (edit.captions.enabled && !edit.captions.lines.length && !edit.captions.text) {
    els.captionHint.textContent = 'Type the lyrics, or run Auto lyrics to pull them from the audio.';
  }
});

els.captionStyle.addEventListener('change', () => {
  if (!state.selected) return;
  const edit = editFor(state.selected);
  edit.captions.style = els.captionStyle.value;
  els.captionPreview.className = `caption-preview style-${edit.captions.style}`;
});

els.captionText.addEventListener('input', () => {
  if (!state.selected) return;
  const edit = editFor(state.selected);
  edit.captions.text = els.captionText.value;
  if (edit.captions.lines.length) {
    edit.captions.lines = [];
    renderCaptionLines(edit);
    els.captionPreview.dataset.line = '';
    updateCaptionPreview(els.modalVideo.currentTime - edit.start);
  }
  els.captionHint.textContent = edit.captions.text.trim()
    ? 'Run Auto lyrics (or just export) to time these words to the audio.'
    : 'Type the lyrics, or run Auto lyrics to pull them from the audio.';
});

els.captionAuto.addEventListener('click', runAutoLyrics);

els.modalSeg.addEventListener('click', (event) => {
  const button = event.target.closest('[data-format]');
  if (!button || !state.selected) return;
  state.format = button.dataset.format;
  state.formats.set(state.selected.id, state.format);
  for (const sibling of els.modalSeg.children) sibling.classList.toggle('on', sibling === button);
  applyModalAspect();
  const card = els.moments.querySelector(`.moment[data-id="${state.selected.id}"]`);
  if (card) {
    card.querySelectorAll('[data-format]').forEach((b) => {
      b.classList.toggle('on', b.dataset.format === state.format);
    });
  }
});

els.modalClose.addEventListener('click', closeModal);
els.modal.addEventListener('click', (event) => {
  if (event.target === els.modal) closeModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !els.modal.hidden) closeModal();
});

els.modalReplay.addEventListener('click', () => {
  if (!state.selected) return;
  els.modalVideo.currentTime = editFor(state.selected).start;
  els.modalVideo.play().catch(() => {});
});

els.modalExport.addEventListener('click', () => {
  if (!state.selected) return;
  const card = els.moments.querySelector(`.moment[data-id="${state.selected.id}"]`);
  exportMoment(state.selected, state.format, card, els.modalExport);
});

/* ---------------- export ---------------- */

/**
 * A synthetic `<a download>` click is blocked inside sandboxed preview frames and
 * some in-app browsers, which is what makes Chrome report "File wasn't found".
 * Opening the attachment URL in a new tab is a top-level navigation, so it saves
 * the file even when the click itself cannot start a download.
 */
function downloadFile(url, filename) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.target = '_blank';
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  setTimeout(() => link.remove(), 1000);
}

async function exportMoment(moment, aspect, card, modalButton) {
  if (!state.jobId) return;
  const edit = editFor(moment);
  const note = card?.querySelector('.export-note');
  const button = card?.querySelector('[data-act="export"]');
  const label = `Cutting ${aspect}…`;
  if (button) {
    button.disabled = true;
    button.textContent = 'Exporting…';
  }
  if (modalButton) {
    modalButton.disabled = true;
    modalButton.textContent = 'Exporting…';
  }
  if (note) {
    note.hidden = false;
    note.classList.add('busy');
    note.textContent = label;
  }

  try {
    const response = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: state.jobId,
        momentId: moment.id,
        aspect,
        start: edit.start,
        end: edit.end,
        captions: {
          enabled: edit.captions.enabled,
          style: edit.captions.style,
          text: edit.captions.text,
        },
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || 'Export failed.');

    downloadFile(payload.downloadUrl || payload.url, payload.filename);
    const length = payload.duration ? `${payload.duration.toFixed(1)}s` : `${Math.round(moment.duration)}s`;
    const captioned = payload.captions?.lines?.length ? ` · ${payload.captions.lines.length} captions` : '';
    toast(`Exported ${aspect} · ${length}${captioned} · ${bytes(payload.bytes)}`);
    if (note) {
      note.classList.remove('busy');
      note.innerHTML = '';
      const saved = document.createElement('span');
      saved.textContent = `Saved ${aspect} · ${length}${captioned} · ${bytes(payload.bytes)} · `;
      const link = document.createElement('a');
      link.href = payload.downloadUrl || payload.url;
      link.download = payload.filename;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'download again';
      note.append(saved, link);
    }
  } catch (error) {
    if (note) {
      note.classList.remove('busy');
      note.textContent = String(error.message || error);
    }
    toast(String(error.message || error), true);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'Export';
    }
    if (modalButton) {
      modalButton.disabled = false;
      modalButton.textContent = 'Export clip';
    }
  }
}

/* ---------------- player + waveform playhead ---------------- */

let rafId = null;

function drawPlayhead() {
  if (!state.result) return;
  const canvas = els.wave;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 600;
  const height = 96;
  if (canvas.width !== Math.round(width * ratio)) {
    renderWaveform(state.result);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const x = (els.player.currentTime / state.result.meta.duration) * width;
  ctx.fillStyle = '#ff3d81';
  ctx.fillRect(x, 0, 1.5, height);
  els.playhead.textContent = `${fmt(els.player.currentTime)} / ${fmt(state.result.meta.duration)}`;
  if (!els.player.paused) rafId = requestAnimationFrame(drawPlayhead);
}

els.player.addEventListener('play', () => {
  cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(drawPlayhead);
});

els.player.addEventListener('pause', () => {
  cancelAnimationFrame(rafId);
  drawPlayhead();
  cancelAnimationFrame(rafId);
});

els.player.addEventListener('seeked', drawPlayhead);

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.result) {
      renderWaveform(state.result);
      drawPlayhead();
    }
  }, 150);
});

fetch('/api/health')
  .then((r) => r.json())
  .then((data) => {
    els.engineChip.textContent = data.ai ? 'audio engine + AI hooks ready' : 'audio engine ready';
  })
  .catch(() => {});
