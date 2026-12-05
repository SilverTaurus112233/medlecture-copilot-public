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
    updatedAt: now
  };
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
      memorySessions.set(code, loaded);
      return loaded;
    } catch (err) {
      console.error('Failed to read session file:', err);
    }
  }
  const fresh = createDefaultSession(code, overrides);
  memorySessions.set(code, fresh);
  persistSession(code);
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
  session.updatedAt = new Date().toISOString();
  const filePath = getSessionFilePath(code);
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

export function buildMergedSessionWav(rawCode) {
  const code = normalizeRoomCode(rawCode);
  const session = getSession(code);
  const roomAudioDir = path.join(AUDIO_DIR, code);
  if (!fs.existsSync(roomAudioDir)) return null;

  // Prefer chronological order from session.segments
  const filePaths = [];
  const seen = new Set();
  if (session?.segments?.length) {
    const sorted = [...session.segments].sort((a, b) => (a.startTimeMs || 0) - (b.startTimeMs || 0));
    for (const seg of sorted) {
      let candidate = null;
      if (seg.audioUrl) {
        const fname = path.basename(seg.audioUrl.split('?')[0]);
        candidate = path.join(roomAudioDir, fname);
      } else if (seg.id) {
        const safeId = String(seg.id).replace(/[^a-zA-Z0-9_-]/g, '');
        candidate = path.join(roomAudioDir, `${safeId}.wav`);
      }
      if (candidate && !seen.has(candidate) && fs.existsSync(candidate)) {
        seen.add(candidate);
        filePaths.push(candidate);
      }
    }
  }

  // Fallback to any remaining WAV files in roomAudioDir
  if (filePaths.length === 0) {
    const diskFiles = fs
      .readdirSync(roomAudioDir)
      .filter((f) => f.toLowerCase().endsWith('.wav'))
      .sort();
    for (const f of diskFiles) {
      const full = path.join(roomAudioDir, f);
      if (!seen.has(full)) {
        seen.add(full);
        filePaths.push(full);
      }
    }
  }

  if (filePaths.length === 0) return null;

  let format = null;
  const pcmParts = [];
  for (const fp of filePaths) {
    try {
      const parsed = parseWavBuffer(fs.readFileSync(fp));
      if (!parsed) continue;
      if (!format) {
        format = {
          numChannels: parsed.numChannels,
          sampleRate: parsed.sampleRate,
          bitsPerSample: parsed.bitsPerSample
        };
      }
      if (pcmParts.length > 0) {
        // Insert 200ms natural pause between utterances
        const bytesPerSample = Math.max(1, Math.floor(format.bitsPerSample / 8));
        const silenceBytes = Math.floor(format.sampleRate * 0.2) * format.numChannels * bytesPerSample;
        pcmParts.push(Buffer.alloc(silenceBytes));
      }
      pcmParts.push(parsed.pcmData);
    } catch {
      // skip unreadable chunk
    }
  }

  if (!format || pcmParts.length === 0) return null;

  const totalPcmBytes = pcmParts.reduce((sum, b) => sum + b.length, 0);
  const blockAlign = format.numChannels * Math.floor(format.bitsPerSample / 8);
  const byteRate = format.sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + totalPcmBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(format.numChannels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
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
    segmentCount: filePaths.length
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

export async function buildMergedSessionMp4(rawCode) {
  const code = normalizeRoomCode(rawCode);
  const session = getSession(code);
  const safeTitle = (session?.title || 'medlecture')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim()
    .slice(0, 48);
  const filename = `${safeTitle || 'medlecture'}_${code}.mp4`;

  const merged = buildMergedSessionWav(code);
  if (merged) {
    const mp4Buffer = await convertWavBufferToMp4(merged.buffer);
    // Keep cloud backup fresh in background
    queueSessionMp4Upload(code, mp4Buffer);
    return {
      buffer: mp4Buffer,
      filename,
      segmentCount: merged.segmentCount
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
  const merged = buildMergedSessionWav(code);
  if (!merged) return false;
  try {
    const mp4Buffer = await convertWavBufferToMp4(merged.buffer);
    queueSessionMp4Upload(code, mp4Buffer);
    return true;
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
        updatedAt: data.updatedAt
      });
    } catch {
      // ignore corrupted file
    }
  }
  return summaries.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}
