// Sync a deck to a recording of the talk: the slides change when the speaker gets to them.
//
//   npm run sync-recording -- <deck> <recording> [options]
//
// 1. Copies the recording into a video project (videos/<id>/, default id "<deck>-talk").
// 2. Transcribes its sound with word timestamps (scripts/transcribe.py, faster-whisper),
//    cached in videos/<id>/transcript.json.
// 3. Aligns the transcript to decks/<deck>/script.md, one "## " section per slide in deck
//    order (fuzzy, word by word, so ad-libs, skipped and misheard words are fine).
// 4. Writes videos/<id>/edit.json: the deck on the main track with each slide timed to
//    when its section starts, the recording's sound under it, and optionally the
//    speaker's webcam cut out of the recording as a picture in picture. The slide times
//    and how sure each one is go to videos/<id>/sync.json.
// Then tweak in the editor (/edit?v=<id>) and render: npm run edit -- <id>
//
// Options:
//   --id <video>         video project id (default <deck>-talk)
//   --lang <code>        transcript language (default sv), --model <whisper model> (default medium)
//   --label <name>       which "**Label:**" paragraph of each script section is spoken (default: first)
//   --cam x,y,w,h        webcam rectangle in the recording's pixels, shown picture in picture
//   --box x,y,w,h        where the webcam goes on the 1920x1080 frame (default bottom right, 400 wide)
//   --from <s> --to <s>  part of the recording to use (default: from just before the first
//                        slide's words to the end of the recording)
//   --lead <s>           how long before its first word a slide comes in (default 0.6)
//   --python <exe>       Python with faster-whisper installed (default $PITCH_PYTHON or python)
//   --retranscribe       ignore the cached transcript
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { ROOT, DECKS, loadDeck } = require('../lib/deck');
const { FFMPEG } = require('../lib/media');
const edit = require('../lib/edit');

const W = 1920, H = 1080;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--retranscribe') opt.retranscribe = true;
    else if (a.startsWith('--')) opt[a.slice(2)] = argv[++i];
    else pos.push(a);
  }
  return { pos, opt };
}

