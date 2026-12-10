import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  scheduleSessionUpload,
  queueSlideUpload,
  queueSessionMp4Upload,
  queueSessionDelete,
  restoreSessionsFromCloud,
  restoreSlideFromCloud,
  restoreSessionMp4FromCloud
} from './cloudSync.js';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
const SLIDES_DIR = path.join(DATA_DIR, 'slides');

for (const dir of [DATA_DIR, SESSIONS_DIR, AUDIO_DIR, SLIDES_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export async function initSessionCloudSync() {
  return restoreSessionsFromCloud(SESSIONS_DIR);
}

const memorySessions = new Map();

export function normalizeRoomCode(raw) {
  if (!raw) return '';
  return String(raw).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 8);
}

export function formatRoomCode(code) {
  const clean = normalizeRoomCode(code);
  if (clean.length === 6) {
    return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  }
  return clean;
}

export function generateRoomCode() {
  // Avoid ambiguous characters (0/O, 1/I)
  const digits = '23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += digits[Math.floor(Math.random() * digits.length)];
  }
  return memorySessions.has(code) ? generateRoomCode() : code;
}

function getSessionFilePath(roomCode) {
  return path.join(SESSIONS_DIR, `${normalizeRoomCode(roomCode)}.json`);
}

export function resolveSessionEndedAt(session) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.endedAt === 'string' && session.endedAt && !Number.isNaN(Date.parse(session.endedAt))) {
    return session.endedAt;
  }
  const segs = Array.isArray(session.segments) ? session.segments : [];
  let latestMs = -1;
  let latestIso = null;
  for (const seg of segs) {
    if (typeof seg?.createdAt === 'string' && seg.createdAt) {
      const ts = Date.parse(seg.createdAt);
      if (!Number.isNaN(ts) && ts > latestMs) {
        latestMs = ts;
        latestIso = seg.createdAt;
      }
    }
  }
  if (latestIso) return latestIso;
  if (session.createdAt && Number(session.elapsedMs) > 0) {
    const startTs = Date.parse(session.createdAt);
    if (!Number.isNaN(startTs)) {
      return new Date(startTs + Number(session.elapsedMs)).toISOString();
    }
  }
  return null;
}

export function createDefaultSession(roomCode, overrides = {}) {
  const cleanCode = normalizeRoomCode(roomCode) || generateRoomCode();
  const now = new Date().toISOString();
  return {
    roomCode: cleanCode,
    displayCode: formatRoomCode(cleanCode),
    title: overrides.title || '未命名醫學演講場次',
    speaker: overrides.speaker || '',
    specialty: overrides.specialty || 'nephrology',
    abstractText: overrides.abstractText || '',
    keywords: Array.isArray(overrides.keywords) ? overrides.keywords : [
      'eGFR', 'UACR', 'UPCR', 'CKD', 'ESKD', 'AKI', 'CRRT', 'CVVHDF', 'HD', 'HDF', 'PD', 'Kt/V', 'URR',
      'SGLT2i', 'Dapagliflozin', 'Empagliflozin', 'Finerenone', 'Semaglutide', 'Sparsentan', 'Iptacopan',
      'Vadadustat', 'Roxadustat', 'Etelcalcetide', 'Patiromer', 'SZC', 'IgAN', 'FSGS', 'Lupus Nephritis',
      'DAPA-CKD', 'EMPA-KIDNEY', 'FIDELIO-DKD', 'FLOW', 'KDIGO Guideline', 'AVF', 'AVG', 'SHPT'
    ],
    slideExtractedTerms: [],
    elapsedMs: 0,
    isRecording: false,
    activeMicDevice: null,
    segments: [],
    notes: [],
    slides: [],
    summary: null,
    createdAt: now,
    endedAt: null,
    updatedAt: now
  };
}

export function hasSessionContent(session) {
  if (!session || typeof session !== 'object') return false;
  return (
    (session.segments?.length || 0) > 0 ||
    (session.slides?.length || 0) > 0 ||
    (session.notes?.length || 0) > 0 ||
    Boolean(session.summary)
  );
}

export function getOrCreateSession(rawCode, overrides = {}) {
  const code = normalizeRoomCode(rawCode) || generateRoomCode();
  if (memorySessions.has(code)) {
    return memorySessions.get(code);
  }
  const filePath = getSessionFilePath(code);
  if (fs.existsSync(filePath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!loaded.endedAt) {
        loaded.endedAt = resolveSessionEndedAt(loaded);
      }
      memorySessions.set(code, loaded);
      return loaded;
    } catch (err) {
      console.error('Failed to read session file:', err);
    }
  }
  const fresh = createDefaultSession(code, overrides);
  memorySessions.set(code, fresh);
  // Keep brand-new empty sessions in memory only until actual content (audio/slides/notes/summary) is added
  return fresh;
}

