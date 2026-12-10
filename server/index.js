import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeRoomCode,
  generateRoomCode,
  getOrCreateSession,
  getSession,
  persistSession,
  saveAudioChunk,
  getAudioFilePath,
  restoreSegmentWavFromCloud,
  buildMergedSessionWav,
  buildMergedSessionMp4,
  convertWavBufferToMp4,
  backupSessionAudioToCloud,
  saveSlideImage,
  getSlideFilePath,
  ensureSlideFilePath,
  initSessionCloudSync,
  renameSession,
  deleteSession,
  listRecentSessions
} from './sessionStore.js';
import { getCloudSyncInfo, queueSessionMp4Upload } from './cloudSync.js';
import { WsHub } from './wsHub.js';
import { handleLiveProxyUpgrade } from './liveProxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

// Load .env automatically using Node 22 built-in or lightweight parser
function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(envPath);
      return;
    } catch {
      // fallback to manual parse
    }
  }
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

function getServerGeminiKey() {
  return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readRawBody(req, maxBytes = 120 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function mergeUniqueTerms(targetArr, incomingArr) {
  if (!Array.isArray(incomingArr) || incomingArr.length === 0) return false;
  const existingLower = new Set(targetArr.map((t) => String(t).toLowerCase()));
  let changed = false;
  for (const rawTerm of incomingArr) {
    const term = String(rawTerm || '').trim();
    if (!term || term.length > 60) continue;
    if (!existingLower.has(term.toLowerCase())) {
      existingLower.add(term.toLowerCase());
      targetArr.push(term);
      changed = true;
    }
  }
  return changed;
}

function upsertById(list, item, sortKey = null) {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...item };
  } else {
    list.push(item);
  }
  if (sortKey) {
    list.sort((a, b) => (a[sortKey] ?? 0) - (b[sortKey] ?? 0));
  }
  return list.find((x) => x.id === item.id);
}

function serveFileWithRanges(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : total - 1;
      if (start >= total || end >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=3600'
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    'Accept-Ranges': 'bytes',
    'Content-Length': total,
    'Content-Type': contentType,
    'Cache-Control': contentType.startsWith('audio/') || contentType.startsWith('image/')
      ? 'public, max-age=3600'
      : 'no-cache'
  });
  fs.createReadStream(filePath).pipe(res);
}