function run(bin, args, { echo = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(bin)} failed: ${(stderr || err.message).trim().split('\n').slice(-4).join('\n')}`));
      else resolve(stdout);
    });
    if (echo) child.stdout.on('data', (d) => process.stdout.write(d));
  });
}

const rect = (s, what) => {
  const n = String(s).split(',').map(Number);
  if (n.length !== 4 || n.some((v) => !isFinite(v))) throw new Error(`${what}: expected x,y,w,h`);
  return { x: n[0], y: n[1], w: n[2], h: n[3] };
};
const r2 = (n) => Math.round(n * 100) / 100;

// ---------- script.md ----------

// Sections are "## " headings; a heading that doesn't start with a number ("## Möjliga frågor")
// ends the talk. Each section's spoken text is its "**Label:**" paragraph (the first label,
// or --label), or all of its text when there are no labels.
function parseScript(md, label) {
  const sections = [];
  let cur = null;
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.*)$/);
    if (h) {
      if (!/^\d+[.)]?\s/.test(h[1])) { cur = null; if (sections.length) break; continue; }
      cur = { title: h[1].replace(/^\d+[.)]?\s*/, ''), paras: [] };
      sections.push(cur);
    } else if (cur && line.trim()) cur.paras.push(line.trim());
  }
  return sections.map((s) => {
    const labelled = s.paras.map((p) => p.match(/^\*\*([^*]+?):\*\*\s*(.*)$/)).filter(Boolean);
    let text;
    if (labelled.length) {
      const pick = label ? labelled.find((m) => m[1].toLowerCase() === label.toLowerCase()) : labelled[0];
      if (!pick) throw new Error(`Section "${s.title}" has no **${label}:** paragraph`);
      text = pick[2];
    } else text = s.paras.join(' ');
    return { title: s.title, text };
  });
}

// ---------- alignment ----------

const norm = (w) => w.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '');
const tokens = (text) => text.split(/\s+/).map(norm).filter(Boolean);

function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
// 1 for the same word, down to 0 for unrelated ones; short words must match exactly.
function similar(a, b) {
  if (a === b) return 1;
  if (Math.min(a.length, b.length) < 4) return 0;
  const s = 1 - lev(a, b) / Math.max(a.length, b.length);
  return s >= 0.6 ? s : 0;
}

// Semi-global alignment: the whole script against any stretch of the transcript (chat before
// and questions after the talk cost nothing). Returns, for each script word, the index of
// the transcript word it matched (or -1).
function align(script, heard) {
  const n = script.length, m = heard.length;
  const GAP_S = -0.6, GAP_H = -0.4, MISS = -0.5;
  const score = new Float64Array((n + 1) * (m + 1));
  const back = new Uint8Array((n + 1) * (m + 1)); // 1 diag, 2 skip script word, 3 skip heard word
  const at = (i, j) => i * (m + 1) + j;
  for (let i = 1; i <= n; i++) { score[at(i, 0)] = i * GAP_S; back[at(i, 0)] = 2; }
  for (let j = 1; j <= m; j++) { score[at(0, j)] = 0; back[at(0, j)] = 3; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = similar(script[i - 1], heard[j - 1]);
      let best = score[at(i - 1, j - 1)] + (s ? 2 * s : MISS), b = 1;
      const up = score[at(i - 1, j)] + GAP_S;
      if (up > best) { best = up; b = 2; }
      const left = score[at(i, j - 1)] + (i === n ? 0 : GAP_H);
      if (left > best) { best = left; b = 3; }
      score[at(i, j)] = best; back[at(i, j)] = b;
    }
  }
  const match = new Array(n).fill(-1);
  let i = n, j = m;
  while (i > 0 && j > 0) {
    const b = back[at(i, j)];
    if (b === 1) { if (similar(script[i - 1], heard[j - 1])) match[i - 1] = j - 1; i--; j--; }
    else if (b === 2) i--;
    else j--;
  }
  return match;
}

// When each section starts: its first matched word, among its first few. A section with
// too few matches gets no time and is placed between its neighbours afterwards.
function sectionTimes(sections, words, lead) {
  const script = [], owner = [];
  sections.forEach((s, k) => tokens(s.text).forEach((t) => { script.push(t); owner.push(k); }));
  const match = align(script, words.map((w) => w.norm));
  const out = sections.map((s, k) => {
    const idx = owner.map((o, i) => (o === k ? i : -1)).filter((i) => i >= 0);
    const hit = idx.filter((i) => match[i] >= 0);
    const share = idx.length ? hit.length / idx.length : 0;
    // The first heard word among the section's opening ones that the next few words back up
    // (heard right after it), so one stray "jag" in the chat before the talk can't anchor it.
    const first = hit.find((i, h) => i - idx[0] < 12
      && hit.slice(h + 1, h + 6).filter((i2) => i2 - i <= 8 && words[match[i2]].start - words[match[i]].start < 10).length >= 2);
    let start = null;
    if (first != null && share >= 0.2) {
      const w = words[match[first]];
      const prevEnd = match[first] > 0 ? words[match[first] - 1].end : 0;
      // Just before the first word, but not before the previous word has ended.
      // Whisper can stretch a word that follows a silence back into it: trust its end more.
      start = Math.max(prevEnd, Math.max(w.start, w.end - 1.2) - lead, 0);
    }
    const lastHit = hit.length ? words[match[hit[hit.length - 1]]].end : null;
    return { title: s.title, start, firstWord: first != null ? words[match[first]].word : null, matched: `${hit.length}/${idx.length}`, share, end: lastHit };
  });
  // Fill gaps by interpolation; a later section never starts before an earlier one.
  for (let k = 0; k < out.length; k++) {
    if (out[k].start != null) continue;
    const a = out.slice(0, k).reverse().find((o) => o.start != null);
    const b = out.slice(k + 1).find((o) => o.start != null);
    out[k].guessed = true;
    out[k].start = a && b ? (a.start + b.start) / 2 : a ? a.start + 5 : b ? Math.max(0, b.start - 5) : k * 5;
  }
  for (let k = 1; k < out.length; k++) if (out[k].start <= out[k - 1].start) { out[k].start = out[k - 1].start + 1; out[k].guessed = true; }
  return out;
}

// ---------- main ----------

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [deckId, recording] = pos;
  if (!deckId || !recording) throw new Error('Usage: npm run sync-recording -- <deck> <recording> [--id x] [--cam x,y,w,h] ... (see the top of scripts/sync-recording.js)');
  const deck = loadDeck(deckId);
  if (!deck) throw new Error(`Unknown deck: ${deckId}`);
  const scriptFile = path.join(DECKS, deckId, 'script.md');
  if (!fs.existsSync(scriptFile)) throw new Error(`decks/${deckId}/script.md is missing: the sync needs the talk's script, one "## " section per slide.`);
  if (!fs.existsSync(recording)) throw new Error(`No such file: ${recording}`);
  const sections = parseScript(fs.readFileSync(scriptFile, 'utf8'), opt.label);
  if (sections.length !== deck.slides.length) {
    throw new Error(`script.md has ${sections.length} numbered sections but the deck has ${deck.slides.length} slides; they pair up in order.`);
  }

  const id = opt.id || `${deckId}-talk`;
  const lang = opt.lang || 'sv';
  const lead = opt.lead != null ? Number(opt.lead) : 0.6;
  if (!edit.videoDir(id)) edit.createProject(id, `${deck.title || deckId}: talk`);
  const dir = path.join(edit.VIDEOS, id);
  const mediaDir = edit.mediaDir(id);

  // The recording, once (same name and size = already copied).
  const base = path.basename(recording);
  const existing = fs.readdirSync(mediaDir).find((n) => n.toLowerCase().replace(/[^a-z0-9.]+/g, '-') === base.toLowerCase().replace(/[^a-z0-9.]+/g, '-')
    && fs.statSync(path.join(mediaDir, n)).size === fs.statSync(recording).size);
  let name = existing;
  if (!name) {
    name = edit.uniqueName(mediaDir, base);
    console.log(`Copying the recording to videos/${id}/media/${name}`);
    fs.copyFileSync(recording, path.join(mediaDir, name));
  }
  let media = edit.loadMedia(id);
  if (media[name]?.status !== 'ready') { console.log('Importing (probe + preview proxy)...'); await edit.importMedia(id, name); media = edit.loadMedia(id); }
  const info = media[name];
  if (!info.hasAudio) throw new Error(`${name} has no sound to sync to.`);

  // Its sound as its own file for the audio lane (browsers won't play every container).
  const soundName = name.replace(/\.[^.]+$/, '') + '-sound.m4a';
  if (media[soundName]?.status !== 'ready') {
    console.log('Extracting the sound...');
    await run(FFMPEG, ['-v', 'error', '-y', '-i', path.join(mediaDir, name), '-vn', '-c:a', 'aac', '-b:a', '192k', path.join(mediaDir, soundName)]);
    await edit.importMedia(id, soundName);
  }

  // Transcript (cached).
  const transcriptFile = path.join(dir, 'transcript.json');
  if (opt.retranscribe || !fs.existsSync(transcriptFile)) {
    const wav = path.join(ROOT, 'exports', 'sync', `${id}.wav`);
    fs.mkdirSync(path.dirname(wav), { recursive: true });
    await run(FFMPEG, ['-v', 'error', '-y', '-i', path.join(mediaDir, name), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
    const py = opt.python || process.env.PITCH_PYTHON || 'python';
    console.log(`Transcribing ${r2(info.duration / 60)} min of ${lang} with whisper ${opt.model || 'medium'} (a few minutes on the CPU)...`);
    await run(py, [path.join(__dirname, 'transcribe.py'), wav, transcriptFile, lang, opt.model || 'medium'], { echo: true })
      .catch((e) => { throw new Error(`${e.message}\nInstall the transcriber with: ${py} -m pip install faster-whisper   (or point --python / PITCH_PYTHON at a Python that has it)`); });
  }
  const transcript = JSON.parse(fs.readFileSync(transcriptFile, 'utf8'));
  const words = transcript.segments.flatMap((s) => s.words).map((w) => ({ ...w, norm: norm(w.word) })).filter((w) => w.norm);
  if (!words.length) throw new Error('The transcript is empty.');

  const times = sectionTimes(sections, words, lead);
  const from = opt.from != null ? Number(opt.from) : Math.max(0, r2(times[0].start - 1));
  const to = opt.to != null ? Number(opt.to) : info.duration;
  if (!(to > from)) throw new Error(`--to (${to}) must be after --from (${from}).`);

  // Slide i runs from its start to the next one's; the first from the cut-in point, the
  // last to the end. Times on the video = times in the recording - from.
  const starts = times.map((t, i) => (i === 0 ? from : Math.min(Math.max(t.start, from), to)));
  const durations = {};
  deck.slides.forEach((sid, i) => { durations[sid] = r2(Math.max(0.5, (i + 1 < starts.length ? starts[i + 1] : to) - starts[i])); });
  const length = r2(to - from);

  const loaded = edit.loadEdit(id);
  const e = loaded.edit;
  e.title = e.title || `${deck.title || deckId}: talk`;
  e.fps = e.fps || 30;
  e.main = [{ id: 'c-deck', type: 'deck', deck: deckId, slides: deck.slides, durations }];
  e.audio = [...e.audio.filter((a) => a.id !== 'a-talk'), { id: 'a-talk', src: soundName, start: 0, in: r2(from), volume: 1 }];
  e.overlays = e.overlays.filter((o) => o.id !== 'o-cam');
  if (opt.cam && opt.cam !== 'none') {
    const crop = rect(opt.cam, '--cam');
    const bw = 400, bh = Math.round(bw * crop.h / crop.w);
    const box = opt.box ? rect(opt.box, '--box') : { x: W - 48 - bw, y: H - 48 - bh, w: bw, h: bh };
    e.overlays.unshift({ id: 'o-cam', kind: 'video', src: name, in: r2(from), crop, box: { ...box, radius: 16 }, start: 0, duration: length });
  }
  edit.writeJSON(edit.editFile(id), e);

  const sync = {
    deck: deckId, recording: path.resolve(recording), media: name, from, to, lead, language: transcript.language,
    slides: deck.slides.map((sid, i) => ({
      slide: sid, section: times[i].title, at: r2(starts[i]), onVideo: r2(starts[i] - from), duration: durations[sid],
      firstWord: times[i].firstWord, matched: times[i].matched, ...(times[i].guessed ? { guessed: true } : {}),
    })),
    spokenUntil: r2(Math.max(...times.map((t) => t.end || 0))),
  };
  edit.writeJSON(path.join(dir, 'sync.json'), sync);

  const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`;
  console.log(`\nvideos/${id}: ${mmss(length)} long, recording ${mmss(from)}–${mmss(to)}`);
  for (const s of sync.slides) {
    console.log(`  ${mmss(s.onVideo).padStart(7)}  ${s.slide.padEnd(14)} ${String(s.duration + 's').padEnd(8)} ${s.matched.padStart(7)} words heard${s.guessed ? '  (GUESSED: check it)' : ''}  "${s.firstWord ?? ''}…"`);
  }
  console.log(`\nCheck it: http://127.0.0.1:4173/edit?v=${id}   Render: npm run edit -- ${id}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