export function getSession(rawCode) {
  const code = normalizeRoomCode(rawCode);
  if (!code) return null;
  if (memorySessions.has(code)) return memorySessions.get(code);
  const filePath = getSessionFilePath(code);
  if (fs.existsSync(filePath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!loaded.endedAt) {
        loaded.endedAt = resolveSessionEndedAt(loaded);
      }
      memorySessions.set(code, loaded);
      return loaded;
    } catch {
      return null;
    }
  }
  return null;
}

export function persistSession(rawCode) {
  const code = normalizeRoomCode(rawCode);
  const session = memorySessions.get(code);
  if (!session) return;
  const filePath = getSessionFilePath(code);
  if (!hasSessionContent(session) && !fs.existsSync(filePath)) {
    return;
  }
  session.updatedAt = new Date().toISOString();
  const serialized = JSON.stringify(session, null, 2);
  fs.writeFileSync(filePath, serialized, 'utf8');
  scheduleSessionUpload(code, serialized);
}

export function saveAudioChunk(rawCode, segmentId, base64Audio, ext = 'wav') {
  const code = normalizeRoomCode(rawCode);
  const roomAudioDir = path.join(AUDIO_DIR, code);
  fs.mkdirSync(roomAudioDir, { recursive: true });
  const safeId = String(segmentId).replace(/[^a-zA-Z0-9_-]/g, '');
  const filename = `${safeId}.${ext}`;
  const fullPath = path.join(roomAudioDir, filename);
  const buffer = Buffer.from(base64Audio, 'base64');
  fs.writeFileSync(fullPath, buffer);
  return `/api/sessions/${code}/audio/${filename}`;
}

export function getAudioFilePath(rawCode, filename) {
  const code = normalizeRoomCode(rawCode);
  const safeFile = path.basename(filename);
  const fullPath = path.join(AUDIO_DIR, code, safeFile);
  return fs.existsSync(fullPath) ? fullPath : null;
}

function parseWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let numChannels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let pcmData = null;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.length, dataStart + chunkSize);

    if (chunkId === 'fmt ' && chunkSize >= 16 && dataStart + 16 <= buf.length) {
      numChannels = buf.readUInt16LE(dataStart + 2);
      sampleRate = buf.readUInt32LE(dataStart + 4);
      bitsPerSample = buf.readUInt16LE(dataStart + 14);
    } else if (chunkId === 'data') {
      pcmData = buf.subarray(dataStart, dataEnd);
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (!pcmData || pcmData.length === 0) return null;
  return { numChannels, sampleRate, bitsPerSample, pcmData };
}