export function createAppServer() {
  const wsHub = new WsHub({
    onMessage(client, msg) {
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'JOIN_ROOM': {
          const code = normalizeRoomCode(msg.roomCode) || generateRoomCode();
          client.deviceId = String(msg.deviceId || '').slice(0, 64);
          client.deviceLabel = String(msg.deviceLabel || '瀏覽器裝置').slice(0, 40);
          client.deviceRole = msg.deviceRole === 'companion' ? 'companion' : 'desktop';
          client.hasApiKey = Boolean(msg.hasApiKey) || Boolean(getServerGeminiKey());

          const session = getOrCreateSession(code, msg.initialMeta || {});
          wsHub.joinRoom(client, session.roomCode);

          wsHub.send(client, {
            type: 'SESSION_STATE',
            clientId: client.id,
            hasServerGeminiKey: Boolean(getServerGeminiKey()),
            defaultServerModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
            session,
            peers: wsHub.getRoomPeers(session.roomCode)
          });
          wsHub.broadcastPeers(session.roomCode);
          break;
        }

        case 'PEER_META': {
          if (msg.deviceLabel) client.deviceLabel = String(msg.deviceLabel).slice(0, 40);
          if (msg.deviceRole) client.deviceRole = msg.deviceRole === 'companion' ? 'companion' : 'desktop';
          if (typeof msg.hasApiKey === 'boolean') {
            client.hasApiKey = msg.hasApiKey || Boolean(getServerGeminiKey());
          }
          if (client.roomCode) wsHub.broadcastPeers(client.roomCode);
          break;
        }

        case 'SESSION_META_UPDATE': {
          if (!client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          const patch = msg.patch || {};
          if (typeof patch.title === 'string') session.title = patch.title.slice(0, 160);
          if (typeof patch.speaker === 'string') session.speaker = patch.speaker.slice(0, 100);
          if (typeof patch.specialty === 'string') session.specialty = patch.specialty;
          if (typeof patch.abstractText === 'string') session.abstractText = patch.abstractText.slice(0, 8000);
          if (Array.isArray(patch.keywords)) {
            session.keywords = Array.from(
              new Set(patch.keywords.map((k) => String(k).trim()).filter(Boolean))
            ).slice(0, 200);
          }
          const wasRecording = Boolean(session.isRecording);
          if (typeof patch.isRecording === 'boolean') session.isRecording = patch.isRecording;
          if (patch.activeMicDevice !== undefined) session.activeMicDevice = patch.activeMicDevice;
          if (typeof patch.elapsedMs === 'number') session.elapsedMs = Math.max(0, patch.elapsedMs);
          if (typeof patch.endedAt === 'string' && patch.endedAt) {
            session.endedAt = patch.endedAt;
          } else if (wasRecording && session.isRecording === false) {
            session.endedAt = new Date().toISOString();
          }

          persistSession(session.roomCode);
          if (wasRecording && session.isRecording === false) {
            // Slight delay so the final audio chunk finishes uploading before merging to MP4
            const codeForBackup = session.roomCode;
            setTimeout(() => {
              backupSessionAudioToCloud(codeForBackup);
            }, 3500);
          }
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'SESSION_META_UPDATE',
            patch: {
              title: session.title,
              speaker: session.speaker,
              specialty: session.specialty,
              abstractText: session.abstractText,
              keywords: session.keywords,
              isRecording: session.isRecording,
              activeMicDevice: session.activeMicDevice,
              elapsedMs: session.elapsedMs,
              endedAt: session.endedAt,
              updatedAt: session.updatedAt
            },
            senderId: client.id
          });
          break;
        }

        case 'REQUEST_STOP_RECORDING': {
          if (!client.roomCode) return;
          const nextDevice = String(msg.newActiveDevice || client.deviceLabel || '另一台裝置').slice(0, 60);
          wsHub.broadcastToRoom(
            client.roomCode,
            {
              type: 'STOP_RECORDING_REQUESTED',
              newActiveDevice: nextDevice
            },
            client
          );
          break;
        }

        case 'CLOCK_TICK': {
          if (!client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          if (typeof msg.elapsedMs === 'number') {
            session.elapsedMs = Math.max(0, msg.elapsedMs);
          }
          if (typeof msg.isRecording === 'boolean') {
            session.isRecording = msg.isRecording;
          }
          wsHub.broadcastToRoom(
            client.roomCode,
            {
              type: 'CLOCK_TICK',
              elapsedMs: session.elapsedMs,
              isRecording: session.isRecording,
              activeMicDevice: session.activeMicDevice,
              level: msg.level ?? 0
            },
            client
          );
          break;
        }

        case 'LIVE_INTERIM': {
          if (!client.roomCode) return;
          wsHub.broadcastToRoom(
            client.roomCode,
            {
              type: 'LIVE_INTERIM',
              text: String(msg.text || '').slice(0, 600),
              elapsedMs: msg.elapsedMs ?? 0,
              deviceLabel: client.deviceLabel
            },
            client
          );
          break;
        }

        case 'SEGMENT_UPSERT': {
          if (!client.roomCode || !msg.segment?.id) return;
          if (msg.roomCode && normalizeRoomCode(msg.roomCode) !== client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;

          const updatedSeg = upsertById(session.segments, msg.segment, 'startTimeMs');
          const termsChanged = mergeUniqueTerms(session.keywords, msg.newKeywords);
          persistSession(session.roomCode);

          wsHub.broadcastToRoom(session.roomCode, {
            type: 'SEGMENT_UPSERT',
            segment: updatedSeg,
            keywords: termsChanged ? session.keywords : undefined
          });
          break;
        }

        case 'SEGMENT_DELETE': {
          if (!client.roomCode || !msg.segmentId) return;
          if (msg.roomCode && normalizeRoomCode(msg.roomCode) !== client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          session.segments = session.segments.filter((s) => s.id !== msg.segmentId);
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(client.roomCode, {
            type: 'SEGMENT_DELETE',
            segmentId: msg.segmentId
          });
          break;
        }

        case 'NOTE_UPSERT': {
          if (!client.roomCode || !msg.note?.id) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          const updatedNote = upsertById(session.notes, msg.note, 'timestampMs');
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'NOTE_UPSERT',
            note: updatedNote
          });
          break;
        }

        case 'NOTE_DELETE': {
          if (!client.roomCode || !msg.noteId) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          session.notes = session.notes.filter((n) => n.id !== msg.noteId);
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'NOTE_DELETE',
            noteId: msg.noteId
          });
          break;
        }

        case 'SLIDE_UPSERT': {
          if (!client.roomCode || !msg.slide?.id) return;
          if (msg.roomCode && normalizeRoomCode(msg.roomCode) !== client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          const updatedSlide = upsertById(session.slides, msg.slide, 'timestampMs');
          let termsChanged = false;
          if (Array.isArray(msg.extractedTerms)) {
            mergeUniqueTerms(session.slideExtractedTerms, msg.extractedTerms);
            termsChanged = mergeUniqueTerms(session.keywords, msg.extractedTerms);
          }
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'SLIDE_UPSERT',
            slide: updatedSlide,
            keywords: termsChanged ? session.keywords : undefined,
            slideExtractedTerms: session.slideExtractedTerms
          });
          break;
        }

        case 'SLIDE_DELETE': {
          if (!client.roomCode || !msg.slideId) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          session.slides = session.slides.filter((s) => s.id !== msg.slideId);
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'SLIDE_DELETE',
            slideId: msg.slideId
          });
          break;
        }

        case 'SUMMARY_UPDATE': {
          if (!client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          session.summary = msg.summary;
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'SUMMARY_UPDATE',
            summary: session.summary
          });
          break;
        }

        case 'SHARE_API_KEY': {
          if (!client.roomCode || !msg.apiKey) return;
          wsHub.broadcastToRoom(
            client.roomCode,
            {
              type: 'SHARED_API_KEY',
              apiKey: String(msg.apiKey),
              model: String(msg.model || 'gemini-3.5-flash-lite'),
              fromDevice: client.deviceLabel
            },
            client
          );
          break;
        }

        case 'CLEAR_TIMELINE': {
          if (!client.roomCode) return;
          const session = getSession(client.roomCode);
          if (!session) return;
          session.segments = [];
          session.notes = [];
          session.slides = [];
          session.summary = null;
          session.elapsedMs = 0;
          persistSession(session.roomCode);
          wsHub.broadcastToRoom(session.roomCode, {
            type: 'SESSION_STATE',
            hasServerGeminiKey: Boolean(getServerGeminiKey()),
            session,
            peers: wsHub.getRoomPeers(session.roomCode)
          });
          break;
        }

        default:
          break;
      }
    },
    onClose(client, prevRoom) {
      const session = getSession(prevRoom);
      if (session && session.activeMicDevice === client.deviceLabel) {
        session.isRecording = false;
        session.activeMicDevice = null;
        persistSession(prevRoom);
        wsHub.broadcastToRoom(prevRoom, {
          type: 'SESSION_META_UPDATE',
          patch: { isRecording: false, activeMicDevice: null }
        });
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          status: 'ok',
          hasServerGeminiKey: Boolean(getServerGeminiKey()),
          cloudSync: getCloudSyncInfo(),
          defaultModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
          timestamp: new Date().toISOString()
        });
      }

      // Server-side Gemini proxy when GEMINI_API_KEY / GOOGLE_API_KEY is configured in .env or environment
      if (pathname === '/api/gemini/generate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const effectiveKey = (body.apiKey || getServerGeminiKey()).trim();
        if (!effectiveKey) {
          return sendJson(res, 400, { error: '伺服器與前端皆尚未設定 GEMINI_API_KEY' });
        }
        const targetModel = encodeURIComponent(body.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite');
        const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent`;

        const upstreamRes = await fetch(upstreamUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': effectiveKey
          },
          body: JSON.stringify(body.payload || {})
        });
        const upstreamJson = await upstreamRes.json().catch(() => ({}));
        return sendJson(res, upstreamRes.status, upstreamJson);
      }

      if (pathname === '/api/sessions' && req.method === 'GET') {
        return sendJson(res, 200, {
          sessions: listRecentSessions(),
          cloudSync: getCloudSyncInfo()
        });
      }

      if (pathname === '/api/sessions' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const code = generateRoomCode();
        const session = getOrCreateSession(code, body);
        return sendJson(res, 201, { session });
      }

      const sessionMatch = /^\/api\/sessions\/([a-zA-Z0-9-]+)$/.exec(pathname);
      if (sessionMatch && req.method === 'GET') {
        const session = getOrCreateSession(sessionMatch[1]);
        return sendJson(res, 200, { session });
      }
      if (sessionMatch && req.method === 'PATCH') {
        const code = normalizeRoomCode(sessionMatch[1]);
        const body = await readJsonBody(req);
        const session = renameSession(code, body.title);
        if (!session) return sendJson(res, 404, { error: 'Session not found' });
        wsHub.broadcastToRoom(code, {
          type: 'SESSION_META_UPDATE',
          patch: { title: session.title }
        });
        return sendJson(res, 200, { session });
      }
      if (sessionMatch && req.method === 'DELETE') {
        const code = normalizeRoomCode(sessionMatch[1]);
        const deleted = deleteSession(code);
        if (!deleted) return sendJson(res, 404, { error: 'Session not found' });
        return sendJson(res, 200, { deleted: true, roomCode: code });
      }

      // Upload WAV utterance audio chunk
      const audioUploadMatch = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/audio$/.exec(pathname);
      if (audioUploadMatch && req.method === 'POST') {
        const code = normalizeRoomCode(audioUploadMatch[1]);
        const session = getOrCreateSession(code);
        const body = await readJsonBody(req);
        if (!body.segmentId || !body.base64Audio) {
          return sendJson(res, 400, { error: 'Missing segmentId or base64Audio' });
        }

        const audioUrl = saveAudioChunk(code, body.segmentId, body.base64Audio, 'wav');
        const segment = upsertById(
          session.segments,
          {
            id: body.segmentId,
            startTimeMs: body.startTimeMs ?? 0,
            endTimeMs: body.endTimeMs ?? 0,
            english: body.englishDraft || '（原音已儲存，等待 Gemini 轉寫校正...）',
            zhTw: body.zhTw || (body.needsAi ? 'Gemini 正在聽取原音並翻譯為台灣醫學繁中...' : ''),
            preservedTerms: body.preservedTerms || [],
            hasAudio: true,
            audioUrl,
            pendingAi: Boolean(body.needsAi),
            recordedBy: body.deviceLabel || '收音裝置',
            createdAt: new Date().toISOString()
          },
          'startTimeMs'
        );
        if (typeof body.endTimeMs === 'number' && body.endTimeMs > session.elapsedMs) {
          session.elapsedMs = body.endTimeMs;
        }
        persistSession(code);

        wsHub.broadcastToRoom(code, {
          type: 'SEGMENT_UPSERT',
          segment
        });

        let delegated = false;
        if (body.delegateToPeerAi) {
          const worker = wsHub.pickAiWorker(code);
          if (worker) {
            delegated = true;
            wsHub.send(worker, {
              type: 'DELEGATE_AUDIO_AI',
              segmentId: segment.id,
              audioUrl,
              startTimeMs: segment.startTimeMs,
              endTimeMs: segment.endTimeMs,
              englishDraft: body.englishDraft || ''
            });
          }
        }

        return sendJson(res, 200, { segment, audioUrl, delegated });
      }

      // Serve stored WAV audio chunk (auto-restoring slice from cloud MP4 after Render restart)
      const audioGetMatch = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/audio\/([a-zA-Z0-9_.-]+)$/.exec(pathname);
      if (audioGetMatch && req.method === 'GET') {
        let filePath = getAudioFilePath(audioGetMatch[1], audioGetMatch[2]);
        if (!filePath) {
          try {
            filePath = await restoreSegmentWavFromCloud(audioGetMatch[1], audioGetMatch[2]);
          } catch (err) {
            if (err?.code !== 'ENOENT') {
              console.error('[AudioRestore] Slice from cloud MP4 failed:', err?.message || err);
            }
          }
        }
        if (!filePath) return sendJson(res, 404, { error: 'Audio not found' });
        return serveFileWithRanges(req, res, filePath, 'audio/wav');
      }

      // Export merged full-session MP4 (AAC) audio recording (or ?format=wav)
      const audioExportMatch = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/audio-export$/.exec(pathname);
      if (audioExportMatch && req.method === 'GET') {
        const wantsWav = parsedUrl.searchParams.get('format') === 'wav';
        let merged = null;
        try {
          merged = wantsWav
            ? buildMergedSessionWav(audioExportMatch[1])
            : await buildMergedSessionMp4(audioExportMatch[1]);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            return sendJson(res, 503, {
              error: '伺服器尚未安裝 MP4 轉檔元件（ffmpeg），請確認 Render Build Command 已設為 npm install'
            });
          }
          throw err;
        }
        if (!merged) {
          return sendJson(res, 404, { error: '本場次尚無可匯出的錄音檔' });
        }
        const ext = wantsWav ? 'wav' : 'mp4';
        const contentType = wantsWav ? 'audio/wav' : 'audio/mp4';
        const encodedName = encodeURIComponent(merged.filename);
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': merged.buffer.length,
          'Content-Disposition': `attachment; filename="medlecture_${normalizeRoomCode(audioExportMatch[1])}.${ext}"; filename*=UTF-8''${encodedName}`,
          'Cache-Control': 'no-store'
        });
        res.end(merged.buffer);
        return;
      }

      // Rescue export: accept client-merged WAV (from local IndexedDB), convert to MP4 & back up to cloud
      if (audioExportMatch && req.method === 'POST') {
        const code = normalizeRoomCode(audioExportMatch[1]);
        const wavBuf = await readRawBody(req);
        if (!wavBuf || wavBuf.length < 44 || wavBuf.toString('ascii', 0, 4) !== 'RIFF') {
          return sendJson(res, 400, { error: '無效的 WAV 音訊資料' });
        }
        let mp4Buffer;
        try {
          mp4Buffer = await convertWavBufferToMp4(wavBuf);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            return sendJson(res, 503, {
              error: '伺服器尚未安裝 MP4 轉檔元件（ffmpeg）'
            });
          }
          throw err;
        }
        queueSessionMp4Upload(code, mp4Buffer);
        const session = getSession(code);
        const safeTitle = (session?.title || 'medlecture')
          .replace(/[\\/:*?"<>|]+/g, '_')
          .trim()
          .slice(0, 48);
        const filename = `${safeTitle || 'medlecture'}_${code}.mp4`;
        res.writeHead(200, {
          'Content-Type': 'audio/mp4',
          'Content-Length': mp4Buffer.length,
          'Content-Disposition': `attachment; filename="medlecture_${code}.mp4"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Cache-Control': 'no-store'
        });
        res.end(mp4Buffer);
        return;
      }

      // Upload captured conference Slide image
      const slideUploadMatch = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/slides$/.exec(pathname);
      if (slideUploadMatch && req.method === 'POST') {
        const code = normalizeRoomCode(slideUploadMatch[1]);
        const session = getOrCreateSession(code);
        const body = await readJsonBody(req);
        if (!body.slideId || !body.base64Image) {
          return sendJson(res, 400, { error: 'Missing slideId or base64Image' });
        }

        const mimeType = body.mimeType || 'image/jpeg';
        const imageUrl = saveSlideImage(code, body.slideId, body.base64Image, mimeType);
        const slide = upsertById(
          session.slides,
          {
            id: body.slideId,
            timestampMs: body.timestampMs ?? session.elapsedMs ?? 0,
            imageUrl,
            mimeType,
            title: body.title || '演講投影片擷取',
            keyPoints: body.keyPoints || [],
            extractedTerms: body.extractedTerms || [],
            analyzing: Boolean(body.needsAi),
            authorDevice: body.deviceLabel || '相機裝置',
            createdAt: new Date().toISOString()
          },
          'timestampMs'
        );
        persistSession(code);

        wsHub.broadcastToRoom(code, {
          type: 'SLIDE_UPSERT',
          slide
        });

        let delegated = false;
        if (body.delegateToPeerAi) {
          const worker = wsHub.pickAiWorker(code);
          if (worker) {
            delegated = true;
            wsHub.send(worker, {
              type: 'DELEGATE_SLIDE_AI',
              slideId: slide.id,
              imageUrl,
              mimeType,
              timestampMs: slide.timestampMs
            });
          }
        }

        return sendJson(res, 200, { slide, imageUrl, delegated });
      }

      // Serve Slide image (auto-restores from GitHub cloud branch if Render restarted)
      const slideGetMatch = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/slides\/([a-zA-Z0-9_.-]+)$/.exec(pathname);
      if (slideGetMatch && req.method === 'GET') {
        const filePath = await ensureSlideFilePath(slideGetMatch[1], slideGetMatch[2]);
        if (!filePath) return sendJson(res, 404, { error: 'Slide not found' });
        const ext = path.extname(filePath).toLowerCase();
        return serveFileWithRanges(req, res, filePath, MIME_TYPES[ext] || 'image/jpeg');
      }

      // Static files from public/
      let relPath = pathname === '/' ? '/index.html' : pathname;
      relPath = path.posix.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPublicPath = path.join(PUBLIC_DIR, relPath);
      if (!fullPublicPath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      if (fs.existsSync(fullPublicPath) && fs.statSync(fullPublicPath).isFile()) {
        const ext = path.extname(fullPublicPath).toLowerCase();
        return serveFileWithRanges(
          req,
          res,
          fullPublicPath,
          MIME_TYPES[ext] || 'application/octet-stream'
        );
      }

      const indexHtml = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(indexHtml)) {
        return serveFileWithRanges(req, res, indexHtml, 'text/html; charset=utf-8');
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      console.error('Server request error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal Server Error' });
      }
    }
  });

  server.on('upgrade', (req, socket) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.pathname === '/ws') {
      wsHub.handleUpgrade(req, socket);
    } else if (parsedUrl.pathname === '/ws/live') {
      handleLiveProxyUpgrade(req, socket, getServerGeminiKey());
    } else {
      socket.destroy();
    }
  });

  return { server, wsHub };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const PORT = Number(process.env.PORT) || 3210;
  initSessionCloudSync()
    .then(({ restored, enabled }) => {
      if (enabled) {
        console.log(`GitHub Cloud Sync enabled (restored ${restored} historical session(s)).`);
      }
    })
    .finally(() => {
      const { server } = createAppServer();
      server.listen(PORT, '0.0.0.0', () => {
        console.log(`MedLecture Copilot running on http://localhost:${PORT}`);
        if (getServerGeminiKey()) {
          console.log('Server GEMINI_API_KEY detected (.env / environment) — ready for zero-config Mac & iPhone sync.');
        }
      });
    });
}