export function buildMergedSessionWav(rawCode, { excludeKeys = null } = {}) {
  const code = normalizeRoomCode(rawCode);
  const session = getSession(code);
  const roomAudioDir = path.join(AUDIO_DIR, code);
  if (!fs.existsSync(roomAudioDir)) return null;

  // Prefer chronological order from session.segments
  const entries = [];
  const seen = new Set();
  let missingAudioCount = 0;
  if (session?.segments?.length) {
    const sorted = [...session.segments].sort((a, b) => (a.startTimeMs || 0) - (b.startTimeMs || 0));
    for (const seg of sorted) {
      let candidate = null;
      let fname = null;
      if (seg.audioUrl) {
        fname = path.basename(seg.audioUrl.split('?')[0]);
        candidate = path.join(roomAudioDir, fname);
      } else if (seg.id) {
        const safeId = String(seg.id).replace(/[^a-zA-Z0-9_-]/g, '');
        fname = `${safeId}.wav`;
        candidate = path.join(roomAudioDir, fname);
      }
      if (!candidate) continue;
      if (excludeKeys && fname && excludeKeys.has(`${code}/${fname}`)) {
        missingAudioCount += 1;
        continue;
      }
      if (!seen.has(candidate) && fs.existsSync(candidate)) {
        seen.add(candidate);
        entries.push({ filePath: candidate, seg });
      } else if (seg.audioUrl) {
        missingAudioCount += 1;
      }
    }
  }

  // Fallback to any remaining WAV files in roomAudioDir (only when session had no segment list)
  if (entries.length === 0 && !session?.segments?.length) {
    const diskFiles = fs
      .readdirSync(roomAudioDir)
      .filter((f) => f.toLowerCase().endsWith('.wav'))
      .sort();
    for (const f of diskFiles) {
      if (excludeKeys && excludeKeys.has(`${code}/${f}`)) continue;
      const full = path.join(roomAudioDir, f);
      if (!seen.has(full)) {
        seen.add(full);
        entries.push({ filePath: full, seg: null });
      }
    }
  }

  if (entries.length === 0) return null;

  let format = null;
  let byteRate = 0;
  let cursorBytes = 0;
  const pcmParts = [];
  const segmentTimings = [];

  for (const entry of entries) {
    try {
      const parsed = parseWavBuffer(fs.readFileSync(entry.filePath));
      if (!parsed) continue;
      if (!format) {
        format = {
          numChannels: parsed.numChannels,
          sampleRate: parsed.sampleRate,
          bitsPerSample: parsed.bitsPerSample
        };
        const bytesPerSample = Math.max(1, Math.floor(format.bitsPerSample / 8));
        byteRate = format.sampleRate * format.numChannels * bytesPerSample;
      }
      if (pcmParts.length > 0) {
        // Insert 200ms natural pause between utterances
        const bytesPerSample = Math.max(1, Math.floor(format.bitsPerSample / 8));
        const silenceBytes = Math.floor(format.sampleRate * 0.2) * format.numChannels * bytesPerSample;
        pcmParts.push(Buffer.alloc(silenceBytes));
        cursorBytes += silenceBytes;
      }
      const offsetMs = byteRate > 0 ? Math.round((cursorBytes / byteRate) * 1000) : 0;
      const durationMs = byteRate > 0 ? Math.round((parsed.pcmData.length / byteRate) * 1000) : 0;
      if (entry.seg?.id) {
        segmentTimings.push({
          segmentId: entry.seg.id,
          offsetMs,
          durationMs
        });
      }
      pcmParts.push(parsed.pcmData);
      cursorBytes += parsed.pcmData.length;
    } catch {
      // skip unreadable chunk
    }
  }

  if (!format || pcmParts.length === 0) return null;

  const totalPcmBytes = pcmParts.reduce((sum, b) => sum + b.length, 0);
  const blockAlign = format.numChannels * Math.floor(format.bitsPerSample / 8);
  const headerByteRate = format.sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + totalPcmBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(format.numChannels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(headerByteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(format.bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(totalPcmBytes, 40);

  const safeTitle = (session?.title || 'medlecture')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim()
    .slice(0, 48);

  return {
    buffer: Buffer.concat([header, ...pcmParts]),
    filename: `${safeTitle || 'medlecture'}_${code}.wav`,
    segmentCount: entries.length,
    segmentTimings,
    missingAudioCount
  };
}

let cachedFfmpegPath = null;
async function resolveFfmpegPath() {
  if (cachedFfmpegPath) return cachedFfmpegPath;
  try {
    const mod = await import('ffmpeg-static');
    const candidate = mod.default || mod;
    if (typeof candidate === 'string' && fs.existsSync(candidate)) {
      cachedFfmpegPath = candidate;
      return cachedFfmpegPath;
    }
  } catch {
    // fallback to system ffmpeg
  }
  cachedFfmpegPath = 'ffmpeg';
  return cachedFfmpegPath;
}

export async function convertWavBufferToMp4(wavBuffer) {
  const ffmpegPath = await resolveFfmpegPath();
  const id = crypto.randomBytes(6).toString('hex');
  const tmpWav = path.join(os.tmpdir(), `medlecture_${id}.wav`);
  const tmpMp4 = path.join(os.tmpdir(), `medlecture_${id}.mp4`);

  try {
    fs.writeFileSync(tmpWav, wavBuffer);
    await execFileAsync(ffmpegPath, [
      '-y',
      '-i', tmpWav,
      '-vn',
      '-c:a', 'aac',
      '-b:a', '48k',
      '-ar', '16000',
      '-ac', '1',
      '-movflags', '+faststart',
      tmpMp4
    ]);
    return fs.readFileSync(tmpMp4);
  } finally {
    fs.rmSync(tmpWav, { force: true });
    fs.rmSync(tmpMp4, { force: true });
  }
}

function persistMergedSegmentTimings(code, segmentTimings) {
  if (!Array.isArray(segmentTimings) || segmentTimings.length === 0) return;
  const session = getSession(code);
  if (!session?.segments?.length) return;
  const timingMap = new Map(segmentTimings.map((t) => [t.segmentId, t]));
  let changed = false;
  for (const seg of session.segments) {
    const t = timingMap.get(seg.id);
    if (!t) continue;
    if (seg.mergedOffsetMs !== t.offsetMs || seg.mergedDurationMs !== t.durationMs) {
      seg.mergedOffsetMs = t.offsetMs;
      seg.mergedDurationMs = t.durationMs;
      changed = true;
    }
  }
  if (changed) {
    saveSession(session);
  }
}

export function computeSegmentSliceWindow(session, filename) {
  if (!session?.segments?.length || !filename) return null;
  const safeFile = path.basename(filename);
  const sorted = [...session.segments].sort((a, b) => (a.startTimeMs || 0) - (b.startTimeMs || 0));

  const matchesFile = (seg) => {
    if (seg.audioUrl) {
      const fname = path.basename(seg.audioUrl.split('?')[0]);
      if (fname === safeFile) return true;
    }
    if (seg.id) {
      const safeId = String(seg.id).replace(/[^a-zA-Z0-9_-]/g, '');
      if (`${safeId}.wav` === safeFile) return true;
    }
    return false;
  };

  const target = sorted.find(matchesFile);
  if (!target) return null;

  // Exact offset/duration recorded when the merged MP4 was generated
  if (
    Number.isFinite(target.mergedOffsetMs) &&
    Number.isFinite(target.mergedDurationMs) &&
    target.mergedDurationMs > 0
  ) {
    return {
      startMs: Math.max(0, target.mergedOffsetMs),
      durationMs: target.mergedDurationMs,
      estimated: false
    };
  }

  // Legacy fallback for sessions backed up before mergedOffsetMs was persisted:
  // approximate cumulative offset matching buildMergedSessionWav's 200ms inter-segment silence.
  let cursorMs = 0;
  for (const seg of sorted) {
    const segDur = Math.max(500, (seg.endTimeMs || 0) - (seg.startTimeMs || 0));
    if (seg === target) {
      const padBefore = Math.min(250, cursorMs);
      return {
        startMs: cursorMs - padBefore,
        durationMs: segDur + padBefore + 500,
        estimated: true
      };
    }
    if (seg.audioUrl || seg.id) {
      cursorMs += segDur + 200;
    }
  }

  return null;
}

const pendingMp4Downloads = new Map();
const pendingSegmentRestores = new Map();
const restoredSegmentFiles = new Set();

async function ensureCloudMp4Cached(code) {
  const roomAudioDir = path.join(AUDIO_DIR, code);
  const cachedPath = path.join(roomAudioDir, '_cloud_merged.mp4');
  if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 0) {
    return cachedPath;
  }

  if (pendingMp4Downloads.has(code)) {
    return pendingMp4Downloads.get(code);
  }

  const task = (async () => {
    try {
      const cloudMp4 = await restoreSessionMp4FromCloud(code);
      if (!cloudMp4 || cloudMp4.length === 0) return null;
      fs.mkdirSync(roomAudioDir, { recursive: true });
      const tmpPath = `${cachedPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, cloudMp4);
      fs.renameSync(tmpPath, cachedPath);
      return cachedPath;
    } finally {
      pendingMp4Downloads.delete(code);
    }
  })();

  pendingMp4Downloads.set(code, task);
  return task;
}

export async function restoreSegmentWavFromCloud(rawCode, filename) {
  const code = normalizeRoomCode(rawCode);
  const safeFile = path.basename(filename);
  const existing = getAudioFilePath(code, safeFile);
  if (existing) return existing;

  const key = `${code}/${safeFile}`;
  if (pendingSegmentRestores.has(key)) {
    return pendingSegmentRestores.get(key);
  }

  const task = (async () => {
    try {
      const session = getSession(code);
      const win = computeSegmentSliceWindow(session, safeFile);
      if (!win) return null;

      const mp4Path = await ensureCloudMp4Cached(code);
      if (!mp4Path) return null;

      const ffmpegPath = await resolveFfmpegPath();
      const roomAudioDir = path.join(AUDIO_DIR, code);
      fs.mkdirSync(roomAudioDir, { recursive: true });
      const targetPath = path.join(roomAudioDir, safeFile);
      const tmpPath = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;

      const startSec = (win.startMs / 1000).toFixed(3);
      const durSec = (Math.max(300, win.durationMs) / 1000).toFixed(3);

      try {
        await execFileAsync(ffmpegPath, [
          '-y',
          '-ss', startSec,
          '-i', mp4Path,
          '-t', durSec,
          '-vn',
          '-ar', '16000',
          '-ac', '1',
          '-c:a', 'pcm_s16le',
          '-f', 'wav',
          tmpPath
        ]);
        if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size <= 44) {
          fs.rmSync(tmpPath, { force: true });
          return null;
        }
        fs.renameSync(tmpPath, targetPath);
        restoredSegmentFiles.add(key);
        return targetPath;
      } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        throw err;
      }
    } finally {
      pendingSegmentRestores.delete(key);
    }
  })();

  pendingSegmentRestores.set(key, task);
  return task;
}

export function parseFfmpegDurationMs(text) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(text || ''));
  if (!m) return null;
  const hours = Number(m[1]);
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs)) return null;
  return Math.round((hours * 3600 + mins * 60 + secs) * 1000);
}

async function probeMediaDurationMs(filePath) {
  const ffmpegPath = await resolveFfmpegPath();
  try {
    await execFileAsync(ffmpegPath, ['-i', filePath]);
  } catch (err) {
    // ffmpeg -i without output exits non-zero but prints stream metadata to stderr
    const parsed = parseFfmpegDurationMs(err?.stderr || err?.message || '');
    if (parsed !== null) return parsed;
    if (err?.code === 'ENOENT') throw err;
  }
  return null;
}

async function concatMp4AndWavBuffer(existingMp4Path, newWavBuffer) {
  const ffmpegPath = await resolveFfmpegPath();
  const id = crypto.randomBytes(6).toString('hex');
  const tmpWav = path.join(os.tmpdir(), `medlecture_append_${id}.wav`);
  const tmpOut = path.join(os.tmpdir(), `medlecture_stitched_${id}.mp4`);

  try {
    fs.writeFileSync(tmpWav, newWavBuffer);
    await execFileAsync(ffmpegPath, [
      '-y',
      '-i', existingMp4Path,
      '-i', tmpWav,
      '-filter_complex',
      '[0:a]aresample=16000,aformat=channel_layouts=mono[a0];[1:a]aresample=16000,aformat=channel_layouts=mono[a1];aevalsrc=0:s=16000:c=mono:d=0.2[sil];[a0][sil][a1]concat=n=3:v=0:a=1[out]',
      '-map', '[out]',
      '-vn',
      '-c:a', 'aac',
      '-b:a', '48k',
      '-ar', '16000',
      '-ac', '1',
      '-movflags', '+faststart',
      tmpOut
    ]);
    return fs.readFileSync(tmpOut);
  } finally {
    fs.rmSync(tmpWav, { force: true });
    fs.rmSync(tmpOut, { force: true });
  }
}

async function buildOrStitchSessionMp4(code) {
  const session = getSession(code);
  const merged = buildMergedSessionWav(code, { excludeKeys: restoredSegmentFiles });
  if (!merged) return null;

  // If Render restarted and older segments are missing from local disk,
  // check for an existing cloud MP4 and stitch the newly recorded WAVs onto its end.
  if (merged.missingAudioCount > 0) {
    const cloudMp4Path = await ensureCloudMp4Cached(code);
    if (cloudMp4Path) {
      const baseDurationMs = await probeMediaDurationMs(cloudMp4Path);
      const stitchedBuffer = await concatMp4AndWavBuffer(cloudMp4Path, merged.buffer);
      if (Number.isFinite(baseDurationMs) && baseDurationMs >= 0) {
        const shiftedTimings = merged.segmentTimings.map((t) => ({
          segmentId: t.segmentId,
          offsetMs: baseDurationMs + 200 + t.offsetMs,
          durationMs: t.durationMs
        }));
        persistMergedSegmentTimings(code, shiftedTimings);
      }
      fs.rmSync(path.join(AUDIO_DIR, code, '_cloud_merged.mp4'), { force: true });
      queueSessionMp4Upload(code, stitchedBuffer);
      return {
        buffer: stitchedBuffer,
        segmentCount: session?.segments?.length || merged.segmentCount
      };
    }
  }

  const mp4Buffer = await convertWavBufferToMp4(merged.buffer);
  persistMergedSegmentTimings(code, merged.segmentTimings);
  fs.rmSync(path.join(AUDIO_DIR, code, '_cloud_merged.mp4'), { force: true });
  queueSessionMp4Upload(code, mp4Buffer);
  return {
    buffer: mp4Buffer,
    segmentCount: merged.segmentCount
  };
}

export async function buildMergedSessionMp4(rawCode) {
  const code = normalizeRoomCode(rawCode);
  const session = getSession(code);
  const safeTitle = (session?.title || 'medlecture')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim()
    .slice(0, 48);
  const filename = `${safeTitle || 'medlecture'}_${code}.mp4`;

  const built = await buildOrStitchSessionMp4(code);
  if (built) {
    return {
      buffer: built.buffer,
      filename,
      segmentCount: built.segmentCount
    };
  }

  // Render ephemeral disk was cleared — fall back to cloud-backed MP4 on session-data
  const cloudMp4 = await restoreSessionMp4FromCloud(code);
  if (cloudMp4 && cloudMp4.length > 0) {
    return {
      buffer: cloudMp4,
      filename,
      segmentCount: session?.segments?.length || 0
    };
  }

  return null;
}

export async function backupSessionAudioToCloud(rawCode) {
  const code = normalizeRoomCode(rawCode);
  try {
    const built = await buildOrStitchSessionMp4(code);
    return Boolean(built);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.error(`[AudioBackup] Failed to backup MP4 for ${code}:`, err?.message || err);
    }
    return false;
  }
}

export function saveSlideImage(rawCode, slideId, base64Data, mimeType = 'image/jpeg') {
  const code = normalizeRoomCode(rawCode);
  const roomSlideDir = path.join(SLIDES_DIR, code);
  fs.mkdirSync(roomSlideDir, { recursive: true });
  const safeId = String(slideId).replace(/[^a-zA-Z0-9_-]/g, '');
  const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
  const filename = `${safeId}.${ext}`;
  const fullPath = path.join(roomSlideDir, filename);
  const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, '');
  const imgBuf = Buffer.from(cleanBase64, 'base64');
  fs.writeFileSync(fullPath, imgBuf);
  queueSlideUpload(code, filename, imgBuf);
  return `/api/sessions/${code}/slides/${filename}`;
}

export function getSlideFilePath(rawCode, filename) {
  const code = normalizeRoomCode(rawCode);
  const safeFile = path.basename(filename);
  const fullPath = path.join(SLIDES_DIR, code, safeFile);
  return fs.existsSync(fullPath) ? fullPath : null;
}

export async function ensureSlideFilePath(rawCode, filename) {
  const existing = getSlideFilePath(rawCode, filename);
  if (existing) return existing;
  const code = normalizeRoomCode(rawCode);
  const safeFile = path.basename(filename);
  const fullPath = path.join(SLIDES_DIR, code, safeFile);
  const ok = await restoreSlideFromCloud(code, safeFile, fullPath);
  return ok && fs.existsSync(fullPath) ? fullPath : null;
}

export function renameSession(rawCode, title) {
  const code = normalizeRoomCode(rawCode);
  const session = getSession(code);
  if (!session) return null;
  const cleanTitle = String(title || '').trim().slice(0, 160);
  if (!cleanTitle) return session;
  session.title = cleanTitle;
  persistSession(code);
  return session;
}

export function deleteSession(rawCode) {
  const code = normalizeRoomCode(rawCode);
  if (!code) return false;
  const filePath = getSessionFilePath(code);
  const existed = memorySessions.has(code) || fs.existsSync(filePath);
  memorySessions.delete(code);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
  const roomAudioDir = path.join(AUDIO_DIR, code);
  if (fs.existsSync(roomAudioDir)) {
    fs.rmSync(roomAudioDir, { recursive: true, force: true });
  }
  const roomSlideDir = path.join(SLIDES_DIR, code);
  if (fs.existsSync(roomSlideDir)) {
    fs.rmSync(roomSlideDir, { recursive: true, force: true });
  }
  queueSessionDelete(code);
  return existed;
}

export function listRecentSessions() {
  const files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  const summaries = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8'));
      summaries.push({
        roomCode: data.roomCode,
        displayCode: data.displayCode,
        title: data.title,
        speaker: data.speaker,
        specialty: data.specialty,
        segmentCount: data.segments?.length || 0,
        noteCount: data.notes?.length || 0,
        slideCount: data.slides?.length || 0,
        elapsedMs: data.elapsedMs || 0,
        createdAt: data.createdAt,
        endedAt: resolveSessionEndedAt(data),
        updatedAt: data.updatedAt
      });
    } catch {
      // ignore corrupted file
    }
  }
  return summaries.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}
