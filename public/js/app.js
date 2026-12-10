import {
  MEDICAL_SPECIALTIES,
  getSpecialtyById,
  DEMO_LECTURE_META,
  DEMO_SEGMENTS,
  createDemoSpeechWavBase64,
  createDemoSlideDataUrl
} from './specialties.js';
import {
  DEFAULT_GEMINI_MODEL,
  normalizeGeminiModel,
  isGeminiQuotaError,
  describeGeminiQuotaError,
  verifyGeminiKey,
  extractAbstractKeywords,
  transcribeAndTranslateChunk,
  translateTranscriptWithGemma,
  analyzeSlideWithGemini,
  generateLectureSummary
} from './geminiClient.js';
import { GeminiLiveTranscribeClient } from './liveTranscribeClient.js';
import { LectureAudioEngine, getLocalAudioBlob } from './audioEngine.js';
import { RoomSyncClient, compressImageToDataUrl, urlToBase64 } from './syncClient.js';
import { renderQrSvg } from './qrcode.js';
import {
  formatTimestamp,
  formatWallClock,
  formatShortDateTime,
  formatFullDateTime,
  formatSessionTimeMeta,
  buildMarkdownReport,
  downloadTextFile,
  exportWordDocument
} from './exporter.js';
import { icon, hydrateIcons } from './icons.js';

const STORAGE_KEYS = {
  apiKey: 'medlecture_gemini_api_key',
  model: 'medlecture_gemini_model',
  transcriptionMode: 'medlecture_transcription_mode',
  sourceLang: 'medlecture_source_lang',
  roomCode: 'medlecture_last_room',
  deviceLabel: 'medlecture_device_label',
  theme: 'medlecture_theme_v2'
};

const state = {
  apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || '',
  hasServerGeminiKey: false,
  model: normalizeGeminiModel(localStorage.getItem(STORAGE_KEYS.model) || DEFAULT_GEMINI_MODEL),
  transcriptionMode:
    localStorage.getItem(STORAGE_KEYS.transcriptionMode) === 'live' ? 'live' : 'standard',
  sourceLang: localStorage.getItem(STORAGE_KEYS.sourceLang) || 'auto',
  deviceLabel: '',
  viewMode: 'desktop',
  theme: localStorage.getItem(STORAGE_KEYS.theme) || 'light',
  filter: 'all',
  showEnglish: true,
  autoScroll: true,
  playingSegmentId: null,
  activeEditSegmentId: null,
  editDraft: null,
  activeNoteSegmentId: null,
  noteDraft: null,
  noteLockedMs: null,
  demoRunning: false,
  quotaAlertShown: false,
  lastQuotaError: null,
  lastMissingAudioError: null,
  peers: [],
  session: {
    roomCode: '',
    displayCode: '---',
    title: '未命名醫學演講場次',
    speaker: '',
    specialty: 'nephrology',
    abstractText: '',
    keywords: [...MEDICAL_SPECIALTIES[0].keywords],
    slideExtractedTerms: [],
    elapsedMs: 0,
    isRecording: false,
    activeMicDevice: null,
    segments: [],
    notes: [],
    slides: [],
    summary: null
  }
};

// DOM References
const el = (id) => document.getElementById(id);

function showToast(message, durationMs = 3400) {
  const stack = el('toastStack');
  if (!stack) return;
  const item = document.createElement('div');
  item.className = 'toast-msg';
  item.textContent = message;
  stack.appendChild(item);
  setTimeout(() => {
    item.remove();
  }, durationMs);
}

function showConfirmDialog({
  title = '確認操作',
  message = '',
  confirmText = '確認',
  danger = true,
  externalLink = null
} = {}) {
  const backdrop = el('confirmModalBackdrop');
  if (!backdrop) return Promise.resolve(window.confirm(message));

  el('confirmModalTitleText').textContent = title;
  el('confirmModalMessage').textContent = message;
  const okBtn = el('btnConfirmOk');
  const cancelBtn = el('btnConfirmCancel');
  const closeBtn = el('btnCloseConfirmModal');
  const extLinkEl = el('btnConfirmExternalLink');
  okBtn.textContent = confirmText;
  okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
  if (extLinkEl) {
    if (externalLink?.href && externalLink?.text) {
      extLinkEl.href = externalLink.href;
      extLinkEl.innerHTML = `${icon('key', 'icon-sm')}<span>${escapeHtml(externalLink.text)}</span>`;
      extLinkEl.hidden = false;
    } else {
      extLinkEl.hidden = true;
    }
  }
  backdrop.classList.remove('hidden');

  return new Promise((resolve) => {
    const finish = (result) => {
      backdrop.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKey);
      resolve(result);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => {
      if (e.target === backdrop) finish(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') finish(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKey);
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatZhWithTerms(zhText, preservedTerms = []) {
  if (!zhText) return '';
  let safe = escapeHtml(zhText);

  const candidates = Array.from(
    new Set([
      ...(preservedTerms || []),
      ...((state.session.keywords || []).filter((k) => /[A-Za-z]{2,}/.test(k)))
    ])
  )
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length);

  if (candidates.length === 0) return safe;

  const escapedRegexParts = candidates
    .slice(0, 60)
    .map((t) => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  if (!escapedRegexParts.length) return safe;
  const pattern = new RegExp(`(?<![A-Za-z0-9-])(${escapedRegexParts.join('|')})(?![A-Za-z0-9-])`, 'g');
  return safe.replace(pattern, '<span class="med-term">$1</span>');
}

function getEffectiveElapsedMs() {
  if (audioEngine.isRecording) {
    return audioEngine.getCurrentElapsedMs();
  }
  return state.session.elapsedMs || 0;
}

function findNearestSegmentId(timestampMs) {
  const segs = state.session.segments || [];
  if (!segs.length) return null;
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    if (timestampMs >= s.startTimeMs - 1500 && timestampMs <= (s.endTimeMs || s.startTimeMs) + 12000) {
      return s.id;
    }
  }
  return segs[segs.length - 1]?.id || null;
}

function hasDirectGemini() {
  return Boolean(state.apiKey || state.hasServerGeminiKey);
}

function peerHasApiKey() {
  return state.peers.some((p) => p.hasApiKey);
}

// Initialize Audio Engine
const audioEngine = new LectureAudioEngine({
  onLevel(level, elapsedMs) {
    state.session.elapsedMs = elapsedMs;
    updateClockUi(elapsedMs, true, level);
    if (state.noteLockedMs === null) {
      el('lockedTimeBadge').textContent = `@${formatTimestamp(elapsedMs)}`;
    }
    const now = Date.now();
    if (!audioEngine._lastTickSent || now - audioEngine._lastTickSent > 900) {
      audioEngine._lastTickSent = now;
      syncClient.send({
        type: 'CLOCK_TICK',
        elapsedMs,
        isRecording: true,
        level
      });
    }
  },
  onPcmChunk(pcm16) {
    if (liveTranscribeClient.active) {
      liveTranscribeClient.sendPcm16(pcm16);
    }
  },
  onInterim(text, elapsedMs) {
    renderInterimBar(text);
    syncClient.send({
      type: 'LIVE_INTERIM',
      text,
      elapsedMs
    });
  },
  async onUtteranceChunk({ segmentId, startTimeMs, endTimeMs, base64Wav, draftHint }) {
    await handleRecordedUtterance({
      segmentId,
      startTimeMs,
      endTimeMs,
      base64Wav,
      draftHint
    });
  },
  onStop(finalElapsedMs) {
    liveTranscribeClient.stop();
    if (state.handoffStopInProgress) {
      state.handoffStopInProgress = false;
      state.session.elapsedMs = Math.max(state.session.elapsedMs || 0, finalElapsedMs);
      updateRecordingControlsUi();
      renderInterimBar('');
      return;
    }
    const endedAt = new Date().toISOString();
    state.session.isRecording = false;
    state.session.activeMicDevice = null;
    state.session.elapsedMs = finalElapsedMs;
    state.session.endedAt = endedAt;
    updateRecordingControlsUi();
    renderSessionMetaInputs();
    renderInterimBar('');
    syncClient.send({
      type: 'SESSION_META_UPDATE',
      patch: {
        isRecording: false,
        activeMicDevice: null,
        elapsedMs: finalElapsedMs,
        endedAt
      }
    });
  },
  onError(err) {
    liveTranscribeClient.stop();
    showToast(`收音錯誤：${err.message || err}`);
    updateRecordingControlsUi();
  }
});

// Initialize Live API Streaming Transcription Client (gemini-3.5-transcribe-live)
const liveTranscribeClient = new GeminiLiveTranscribeClient({
  onInterim(text) {
    renderInterimBar(text);
    syncClient.send({
      type: 'LIVE_INTERIM',
      text,
      elapsedMs: getEffectiveElapsedMs()
    });
  },
  async onFinalTranscript(transcriptText) {
    await handleLiveFinalTranscript(transcriptText);
  },
  onStatus(status) {
    if (!audioEngine.isRecording) return;
    if (status === 'connecting') {
      renderInterimBar('Live 無限串流模式連線中...');
    } else if (status === 'connected') {
      renderInterimBar('Live 無限即時聽寫已就緒（講者開口即逐字顯現，停頓自動交由 Gemma 4 繁中翻譯）');
    } else if (status === 'reconnecting') {
      renderInterimBar('Live 串流重新連線中（原音持續緩衝保存中）...');
    }
  },
  onError(err) {
    console.warn('[LiveTranscribe] Falling back to standard mode:', err);
    if (audioEngine.isRecording) {
      audioEngine.setLiveMode(false);
      showToast(
        `Live 串流連線中斷（${err?.message || '網路異常'}），已自動切換回「標準分段模式」繼續錄音`,
        5200
      );
    }
  }
});

// Initialize Sync Client
const syncClient = new RoomSyncClient({
  onConnectionChange(online) {
    const dot = el('syncStatusDot');
    if (dot) dot.classList.toggle('online', online);
    updatePeersUi();
  },
  async onEvent(msg) {
    switch (msg.type) {
      case 'SESSION_STATE': {
        if (typeof msg.hasServerGeminiKey === 'boolean') {
          state.hasServerGeminiKey = msg.hasServerGeminiKey;
        }
        if (msg.session) {
          state.session = msg.session;
          localStorage.setItem(STORAGE_KEYS.roomCode, state.session.roomCode);
          audioEngine.setBaseElapsedMs(state.session.elapsedMs || 0);
          syncUrlQueryRoom(state.session.roomCode);
          renderAll();
          if (el('railPaneSessions')?.classList.contains('active')) {
            loadRecentSessionsList();
          }
        }
        if (msg.peers) {
          state.peers = msg.peers;
          updatePeersUi();
        }
        break;
      }

      case 'PEERS_UPDATE': {
        state.peers = msg.peers || [];
        updatePeersUi();
        break;
      }

      case 'SESSION_META_UPDATE': {
        Object.assign(state.session, msg.patch || {});
        if (!audioEngine.isRecording && typeof msg.patch?.elapsedMs === 'number') {
          audioEngine.setBaseElapsedMs(msg.patch.elapsedMs);
        }
        renderSessionMetaInputs();
        renderKeywordCloud();
        updateRecordingControlsUi();
        break;
      }

      case 'CLOCK_TICK': {
        if (!audioEngine.isRecording) {
          state.session.elapsedMs = msg.elapsedMs ?? state.session.elapsedMs;
          state.session.isRecording = Boolean(msg.isRecording);
          updateClockUi(state.session.elapsedMs, state.session.isRecording, msg.level || 0);
          if (state.noteLockedMs === null) {
            el('lockedTimeBadge').textContent = `@${formatTimestamp(state.session.elapsedMs)}`;
          }
        }
        break;
      }

      case 'LIVE_INTERIM': {
        if (!audioEngine.isRecording) {
          renderInterimBar(msg.text ? `[${msg.deviceLabel}] ${msg.text}` : '');
        }
        break;
      }

      case 'SEGMENT_UPSERT': {
        if (msg.segment) {
          const isExisting = state.session.segments.some((s) => s.id === msg.segment.id);
          upsertLocalList(state.session.segments, msg.segment, 'startTimeMs');
          if (Array.isArray(msg.keywords)) {
            state.session.keywords = msg.keywords;
            renderKeywordCloud();
          }
          renderTimeline({ scrollToBottom: !isExisting && !state.batchRetranslating });
          renderCompanionFeed();
        }
        break;
      }

      case 'SEGMENT_DELETE': {
        state.session.segments = state.session.segments.filter((s) => s.id !== msg.segmentId);
        renderTimeline();
        renderCompanionFeed();
        break;
      }

      case 'NOTE_UPSERT': {
        if (msg.note) {
          const isExisting = state.session.notes.some((n) => n.id === msg.note.id);
          upsertLocalList(state.session.notes, msg.note, 'timestampMs');
          renderTimeline({ scrollToBottom: !isExisting && !msg.note.segmentId });
          renderCompanionFeed();
        }
        break;
      }

      case 'NOTE_DELETE': {
        state.session.notes = state.session.notes.filter((n) => n.id !== msg.noteId);
        renderTimeline();
        break;
      }

      case 'SLIDE_UPSERT': {
        if (msg.slide) {
          const isExisting = state.session.slides.some((s) => s.id === msg.slide.id);
          upsertLocalList(state.session.slides, msg.slide, 'timestampMs');
          if (Array.isArray(msg.slideExtractedTerms)) {
            state.session.slideExtractedTerms = msg.slideExtractedTerms;
          }
          if (Array.isArray(msg.keywords)) {
            state.session.keywords = msg.keywords;
            renderKeywordCloud();
          }
          renderTimeline({ scrollToBottom: !isExisting });
          renderCompanionFeed();
        }
        break;
      }

      case 'SLIDE_DELETE': {
        state.session.slides = state.session.slides.filter((s) => s.id !== msg.slideId);
        renderTimeline();
        break;
      }

      case 'STOP_RECORDING_REQUESTED': {
        const nextDev = msg.newActiveDevice || '另一台裝置';
        if (audioEngine.isRecording) {
          state.handoffStopInProgress = true;
          await audioEngine.stop();
          state.session.isRecording = true;
          state.session.activeMicDevice = nextDev;
          updateRecordingControlsUi();
          showToast(`已由「${nextDev}」無縫接手收音，本機已自動停止錄音`, 4500);
        } else {
          state.session.isRecording = true;
          state.session.activeMicDevice = nextDev;
          updateRecordingControlsUi();
        }
        break;
      }

      case 'SUMMARY_UPDATE': {
        state.session.summary = msg.summary;
        renderSummaryPane();
        showToast('會後結構化總結已更新');
        break;
      }

      case 'SHARED_API_KEY': {
        if (msg.apiKey) {
          state.apiKey = msg.apiKey;
          state.model = normalizeGeminiModel(msg.model || state.model);
          localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
          localStorage.setItem(STORAGE_KEYS.model, state.model);
          updateApiKeyBadge();
          syncClient.updatePeerMeta({ hasApiKey: true });
          showToast(`已接收來自「${msg.fromDevice}」同步的 Gemini 金鑰`);
        }
        break;
      }

      case 'DELEGATE_AUDIO_AI': {
        if (hasDirectGemini() && msg.audioUrl && msg.segmentId) {
          runDelegatedAudioTranscription(msg);
        }
        break;
      }

      case 'DELEGATE_SLIDE_AI': {
        if (hasDirectGemini() && msg.imageUrl && msg.slideId) {
          runDelegatedSlideVision(msg);
        }
        break;
      }

      default:
        break;
    }
  }
});

function upsertLocalList(arr, item, sortKey) {
  const idx = arr.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    arr[idx] = { ...arr[idx], ...item };
  } else {
    arr.push(item);
  }
  if (sortKey) {
    arr.sort((a, b) => (a[sortKey] ?? 0) - (b[sortKey] ?? 0));
  }
}

function syncUrlQueryRoom(roomCode) {
  if (!roomCode) return;
  const url = new URL(window.location.href);
  url.searchParams.set('room', roomCode);
  if (state.viewMode === 'companion') {
    url.searchParams.set('view', 'companion');
  } else {
    url.searchParams.delete('view');
  }
  window.history.replaceState({}, '', url.toString());
}

async function handleRecordedUtterance({
  segmentId,
  startTimeMs,
  endTimeMs,
  base64Wav,
  draftHint
}) {
  const hasLocalKey = hasDirectGemini();
  const canDelegate = !hasLocalKey && peerHasApiKey();

  try {
    const uploadRes = await fetch(`/api/sessions/${state.session.roomCode}/audio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segmentId,
        startTimeMs,
        endTimeMs,
        base64Audio: base64Wav,
        englishDraft: draftHint || '（正在由 Gemini 多模態音訊解析原音...）',
        zhTw: hasLocalKey || canDelegate
          ? 'Gemini 正在聆聽大師原音並翻譯為台灣醫界繁體中文...'
          : '尚未設定 Gemini API Key（原音已安全保存，設定金鑰後可點擊「重試轉譯」）',
        needsAi: hasLocalKey || canDelegate,
        delegateToPeerAi: canDelegate,
        deviceLabel: state.deviceLabel
      })
    });
    const uploadData = await uploadRes.json();

    if (hasLocalKey) {
      await executeLocalAudioGemini({
        segmentId,
        startTimeMs,
        endTimeMs,
        base64Wav,
        audioUrl: uploadData.audioUrl,
        draftHint
      });
    }
  } catch (err) {
    showToast(`音訊段落處理失敗：${err.message}`);
  }
}

async function handleLiveFinalTranscript(transcriptText) {
  const cleanText = String(transcriptText || '').trim();
  if (!cleanText) return;

  const targetRoomCode = state.session.roomCode;
  const extracted = audioEngine.extractCurrentChunkWav();
  const { segmentId, startTimeMs, endTimeMs, base64Wav } = extracted;
  let audioUrl = null;

  try {
    if (base64Wav) {
      const uploadRes = await fetch(`/api/sessions/${targetRoomCode}/audio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          segmentId,
          startTimeMs,
          endTimeMs,
          base64Audio: base64Wav,
          englishDraft: cleanText,
          zhTw: 'Gemma 4 正在翻譯為台灣醫界繁體中文...',
          needsAi: false,
          delegateToPeerAi: false,
          deviceLabel: state.deviceLabel
        })
      });
      const uploadData = await uploadRes.json().catch(() => ({}));
      audioUrl = uploadData.audioUrl || null;
    } else {
      syncClient.send({
        type: 'SEGMENT_UPSERT',
        roomCode: targetRoomCode,
        segment: {
          id: segmentId,
          startTimeMs,
          endTimeMs,
          english: cleanText,
          zhTw: 'Gemma 4 正在翻譯為台灣醫界繁體中文...',
          preservedTerms: [],
          hasAudio: false,
          pendingAi: true,
          deviceLabel: state.deviceLabel
        }
      });
    }

    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return;
    }

    const recentSegments = (state.session.segments || [])
      .filter((s) => !s.pendingAi && s.id !== segmentId)
      .slice(-3);

    const result = await translateTranscriptWithGemma({
      apiKey: state.apiKey,
      useServerProxy: state.hasServerGeminiKey && !state.apiKey,
      model: state.model,
      transcriptText: cleanText,
      sourceLangMode: state.sourceLang || 'auto',
      lectureMeta: state.session,
      recentSegments
    });

    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return;
    }

    if (!result.isSpeech && !result.english?.trim() && !result.zhTw?.trim()) {
      syncClient.send({ type: 'SEGMENT_DELETE', roomCode: targetRoomCode, segmentId });
      return;
    }

    const existing = state.session.segments.find((s) => s.id === segmentId) || {};
    syncClient.send({
      type: 'SEGMENT_UPSERT',
      roomCode: targetRoomCode,
      segment: {
        ...existing,
        id: segmentId,
        startTimeMs,
        endTimeMs,
        english: result.english || cleanText,
        zhTw: result.zhTw || cleanText,
        preservedTerms: result.preservedTerms || [],
        hasAudio: Boolean(base64Wav || existing.hasAudio),
        audioUrl: audioUrl || existing.audioUrl,
        modelUsed: result.usedModel ? `live + ${result.usedModel}` : 'live',
        pendingAi: false
      },
      newKeywords: result.newKeywords || []
    });
  } catch (err) {
    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return;
    }
    const isQuota = isGeminiQuotaError(err);
    if (isQuota) {
      state.lastQuotaError = err;
    }
    const existing = state.session.segments.find((s) => s.id === segmentId) || {};
    syncClient.send({
      type: 'SEGMENT_UPSERT',
      roomCode: targetRoomCode,
      segment: {
        ...existing,
        id: segmentId,
        startTimeMs,
        endTimeMs,
        english: cleanText,
        zhTw: isQuota
          ? `翻譯 API 已達額度上限（${err.message}）— 聽寫原文與原音皆已保存，可事後點擊重譯`
          : `繁中翻譯失敗（${err.message}）— 聽寫原文與原音已保存，可點擊「重試轉譯」`,
        hasAudio: Boolean(base64Wav || existing.hasAudio),
        audioUrl: audioUrl || existing.audioUrl,
        pendingAi: false
      }
    });
    if (isQuota && !state.batchRetranslating && !state.quotaAlertShown) {
      state.quotaAlertShown = true;
      showQuotaLimitAlert({ context: 'recording', err });
    }
  }
}

async function showQuotaLimitAlert({ context = 'recording', okCount = 0, remainingCount = 0, err = null } = {}) {
  const info = describeGeminiQuotaError(err);
  const headerLine = `觸發上限：${info.limitLabel}（目前模型：${state.model}）`;
  let bodyLine = '';
  if (context === 'batch') {
    bodyLine = `已自動停止「全部重譯」（已完成 ${okCount} 項 ｜ 尚餘 ${remainingCount} 項，原音皆已安全保存）。`;
  } else if (context === 'single') {
    bodyLine = '無法完成此項轉譯（原音已安全保存）。';
  } else {
    bodyLine = '別擔心，您的麥克風仍會持續正常錄音並保存所有原音！會後可點擊「全部重譯」一次補齊。';
  }

  const lines = [headerLine, '', bodyLine, info.retryHint];
  if (info.rawSummary) {
    lines.push('', `Google 回傳訊息：${info.rawSummary}`);
  }

  const goSettings = await showConfirmDialog({
    title: `Gemini ${info.limitLabel}`,
    message: lines.join('\n'),
    confirmText: '前往設定',
    danger: false,
    externalLink: {
      text: '前往 AI Studio 金鑰頁',
      href: 'https://aistudio.google.com/apikey'
    }
  });
  if (goSettings) {
    openSettingsModal();
  }
}

async function executeLocalAudioGemini({
  segmentId,
  startTimeMs,
  endTimeMs,
  base64Wav,
  audioUrl,
  draftHint,
  roomCode = state.session.roomCode,
  isManualSingle = false
}) {
  const targetRoomCode = roomCode || state.session.roomCode;
  try {
    const recentSegments = (state.session.segments || [])
      .filter((s) => !s.pendingAi && s.id !== segmentId)
      .slice(-3);

    const result = await transcribeAndTranslateChunk({
      apiKey: state.apiKey,
      useServerProxy: state.hasServerGeminiKey && !state.apiKey,
      model: state.model,
      base64Wav,
      mimeType: 'audio/wav',
      sourceLangMode: state.sourceLang || 'auto',
      lectureMeta: state.session,
      recentSegments,
      draftHint
    });

    // Guard: if user switched sessions while Gemini was running, do NOT leak into new room
    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return false;
    }

    if (!result.isSpeech || (!result.english?.trim() && !result.zhTw?.trim())) {
      syncClient.send({ type: 'SEGMENT_DELETE', roomCode: targetRoomCode, segmentId });
      return true;
    }

    const existing = state.session.segments.find((s) => s.id === segmentId) || {};
    const finalSeg = {
      ...existing,
      id: segmentId,
      startTimeMs,
      endTimeMs,
      english: result.english,
      zhTw: result.zhTw,
      preservedTerms: result.preservedTerms || [],
      hasAudio: true,
      audioUrl: audioUrl || existing.audioUrl,
      modelUsed: result.usedModel || state.model,
      pendingAi: false
    };

    syncClient.send({
      type: 'SEGMENT_UPSERT',
      roomCode: targetRoomCode,
      segment: finalSeg,
      newKeywords: result.newKeywords || []
    });
    return true;
  } catch (err) {
    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return false;
    }
    const isQuota = isGeminiQuotaError(err);
    if (isQuota) {
      state.lastQuotaError = err;
    }
    const existing = state.session.segments.find((s) => s.id === segmentId) || {};
    syncClient.send({
      type: 'SEGMENT_UPSERT',
      roomCode: targetRoomCode,
      segment: {
        ...existing,
        id: segmentId,
        startTimeMs,
        endTimeMs,
        zhTw: isQuota
          ? `Gemini API 已達額度上限（${err.message}）— 原音已保存，更換金鑰或額度重置後可重試`
          : `Gemini 轉譯失敗（${err.message}）— 原音已保存，可點擊「重試轉譯」`,
        pendingAi: false
      }
    });
    if (isQuota && !state.batchRetranslating) {
      if (isManualSingle) {
        showQuotaLimitAlert({ context: 'single', err });
      } else if (!state.quotaAlertShown) {
        state.quotaAlertShown = true;
        showQuotaLimitAlert({ context: 'recording', err });
      }
    }
    return false;
  }
}

async function runDelegatedAudioTranscription({
  segmentId,
  audioUrl,
  startTimeMs,
  endTimeMs,
  englishDraft
}) {
  try {
    const { base64 } = await urlToBase64(audioUrl);
    await executeLocalAudioGemini({
      segmentId,
      startTimeMs,
      endTimeMs,
      base64Wav: base64,
      audioUrl,
      draftHint: englishDraft
    });
  } catch (err) {
    console.error('Delegated audio AI error:', err);
  }
}

async function showMissingAudioAlert({
  context = 'batch',
  deviceLabel = '',
  okCount = 0,
  remainingCount = 0
} = {}) {
  const sourceDevice = deviceLabel ? `「${deviceLabel}」` : '當初錄音的那台裝置（例如 iPhone）';
  const lines = [
    `本機與雲端伺服器皆找不到此場次的原音檔（此段原音由 ${sourceDevice} 錄製）。`,
    '',
    context === 'batch'
      ? `已立即停止「全部重譯」（已完成 ${okCount} 項 ｜ 尚餘 ${remainingCount} 項），避免繼續空跑。`
      : '無法在目前裝置重新轉譯此段落。',
    '',
    '建議處理方式：',
    `1. 請回到 ${sourceDevice} 開啟此場次，直接點擊「全部重譯」。`,
    `2. 或於 ${sourceDevice} 點擊「匯出錄音檔（.mp4）」，系統會自動將本機保存的原音補備份至雲端，之後 iPad 也能直接重譯與回放。`
  ];
  await showConfirmDialog({
    title: '此裝置與雲端皆找不到錄音原音檔',
    message: lines.join('\n'),
    confirmText: '我知道了',
    danger: false
  });
}

async function retranslateSegment(segment, { silent = false } = {}) {
  if (!hasDirectGemini()) {
    if (!silent) {
      openSettingsModal();
      showToast('請先填入 Google Gemini API Key');
    }
    return false;
  }
  const sourceRoomCode = state.session.roomCode;
  try {
    if (!silent) {
      showToast(`正在重新以 Gemini 聆聽 [${formatTimestamp(segment.startTimeMs)}] 原音...`);
    }
    let base64Wav = null;
    const localBlob = await getLocalAudioBlob(segment.id);
    if (localBlob) {
      base64Wav = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(',')[1]);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(localBlob);
      });
    } else if (segment.audioUrl) {
      const res = await urlToBase64(segment.audioUrl);
      base64Wav = res.base64;
    }
    if (state.session.roomCode !== sourceRoomCode) {
      return false;
    }
    if (!base64Wav) {
      state.lastMissingAudioError = {
        segmentId: segment.id,
        deviceLabel: segment.deviceLabel || ''
      };
      if (!silent) {
        showMissingAudioAlert({ context: 'single', deviceLabel: segment.deviceLabel || '' });
      }
      return false;
    }
    return await executeLocalAudioGemini({
      segmentId: segment.id,
      startTimeMs: segment.startTimeMs,
      endTimeMs: segment.endTimeMs,
      base64Wav,
      audioUrl: segment.audioUrl,
      draftHint: segment.english,
      roomCode: sourceRoomCode,
      isManualSingle: !silent
    });
  } catch (err) {
    const msg = String(err?.message || '');
    const isMissingAudio = /\b404\b|not found|找不到/i.test(msg);
    if (isMissingAudio) {
      state.lastMissingAudioError = {
        segmentId: segment.id,
        deviceLabel: segment.deviceLabel || ''
      };
    }
    if (!silent) {
      if (isMissingAudio) {
        showMissingAudioAlert({ context: 'single', deviceLabel: segment.deviceLabel || '' });
      } else {
        showToast(`重新轉譯失敗：${msg}`);
      }
    }
    return false;
  }
}

async function retranslateAllSegments() {
  const btn = el('btnRetranslateAll');
  if (state.batchRetranslating) {
    state.batchRetranslateAbort = true;
    showToast('正在停止批次重新轉譯...');
    return;
  }

  if (!hasDirectGemini()) {
    openSettingsModal();
    showToast('請先填入 Google Gemini API Key');
    return;
  }

  const audioSegs = [...(state.session.segments || [])]
    .filter((s) => s.hasAudio || s.audioUrl)
    .sort((a, b) => (a.startTimeMs ?? 0) - (b.startTimeMs ?? 0));

  const validSlides = [...(state.session.slides || [])]
    .filter((sl) => Boolean(sl.imageUrl))
    .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));

  if (!audioSegs.length && !validSlides.length) {
    showToast('本場次尚無可重新轉譯的原音段落或投影片');
    return;
  }

  const failedSegs = audioSegs.filter(
    (s) =>
      s.pendingAi ||
      /轉譯失敗|尚未設定 Gemini API Key|正在聆聽大師原音/.test(s.zhTw || '')
  );

  const failedSlides = validSlides.filter(
    (sl) =>
      sl.analyzing ||
      !sl.keyPoints?.length ||
      sl.keyPoints.some((p) => /圖片解析未完成/.test(p || ''))
  );

  const failedItems = [
    ...failedSegs.map((seg) => ({ kind: 'segment', ts: seg.startTimeMs ?? 0, seg })),
    ...failedSlides.map((slide) => ({ kind: 'slide', ts: slide.timestampMs ?? 0, slide }))
  ].sort((a, b) => a.ts - b.ts);

  const allItems = [
    ...audioSegs.map((seg) => ({ kind: 'segment', ts: seg.startTimeMs ?? 0, seg })),
    ...validSlides.map((slide) => ({ kind: 'slide', ts: slide.timestampMs ?? 0, slide }))
  ].sort((a, b) => a.ts - b.ts);

  const targets = failedItems.length > 0 ? failedItems : allItems;
  const promptMsg =
    failedItems.length > 0
      ? `偵測到 ${failedSegs.length} 個失敗段落、${failedSlides.length} 張未完成投影片（共 ${failedItems.length} 項）。\n\n是否依序使用目前模型（${state.model}）批次重新轉譯？`
      : `本場次共有 ${audioSegs.length} 個原音段落、${validSlides.length} 張投影片。\n\n確定要全部使用目前模型（${state.model}）與最新醫學詞庫重新轉譯嗎？`;

  if (!window.confirm(promptMsg)) return;

  const sourceRoomCode = state.session.roomCode;
  state.batchRetranslating = true;
  state.batchRetranslateAbort = false;
  state.lastQuotaError = null;
  state.lastMissingAudioError = null;
  const origHtml = btn ? btn.innerHTML : '';

  let okCount = 0;
  let failCount = 0;
  let consecutiveMissingAudio = 0;
  let switchedRoom = false;
  let quotaHit = null;
  let missingAudioHit = null;

  try {
    for (let i = 0; i < targets.length; i++) {
      if (state.batchRetranslateAbort || state.session.roomCode !== sourceRoomCode) {
        if (state.session.roomCode !== sourceRoomCode) switchedRoom = true;
        break;
      }
      const item = targets[i];
      if (btn) {
        btn.innerHTML = `${icon('loader', 'icon-sm icon-spin')}<span>重譯中 (${i + 1}/${targets.length}) · 停止</span>`;
      }
      state.lastQuotaError = null;
      state.lastMissingAudioError = null;
      const ok =
        item.kind === 'slide'
          ? await reanalyzeSlide(item.slide, { silent: true })
          : await retranslateSegment(item.seg, { silent: true });
      if (state.session.roomCode !== sourceRoomCode) {
        switchedRoom = true;
        break;
      }
      if (ok) {
        okCount++;
        consecutiveMissingAudio = 0;
      } else {
        failCount++;
        if (state.lastMissingAudioError) {
          consecutiveMissingAudio++;
          if (consecutiveMissingAudio >= 2 || targets.length === 1) {
            missingAudioHit = state.lastMissingAudioError;
            break;
          }
        } else {
          consecutiveMissingAudio = 0;
        }
      }

      if (state.lastQuotaError) {
        quotaHit = state.lastQuotaError;
        break;
      }

      if (i < targets.length - 1 && !state.batchRetranslateAbort && state.session.roomCode === sourceRoomCode) {
        await new Promise((r) => setTimeout(r, 450));
      }
    }

    if (missingAudioHit) {
      const remainingCount = Math.max(0, targets.length - okCount);
      showMissingAudioAlert({
        context: 'batch',
        deviceLabel: missingAudioHit.deviceLabel,
        okCount,
        remainingCount
      });
    } else if (quotaHit) {
      const remainingCount = Math.max(0, targets.length - okCount);
      showQuotaLimitAlert({ context: 'batch', okCount, remainingCount, err: quotaHit });
    } else if (switchedRoom) {
      showToast(`已切換場次，舊場次批次重譯已自動暫停（已完成 ${okCount} 項，事後切回可接續重譯）`, 4200);
    } else if (state.batchRetranslateAbort) {
      showToast(`已停止批次重譯（已完成 ${okCount} 項，失敗 ${failCount} 項）`);
    } else if (failCount === 0) {
      showToast(`批次重新轉譯完成，共成功 ${okCount} 項`);
    } else {
      showToast(`批次重譯結束：成功 ${okCount} 項，失敗 ${failCount} 項（可確認 API 額度後再試）`, 4800);
    }
  } finally {
    state.batchRetranslating = false;
    state.batchRetranslateAbort = false;
    state.lastQuotaError = null;
    state.lastMissingAudioError = null;
    if (btn) btn.innerHTML = origHtml;
  }
}

// Slide Capture & Vision Analysis
async function handleSlideFileOrBlob(fileOrBlob) {
  if (!fileOrBlob) return;
  const timestampMs = getEffectiveElapsedMs();
  const slideId = `slide_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const hasLocalKey = hasDirectGemini();
  const canDelegate = !hasLocalKey && peerHasApiKey();

  try {
    showToast('正在壓縮並同步演講投影片...');
    const { dataUrl, mimeType } = await compressImageToDataUrl(fileOrBlob, 1440, 0.84);

    const res = await fetch(`/api/sessions/${state.session.roomCode}/slides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slideId,
        timestampMs,
        base64Image: dataUrl,
        mimeType,
        title: hasLocalKey || canDelegate ? 'Gemini 正在解析投影片圖表與數據...' : '已嵌入演講投影片',
        needsAi: hasLocalKey || canDelegate,
        delegateToPeerAi: canDelegate,
        deviceLabel: state.deviceLabel
      })
    });
    const uploaded = await res.json();

    if (hasLocalKey) {
      await executeLocalSlideGemini({
        slideId,
        timestampMs,
        base64Image: dataUrl,
        mimeType,
        imageUrl: uploaded.imageUrl
      });
    } else if (canDelegate) {
      showToast('投影片已同步至筆電，正由筆電代為執行 Gemini 解析');
    } else {
      showToast('投影片已嵌入時間軸（設定 Gemini 金鑰後可解析圖表數據）');
    }
  } catch (err) {
    showToast(`投影片上傳失敗：${err.message}`);
  }
}

async function executeLocalSlideGemini({
  slideId,
  timestampMs,
  base64Image,
  mimeType,
  imageUrl,
  roomCode = state.session.roomCode,
  isManualSingle = false
}) {
  const targetRoomCode = roomCode || state.session.roomCode;
  try {
    const vision = await analyzeSlideWithGemini({
      apiKey: state.apiKey,
      useServerProxy: state.hasServerGeminiKey && !state.apiKey,
      model: state.model,
      base64Image,
      mimeType,
      lectureMeta: state.session
    });

    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return false;
    }

    const updatedSlide = {
      id: slideId,
      timestampMs,
      imageUrl,
      mimeType,
      title: vision.title || '演講投影片重點',
      keyPoints: vision.keyPoints || [],
      extractedTerms: vision.extractedTerms || [],
      analyzing: false,
      modelUsed: vision.usedModel || state.model,
      authorDevice: state.deviceLabel
    };

    syncClient.send({
      type: 'SLIDE_UPSERT',
      roomCode: targetRoomCode,
      slide: updatedSlide,
      extractedTerms: vision.extractedTerms || []
    });

    if (vision.extractedTerms?.length) {
      showToast(`已解析投影片並將 ${vision.extractedTerms.length} 個醫學詞彙補入即時辨識庫`);
    }
    return true;
  } catch (err) {
    if (targetRoomCode && state.session.roomCode !== targetRoomCode) {
      return false;
    }
    const isQuota = isGeminiQuotaError(err);
    if (isQuota) {
      state.lastQuotaError = err;
    }
    syncClient.send({
      type: 'SLIDE_UPSERT',
      roomCode: targetRoomCode,
      slide: {
        id: slideId,
        timestampMs,
        imageUrl,
        mimeType,
        title: '演講投影片（點擊可放大檢視）',
        keyPoints: [
          isQuota
            ? `Gemini API 已達額度上限：${err.message}`
            : `Gemini 圖片解析未完成：${err.message}`
        ],
        analyzing: false
      }
    });
    if (isQuota && !state.batchRetranslating) {
      if (isManualSingle) {
        showQuotaLimitAlert({ context: 'single', err });
      } else if (!state.quotaAlertShown) {
        state.quotaAlertShown = true;
        showQuotaLimitAlert({ context: 'recording', err });
      }
    }
    return false;
  }
}

async function runDelegatedSlideVision({ slideId, imageUrl, mimeType, timestampMs }) {
  try {
    const { base64 } = await urlToBase64(imageUrl);
    await executeLocalSlideGemini({
      slideId,
      timestampMs,
      base64Image: base64,
      mimeType: mimeType || 'image/jpeg',
      imageUrl
    });
  } catch (err) {
    console.error('Delegated slide AI error:', err);
  }
}

async function reanalyzeSlide(slide, { silent = false } = {}) {
  if (!hasDirectGemini()) {
    if (!silent) {
      openSettingsModal();
      showToast('請先填入 Google Gemini API Key');
    }
    return false;
  }
  if (!slide?.imageUrl) {
    if (!silent) showToast('找不到此投影片的圖片檔案');
    return false;
  }
  try {
    if (!silent) {
      showToast(`正在使用 ${state.model} 重新解析 [${formatTimestamp(slide.timestampMs)}] 投影片...`);
    }
    slide.analyzing = true;
    renderTimeline();

    let base64Image = null;
    let mimeType = slide.mimeType || 'image/jpeg';
    if (slide.imageUrl.startsWith('data:')) {
      const m = slide.imageUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (m) {
        mimeType = m[1];
        base64Image = m[2];
      }
    } else {
      const res = await urlToBase64(slide.imageUrl);
      base64Image = res.base64;
      if (res.mimeType) mimeType = res.mimeType;
    }
    if (!base64Image) {
      slide.analyzing = false;
      renderTimeline();
      if (!silent) showToast('無法讀取投影片圖片資料');
      return false;
    }

    return await executeLocalSlideGemini({
      slideId: slide.id,
      timestampMs: slide.timestampMs,
      base64Image,
      mimeType,
      imageUrl: slide.imageUrl,
      isManualSingle: !silent
    });
  } catch (err) {
    slide.analyzing = false;
    renderTimeline();
    if (!silent) showToast(`投影片重新解析失敗：${err.message}`);
    return false;
  }
}

// Pinning Notes (with locked start-of-typing timestamp!)
function addTimestampedNote({ text, tag = 'note', explicitTimestampMs = null, segmentId = undefined }) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return;

  const ts = explicitTimestampMs !== null ? explicitTimestampMs : getEffectiveElapsedMs();
  const linkedSegId = segmentId !== undefined ? segmentId : findNearestSegmentId(ts);

  const note = {
    id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestampMs: ts,
    segmentId: linkedSegId,
    text: cleanText,
    tag,
    authorDevice: state.deviceLabel,
    createdAt: new Date().toISOString()
  };

  upsertLocalList(state.session.notes, note, 'timestampMs');
  syncClient.send({ type: 'NOTE_UPSERT', note });
  renderTimeline();
  renderCompanionFeed();
}

// Rendering Functions
function renderAll() {
  updateApiKeyBadge();
  renderSessionMetaInputs();
  renderKeywordCloud();
  updateClockUi(getEffectiveElapsedMs(), state.session.isRecording, 0);
  updateRecordingControlsUi();
  renderTimeline();
  renderCompanionFeed();
  renderSummaryPane();
  updateSyncModalContent();
}

function updateApiKeyBadge() {
  const badge = el('apiKeyStatusBadge');
  if (!badge) return;
  if (state.apiKey) {
    badge.textContent = 'Gemini 就緒';
  } else if (state.hasServerGeminiKey) {
    badge.textContent = '伺服器金鑰就緒';
  } else if (peerHasApiKey()) {
    badge.textContent = '由配對筆電代算';
  } else {
    badge.textContent = '設定金鑰';
  }
}

function updateClockUi(ms, isRec, level = 0) {
  el('lectureClockText').textContent = formatTimestamp(ms);
  el('clockPill').classList.toggle('is-recording', Boolean(isRec));
  el('levelMeterFill').style.width = `${Math.round(Math.min(1, level) * 100)}%`;
}

function updateRecordingControlsUi() {
  const micBtn = el('btnRecordMic');
  const tabBtn = el('btnRecordTab');
  const flushBtn = el('btnFlushChunk');
  const demoBtn = el('btnRunDemo');

  if (audioEngine.isRecording) {
    micBtn.innerHTML = `${icon('stop')}<span>停止收音</span>`;
    micBtn.className = 'btn btn-danger';
    micBtn.title = '停止目前收音';
    tabBtn.disabled = true;
    flushBtn.hidden = false;
  } else if (state.session.isRecording) {
    const activeDev = state.session.activeMicDevice || '另一台裝置';
    micBtn.innerHTML = `${icon('mic')}<span>接手收音</span>`;
    micBtn.className = 'btn';
    micBtn.title = `目前由「${activeDev}」收音中，點擊可確認並由本機無縫接手收音`;
    tabBtn.disabled = false;
    flushBtn.hidden = true;
  } else {
    micBtn.innerHTML = `${icon('mic')}<span>開始現場收音</span>`;
    micBtn.className = 'btn btn-primary';
    micBtn.title = '開始現場收音';
    tabBtn.disabled = false;
    flushBtn.hidden = true;
  }

  if (demoBtn) {
    const isBusy = state.demoRunning || audioEngine.isRecording || state.session.isRecording;
    demoBtn.disabled = isBusy;
    demoBtn.title =
      audioEngine.isRecording || state.session.isRecording
        ? '錄音進行中已鎖定「實況演練」，避免干擾正式會議'
        : '播放模擬臨床試驗演講，立即體驗雙機同步、原音回放與投影片解析';
  }
}

function renderInterimBar(text) {
  const bar = el('liveInterimBar');
  const span = el('liveInterimText');
  if (!text) {
    bar.classList.add('hidden');
    span.textContent = '';
    return;
  }
  bar.classList.remove('hidden');
  span.innerHTML = `${icon('mic', 'icon-sm')} <span>即時聽寫：${escapeHtml(text)}</span>`;
}

function resolveClientEndedAt(session) {
  if (session?.endedAt) return session.endedAt;
  const segs = Array.isArray(session?.segments) ? session.segments : [];
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i]?.createdAt) return segs[i].createdAt;
  }
  return null;
}

function renderSessionMetaInputs() {
  if (document.activeElement !== el('lectureTitleInput')) {
    el('lectureTitleInput').value = state.session.title || '';
  }
  const timeMetaEl = el('lectureTimeMeta');
  if (timeMetaEl) {
    const { label, tooltip } = formatSessionTimeMeta(
      state.session.createdAt,
      state.session.updatedAt,
      resolveClientEndedAt(state.session)
    );
    timeMetaEl.textContent = label;
    timeMetaEl.title = tooltip;
    timeMetaEl.hidden = !label;
  }
  if (document.activeElement !== el('speakerInput')) {
    el('speakerInput').value = state.session.speaker || '';
  }
  if (document.activeElement !== el('specialtySelect')) {
    el('specialtySelect').value = state.session.specialty || 'nephrology';
  }
  if (document.activeElement !== el('abstractTextarea')) {
    el('abstractTextarea').value = state.session.abstractText || '';
  }
  el('companionRoomCode').textContent = state.session.displayCode || state.session.roomCode || '---';
}

function renderKeywordCloud() {
  const cloud = el('keywordCloud');
  const countLabel = el('keywordCountLabel');
  const keywords = state.session.keywords || [];
  const slideSet = new Set((state.session.slideExtractedTerms || []).map((t) => t.toLowerCase()));

  countLabel.textContent = String(keywords.length);
  cloud.innerHTML = '';

  for (const kw of keywords) {
    const chip = document.createElement('span');
    chip.className = `kw-chip${slideSet.has(kw.toLowerCase()) ? ' from-slide' : ''}`;
    chip.innerHTML = `<span>${escapeHtml(kw)}</span><button type="button" title="移除此詞彙" aria-label="移除 ${escapeHtml(kw)}">×</button>`;
    chip.querySelector('button').addEventListener('click', () => {
      const next = state.session.keywords.filter((k) => k !== kw);
      state.session.keywords = next;
      renderKeywordCloud();
      syncClient.send({
        type: 'SESSION_META_UPDATE',
        patch: { keywords: next }
      });
    });
    cloud.appendChild(chip);
  }
}

function renderTimeline({ scrollToBottom = false } = {}) {
  const stream = el('timelineStream');
  const prevScrollTop = stream.scrollTop;
  stream.classList.toggle('hide-english', !state.showEnglish);

  const segments = state.session.segments || [];
  const slides = state.session.slides || [];
  const notes = state.session.notes || [];

  const linkedSegIds = new Set(segments.map((s) => s.id));
  const orphanNotes = notes.filter((n) => !n.segmentId || !linkedSegIds.has(n.segmentId));

  let items = [];
  for (const seg of segments) {
    const segNotes = notes.filter((n) => n.segmentId === seg.id);
    items.push({ kind: 'segment', ts: seg.startTimeMs, seg, segNotes });
  }
  for (const sl of slides) {
    items.push({ kind: 'slide', ts: sl.timestampMs, slide: sl });
  }
  for (const on of orphanNotes) {
    items.push({ kind: 'note', ts: on.timestampMs, note: on });
  }

  items.sort((a, b) => a.ts - b.ts);

  // Apply filter
  if (state.filter === 'starred') {
    items = items.filter(
      (it) =>
        (it.kind === 'segment' && (it.seg.starred || it.segNotes.some((n) => n.tag === 'pearl'))) ||
        (it.kind === 'note' && it.note.tag === 'pearl')
    );
  } else if (state.filter === 'question') {
    items = items.filter(
      (it) =>
        (it.kind === 'segment' && (it.seg.questionFlag || it.segNotes.some((n) => n.tag === 'question'))) ||
        (it.kind === 'note' && it.note.tag === 'question')
    );
  } else if (state.filter === 'slides') {
    items = items.filter((it) => it.kind === 'slide');
  } else if (state.filter === 'notes') {
    items = items.filter(
      (it) =>
        it.kind === 'note' ||
        (it.kind === 'segment' && it.segNotes.length > 0)
    );
  }

  if (items.length === 0) {
    stream.innerHTML = `
      <div class="empty-state">
        <span class="empty-kicker">Clinical Symposium Copilot</span>
        <h2>準備好開始記錄醫學演講</h2>
        <p>支援「現場禮堂麥克風」、「線上研討會分頁純淨音訊」與「手機拍 Slide × 筆電打筆記雙機同步」。</p>
        <ol class="empty-steps">
          <li>點擊右上角 <strong>設定金鑰</strong> 填入 Google Gemini API Key（或先按下方「實況演練」直接體驗所有功能）。</li>
          <li>在右側 <strong>詞庫預載</strong> 選擇醫學專科或貼上講題摘要，讓藥名與臨床試驗代號辨識更精準。</li>
          <li>需要手機協助拍 Slide 時，點擊上方 <strong>雙機同步</strong> 掃描 QR Code 即可零設定連動。</li>
        </ol>
        <div class="empty-actions">
          <button id="emptyDemoBtn" type="button" class="btn btn-primary">${icon('play', 'icon-sm')}<span>播放臨床試驗演講實況演練</span></button>
          <button id="emptySyncBtn" type="button" class="btn">${icon('phone', 'icon-sm')}<span>開啟雙機掃碼配對</span></button>
          <button id="emptyKeyBtn" type="button" class="btn btn-subtle">${icon('key', 'icon-sm')}<span>設定 Gemini API Key</span></button>
        </div>
      </div>
    `;
    el('emptyDemoBtn')?.addEventListener('click', runDemoLecture);
    el('emptySyncBtn')?.addEventListener('click', openSyncModal);
    el('emptyKeyBtn')?.addEventListener('click', openSettingsModal);
    return;
  }

  stream.innerHTML = '';

  for (const item of items) {
    if (item.kind === 'segment') {
      stream.appendChild(createSegmentCardEl(item.seg, item.segNotes));
    } else if (item.kind === 'slide') {
      stream.appendChild(createSlideCardEl(item.slide));
    } else if (item.kind === 'note') {
      stream.appendChild(createStandaloneNoteEl(item.note));
    }
  }

  const canAutoScroll =
    scrollToBottom &&
    state.autoScroll &&
    !state.batchRetranslating &&
    !state.activeEditSegmentId &&
    !state.activeNoteSegmentId;

  if (canAutoScroll) {
    stream.scrollTop = stream.scrollHeight;
  } else {
    stream.style.scrollBehavior = 'auto';
    stream.scrollTop = prevScrollTop;
    stream.style.scrollBehavior = '';
  }
}

function createSegmentCardEl(seg, segNotes) {
  const article = document.createElement('article');
  article.className = `timeline-item${seg.starred ? ' is-starred' : ''}${seg.questionFlag ? ' is-question' : ''}`;

  const isPlaying = state.playingSegmentId === seg.id;
  const isEditing = state.activeEditSegmentId === seg.id;
  const isNoting = state.activeNoteSegmentId === seg.id;

  const replayLabel = isPlaying
    ? `${icon('volume', 'icon-sm')}<span>播放中</span>`
    : `${icon('play', 'icon-sm')}<span>${formatTimestamp(seg.startTimeMs)}</span>`;

  const notesMarkup = segNotes
    .map((n) => {
      const tagIcon =
        n.tag === 'pearl'
          ? icon('star', 'icon-sm')
          : n.tag === 'question'
          ? icon('question', 'icon-sm')
          : icon('note', 'icon-sm');
      const tagText = n.tag === 'pearl' ? '重點' : n.tag === 'question' ? '待查' : '筆記';
      const noteWall = formatWallClock(n.createdAt, { withSeconds: false });
      return `
        <div class="inline-note-chip tag-${escapeHtml(n.tag || 'note')}" data-note-id="${escapeHtml(n.id)}">
          <div class="note-chip-content">
            <span class="note-tag-badge" title="${escapeHtml(formatFullDateTime(n.createdAt))}">${tagIcon}<span>${tagText} · ${formatTimestamp(n.timestampMs)}${noteWall ? ` · ${noteWall}` : ''}</span></span>
            <span>${escapeHtml(n.text)}</span>
          </div>
          <button type="button" class="icon-flag-btn btn-del-note" data-note-id="${escapeHtml(n.id)}" title="刪除此筆記">${icon('x', 'icon-sm')}</button>
        </div>
      `;
    })
    .join('');

  const segWallClock = formatWallClock(seg.createdAt);
  const segWallTitle = formatFullDateTime(seg.createdAt);

  const draftZh = isEditing ? (state.editDraft?.zhTw ?? seg.zhTw ?? '') : '';
  const draftEn = isEditing ? (state.editDraft?.english ?? seg.english ?? '') : '';
  const draftNoteText = isNoting ? (state.noteDraft?.text ?? '') : '';
  const draftNoteTag = isNoting ? (state.noteDraft?.tag ?? 'note') : 'note';

  const bodyContentHtml = isEditing
    ? `
      <form class="seg-inline-editor">
        <div class="field-group">
          <label class="field-label">繁體中文翻譯</label>
          <textarea class="textarea-input seg-edit-zh" rows="3">${escapeHtml(draftZh)}</textarea>
        </div>
        <div class="field-group">
          <label class="field-label">英文原文</label>
          <textarea class="textarea-input seg-edit-en" rows="2">${escapeHtml(draftEn)}</textarea>
        </div>
        <div class="seg-inline-actions">
          <button type="button" class="btn btn-sm btn-subtle btn-cancel-edit">取消</button>
          <button type="submit" class="btn btn-sm btn-primary">${icon('check', 'icon-sm')}<span>儲存修改</span></button>
        </div>
      </form>
    `
    : `
      <p class="en-transcript">${escapeHtml(seg.english)}</p>
      <p class="zh-translation${seg.pendingAi ? ' is-pending' : ''}">
        ${formatZhWithTerms(seg.zhTw, seg.preservedTerms)}
      </p>
    `;

  const inlineNoteBoxHtml = isNoting
    ? `
      <form class="seg-inline-note-box">
        <div class="seg-inline-note-row">
          <select class="note-tag-select seg-note-tag" aria-label="筆記類型">
            <option value="note"${draftNoteTag === 'note' ? ' selected' : ''}>一般筆記</option>
            <option value="pearl"${draftNoteTag === 'pearl' ? ' selected' : ''}>臨床重點</option>
            <option value="question"${draftNoteTag === 'question' ? ' selected' : ''}>待查問題</option>
          </select>
          <input
            type="text"
            class="quick-note-input seg-note-input"
            value="${escapeHtml(draftNoteText)}"
            placeholder="為 [${formatTimestamp(seg.startTimeMs)}] 新增行內筆記..."
            autocomplete="off"
          />
          <button type="submit" class="btn btn-sm btn-primary">${icon('pin', 'icon-sm')}<span>釘選</span></button>
          <button type="button" class="btn btn-sm btn-subtle btn-cancel-note">取消</button>
        </div>
      </form>
    `
    : '';

  article.innerHTML = `
    <div class="ts-column">
      <div class="ts-primary-group">
        <button
          type="button"
          class="ts-replay-btn${isPlaying ? ' playing' : ''}"
          ${seg.hasAudio ? '' : 'disabled'}
          title="${seg.hasAudio ? '點擊回放此句大師原音（不中斷現場收音）' : '此段落無原音檔'}"
        >
          ${replayLabel}
        </button>
        ${segWallClock ? `<span class="ts-wallclock" title="現實時間：${escapeHtml(segWallTitle)}">${segWallClock}</span>` : ''}
      </div>
      <div class="seg-QuickFlags">
        <button type="button" class="icon-flag-btn btn-star${seg.starred ? ' active-star' : ''}" title="標記為臨床重點 (Clinical Pearl)">${icon('star', 'icon-sm')}</button>
        <button type="button" class="icon-flag-btn btn-qflag${seg.questionFlag ? ' active-question' : ''}" title="標記為待查證問題">${icon('question', 'icon-sm')}</button>
        <button type="button" class="icon-flag-btn btn-add-seg-note${isNoting ? ' active-tool' : ''}" title="在此段落內直接新增筆記">${icon('messagePlus', 'icon-sm')}</button>
      </div>
    </div>
    <div class="item-body">
      ${bodyContentHtml}
      ${segNotes.length ? `<div class="segment-notes-list">${notesMarkup}</div>` : ''}
      ${inlineNoteBoxHtml}
      <div class="segment-footer">
        <div class="segment-source-meta">
          ${seg.recordedBy ? `<span>收音來源：${escapeHtml(seg.recordedBy)}</span>` : ''}
          ${seg.modelUsed ? `<span class="segment-model-meta">轉譯模型：${escapeHtml(seg.modelUsed)}</span>` : ''}
        </div>
        <div class="segment-footer-actions">
          <button type="button" class="btn btn-sm btn-subtle btn-edit-seg" title="編輯修正此段中英文逐字稿">
            ${icon('edit', 'icon-sm')}<span>${isEditing ? '結束編輯' : '編輯'}</span>
          </button>
          ${
            seg.hasAudio
              ? `<button type="button" class="btn btn-sm btn-subtle btn-retranslate" title="用最新醫學詞庫請 Gemini 重新聽原音翻譯">${icon('refresh', 'icon-sm')}<span>重試轉譯</span></button>`
              : ''
          }
          <button type="button" class="btn btn-sm btn-subtle btn-delete-seg" title="刪除此逐字稿卡片">
            ${icon('trash', 'icon-sm')}<span>刪除</span>
          </button>
        </div>
      </div>
    </div>
  `;

  article.querySelector('.ts-replay-btn')?.addEventListener('click', async () => {
    try {
      await audioEngine.playSegmentAudio(seg, (segId, playing) => {
        state.playingSegmentId = playing ? segId : null;
        renderTimeline();
      });
    } catch (err) {
      showToast(err.message);
    }
  });

  article.querySelector('.btn-star')?.addEventListener('click', () => {
    seg.starred = !seg.starred;
    syncClient.send({ type: 'SEGMENT_UPSERT', segment: seg });
    renderTimeline();
  });

  article.querySelector('.btn-qflag')?.addEventListener('click', () => {
    seg.questionFlag = !seg.questionFlag;
    syncClient.send({ type: 'SEGMENT_UPSERT', segment: seg });
    renderTimeline();
  });

  article.querySelector('.btn-add-seg-note')?.addEventListener('click', () => {
    if (state.activeNoteSegmentId === seg.id) {
      state.activeNoteSegmentId = null;
      state.noteDraft = null;
    } else {
      state.activeNoteSegmentId = seg.id;
      state.noteDraft = { text: '', tag: 'note' };
    }
    renderTimeline();
    requestAnimationFrame(() => {
      document.querySelector('.seg-note-input')?.focus();
    });
  });

  article.querySelector('.btn-edit-seg')?.addEventListener('click', () => {
    if (state.activeEditSegmentId === seg.id) {
      state.activeEditSegmentId = null;
      state.editDraft = null;
    } else {
      state.activeEditSegmentId = seg.id;
      state.editDraft = { zhTw: seg.zhTw || '', english: seg.english || '' };
    }
    renderTimeline();
    requestAnimationFrame(() => {
      document.querySelector('.seg-edit-zh')?.focus();
    });
  });

  const editForm = article.querySelector('.seg-inline-editor');
  if (editForm) {
    const zhEl = editForm.querySelector('.seg-edit-zh');
    const enEl = editForm.querySelector('.seg-edit-en');
    zhEl?.addEventListener('input', () => {
      state.editDraft = { zhTw: zhEl.value, english: enEl?.value || '' };
    });
    enEl?.addEventListener('input', () => {
      state.editDraft = { zhTw: zhEl?.value || '', english: enEl.value };
    });
    editForm.querySelector('.btn-cancel-edit')?.addEventListener('click', () => {
      state.activeEditSegmentId = null;
      state.editDraft = null;
      renderTimeline();
    });
    editForm.addEventListener('submit', (e) => {
      e.preventDefault();
      seg.zhTw = (zhEl?.value || '').trim();
      seg.english = (enEl?.value || '').trim();
      seg.pendingAi = false;
      state.activeEditSegmentId = null;
      state.editDraft = null;
      syncClient.send({ type: 'SEGMENT_UPSERT', segment: seg });
      renderTimeline();
      renderCompanionFeed();
      showToast('已更新段落文字');
    });
  }

  const noteForm = article.querySelector('.seg-inline-note-box');
  if (noteForm) {
    const tagEl = noteForm.querySelector('.seg-note-tag');
    const inputEl = noteForm.querySelector('.seg-note-input');
    tagEl?.addEventListener('change', () => {
      state.noteDraft = { text: inputEl?.value || '', tag: tagEl.value };
    });
    inputEl?.addEventListener('input', () => {
      state.noteDraft = { text: inputEl.value, tag: tagEl?.value || 'note' };
    });
    noteForm.querySelector('.btn-cancel-note')?.addEventListener('click', () => {
      state.activeNoteSegmentId = null;
      state.noteDraft = null;
      renderTimeline();
    });
    noteForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = (inputEl?.value || '').trim();
      if (!text) return;
      const tag = tagEl?.value || 'note';
      state.activeNoteSegmentId = null;
      state.noteDraft = null;
      addTimestampedNote({
        text,
        tag,
        explicitTimestampMs: seg.startTimeMs,
        segmentId: seg.id
      });
      showToast(`已於 [${formatTimestamp(seg.startTimeMs)}] 新增行內筆記`);
    });
  }

  article.querySelector('.btn-retranslate')?.addEventListener('click', () => {
    retranslateSegment(seg);
  });

  article.querySelector('.btn-delete-seg')?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: '確認刪除段落卡片',
      message: `確定要刪除 [${formatTimestamp(seg.startTimeMs)}] 這張逐字稿卡片嗎？\n刪除後無法復原。`,
      confirmText: '確認刪除'
    });
    if (!ok) return;
    if (state.activeEditSegmentId === seg.id) {
      state.activeEditSegmentId = null;
      state.editDraft = null;
    }
    if (state.activeNoteSegmentId === seg.id) {
      state.activeNoteSegmentId = null;
      state.noteDraft = null;
    }
    state.session.segments = state.session.segments.filter((s) => s.id !== seg.id);
    syncClient.send({ type: 'SEGMENT_DELETE', segmentId: seg.id });
    renderTimeline();
    renderCompanionFeed();
    showToast('已刪除段落卡片');
  });

  article.querySelectorAll('.btn-del-note').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ok = await showConfirmDialog({
        title: '確認刪除筆記',
        message: '確定要刪除這則行內筆記嗎？',
        confirmText: '確認刪除'
      });
      if (!ok) return;
      const noteId = btn.dataset.noteId;
      state.session.notes = state.session.notes.filter((n) => n.id !== noteId);
      syncClient.send({ type: 'NOTE_DELETE', noteId });
      renderTimeline();
    });
  });

  return article;
}

function createSlideCardEl(slide) {
  const article = document.createElement('article');
  article.className = 'timeline-item';

  const pointsHtml = (slide.keyPoints || [])
    .map((kp) => `<li>${formatZhWithTerms(kp, slide.extractedTerms)}</li>`)
    .join('');

  const termsHtml = (slide.extractedTerms || [])
    .map((t) => `<span class="med-term">${escapeHtml(t)}</span>`)
    .join(' ');

  const slideWallClock = formatWallClock(slide.createdAt);
  const slideWallTitle = formatFullDateTime(slide.createdAt);

  article.innerHTML = `
    <div class="ts-column">
      <div class="ts-primary-group">
        <span class="ts-static">${icon('camera', 'icon-sm')}<span>${formatTimestamp(slide.timestampMs)}</span></span>
        ${slideWallClock ? `<span class="ts-wallclock" title="現實時間：${escapeHtml(slideWallTitle)}">${slideWallClock}</span>` : ''}
      </div>
      <button type="button" class="icon-flag-btn btn-del-slide" title="移除此投影片">${icon('x', 'icon-sm')}</button>
    </div>
    <div class="item-body">
      <div class="slide-card-grid">
        <button type="button" class="slide-thumb-btn" title="點擊放大檢視投影片">
          <img src="${escapeHtml(slide.imageUrl)}" alt="${escapeHtml(slide.title)}" loading="lazy" />
        </button>
        <div class="slide-meta">
          <h4>${escapeHtml(slide.title || '演講投影片')}</h4>
          ${
            slide.analyzing
              ? `<p style="margin:0;font-size:0.85rem;color:var(--text-muted);font-style:italic;">Gemini Vision 正在讀取圖表數據與專有名詞...</p>`
              : pointsHtml
              ? `<ul class="slide-points">${pointsHtml}</ul>`
              : `<p style="margin:0 0 6px;font-size:0.84rem;color:var(--text-muted);">點擊左側縮圖可全螢幕檢視投影片細節。</p>`
          }
          ${
            termsHtml
              ? `<div class="slide-terms-row"><span>已自動補入詞庫：</span>${termsHtml}</div>`
              : ''
          }
        </div>
      </div>
      <div class="segment-footer">
        <div class="segment-source-meta">
          ${slide.authorDevice ? `<span>拍攝來源：${escapeHtml(slide.authorDevice)}</span>` : ''}
          ${slide.modelUsed ? `<span class="segment-model-meta">解析模型：${escapeHtml(slide.modelUsed)}</span>` : ''}
        </div>
        <div class="segment-footer-actions">
          <button
            type="button"
            class="btn btn-sm btn-subtle btn-reanalyze-slide"
            ${slide.analyzing ? 'disabled' : ''}
            title="用目前選擇的 Gemini 模型與最新詞庫重新解析並翻譯此張投影片"
          >
            ${
              slide.analyzing
                ? `${icon('loader', 'icon-sm icon-spin')}<span>解析中...</span>`
                : `${icon('refresh', 'icon-sm')}<span>重試轉譯</span>`
            }
          </button>
        </div>
      </div>
    </div>
  `;

  article.querySelector('.slide-thumb-btn')?.addEventListener('click', () => {
    openSlideLightbox(slide);
  });

  article.querySelector('.btn-reanalyze-slide')?.addEventListener('click', () => {
    reanalyzeSlide(slide);
  });

  article.querySelector('.btn-del-slide')?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: '確認移除投影片',
      message: `確定要移除 [${formatTimestamp(slide.timestampMs)}] 這張投影片嗎？\n移除後無法復原。`,
      confirmText: '確認移除'
    });
    if (!ok) return;
    state.session.slides = state.session.slides.filter((s) => s.id !== slide.id);
    syncClient.send({ type: 'SLIDE_DELETE', slideId: slide.id });
    renderTimeline();
  });

  return article;
}

function createStandaloneNoteEl(note) {
  const article = document.createElement('article');
  article.className = 'timeline-item';
  const tagIcon =
    note.tag === 'pearl'
      ? icon('star', 'icon-sm')
      : note.tag === 'question'
      ? icon('question', 'icon-sm')
      : icon('note', 'icon-sm');
  const tagText = note.tag === 'pearl' ? '臨床重點' : note.tag === 'question' ? '待查問題' : '筆記';

  const noteWallClock = formatWallClock(note.createdAt);
  const noteWallTitle = formatFullDateTime(note.createdAt);

  article.innerHTML = `
    <div class="ts-column">
      <div class="ts-primary-group">
        <span class="ts-static">${formatTimestamp(note.timestampMs)}</span>
        ${noteWallClock ? `<span class="ts-wallclock" title="現實時間：${escapeHtml(noteWallTitle)}">${noteWallClock}</span>` : ''}
      </div>
    </div>
    <div class="item-body">
      <div class="inline-note-chip tag-${escapeHtml(note.tag || 'note')}">
        <div class="note-chip-content">
          <span class="note-tag-badge">${tagIcon}<span>${tagText}</span></span>
          <span>${escapeHtml(note.text)}</span>
          ${
            note.authorDevice
              ? `<span style="font-size:0.75rem;color:var(--text-muted);">(${escapeHtml(note.authorDevice)})</span>`
              : ''
          }
        </div>
        <button type="button" class="icon-flag-btn btn-del-standalone" title="刪除此筆記">${icon('x', 'icon-sm')}</button>
      </div>
    </div>
  `;

  article.querySelector('.btn-del-standalone')?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: '確認刪除筆記',
      message: `確定要刪除 [${formatTimestamp(note.timestampMs)}] 這則筆記嗎？`,
      confirmText: '確認刪除'
    });
    if (!ok) return;
    state.session.notes = state.session.notes.filter((n) => n.id !== note.id);
    syncClient.send({ type: 'NOTE_DELETE', noteId: note.id });
    renderTimeline();
  });

  return article;
}

function renderCompanionFeed() {
  const feed = el('companionFeed');
  if (!feed) return;
  const recent = [...(state.session.segments || [])].slice(-6).reverse();
  if (!recent.length) {
    feed.innerHTML = `<div class="summary-section"><p style="margin:0;color:var(--text-secondary);">目前尚無字幕段落。筆電或手機開始收音後，最新雙語翻譯會即時同步顯示於此。</p></div>`;
    return;
  }
  feed.innerHTML = recent
    .map(
      (s) => `
      <div class="summary-section">
        <div class="companion-seg-meta">
          <span style="display:inline-flex;align-items:center;gap:5px;">[${formatTimestamp(s.startTimeMs)}]${s.starred ? icon('star', 'icon-sm') : ''}${s.questionFlag ? icon('question', 'icon-sm') : ''}</span>
          <span>${escapeHtml(s.recordedBy || '')}</span>
        </div>
        <p style="margin:0 0 4px;font-size:0.95rem;font-weight:600;">${formatZhWithTerms(s.zhTw, s.preservedTerms)}</p>
        <p style="margin:0;font-size:0.8rem;color:var(--text-secondary);">${escapeHtml(s.english)}</p>
      </div>
    `
    )
    .join('');
}

function renderSummaryPane() {
  const box = el('summaryContentBox');
  const sum = state.session.summary;
  if (!sum) {
    box.innerHTML = `
      <div class="summary-section">
        <h4>尚未產出會後總結</h4>
        <p style="margin:0;color:var(--text-secondary);">
          演講進行中或結束後點擊上方按鈕，Gemini 將整合「雙語逐字稿 + 投影片數據 + 您的個人星號與筆記」產出 Take-Home Messages 與臨床試驗表格。
        </p>
      </div>
    `;
    return;
  }

  const takeHomes = (sum.takeHomeMessages || [])
    .map((m) => `<li>${formatZhWithTerms(m)}</li>`)
    .join('');

  const trialRows = (sum.clinicalTrials || [])
    .map(
      (t) => `
      <tr>
        <td><strong>${escapeHtml(t.trialAndRegimen)}</strong></td>
        <td>${escapeHtml(t.population)}</td>
        <td style="font-family:var(--font-mono);">${escapeHtml(t.keyData)}</td>
        <td>${escapeHtml(t.clinicalImplication)}</td>
      </tr>
    `
    )
    .join('');

  const actions = (sum.actionItemsAndNotes || [])
    .map((a) => `<li>${escapeHtml(a)}</li>`)
    .join('');

  box.innerHTML = `
    <div class="summary-section">
      <h4>Executive Summary</h4>
      <p style="margin:0;">${formatZhWithTerms(sum.executiveSummary)}</p>
    </div>
    ${
      takeHomes
        ? `<div class="summary-section"><h4>Take-Home Messages</h4><ul>${takeHomes}</ul></div>`
        : ''
    }
    ${
      trialRows
        ? `<div class="summary-section">
             <h4>關鍵臨床試驗與數據</h4>
             <div style="overflow-x:auto;">
               <table class="trials-mini-table">
                 <thead><tr><th>試驗/處方</th><th>族群</th><th>數據</th><th>臨床意義</th></tr></thead>
                 <tbody>${trialRows}</tbody>
               </table>
             </div>
           </div>`
        : ''
    }
    ${
      actions
        ? `<div class="summary-section"><h4>個人筆記與後續待查事項</h4><ul>${actions}</ul></div>`
        : ''
    }
    ${
      sum.modelUsed
        ? `<div class="segment-model-meta" style="margin-top:8px;padding:0 2px;">總結模型：${escapeHtml(sum.modelUsed)}</div>`
        : ''
    }
  `;
}

function updatePeersUi() {
  const count = Math.max(1, state.peers.length);
  el('syncBtnLabel').textContent = `雙機同步 (${count})`;
  el('companionPeerStatus').textContent = syncClient.connected
    ? `已連線（房內 ${count} 台裝置同步中）`
    : '重新連線中...';
  updateApiKeyBadge();
  updateSyncModalContent();
}

function getCompanionPairingUrl() {
  const url = new URL(window.location.origin + '/');
  url.searchParams.set('room', state.session.roomCode);
  url.searchParams.set('view', 'companion');
  return url.toString();
}

function updateSyncModalContent() {
  const qrBox = el('syncQrContainer');
  const codeBanner = el('syncRoomCodeBanner');
  const peerList = el('syncPeerList');
  if (!qrBox || !state.session.roomCode) return;

  const pairingUrl = getCompanionPairingUrl();
  try {
    qrBox.innerHTML = renderQrSvg(pairingUrl);
  } catch (err) {
    qrBox.textContent = pairingUrl;
  }

  codeBanner.textContent = state.session.displayCode || state.session.roomCode;

  peerList.innerHTML = (state.peers || [])
    .map((p) => {
      const cleanLabel = String(p.deviceLabel || '').replace(/^(?:📱|💻)\s*/u, '');
      const roleIcon = p.deviceRole === 'companion' ? icon('phone', 'icon-sm') : icon('laptop', 'icon-sm');
      return `
      <div class="peer-row">
        <span style="display:inline-flex;align-items:center;gap:6px;">${roleIcon}<strong>${escapeHtml(cleanLabel)}</strong></span>
        <span style="display:inline-flex;align-items:center;gap:4px;font-size:0.76rem;color:var(--text-secondary);">
          ${p.hasApiKey ? `${icon('key', 'icon-sm')}<span>具備 Gemini 運算能力</span>` : '同步終端'}
        </span>
      </div>
    `;
    })
    .join('');
}

async function switchToSession(roomCode, { closeDrawer = true } = {}) {
  const cleanCode = String(roomCode || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (!cleanCode) return null;
  if (state.batchRetranslating) {
    state.batchRetranslateAbort = true;
  }
  state.quotaAlertShown = false;
  if (audioEngine.isRecording) {
    await audioEngine.stop();
  }
  const res = await fetch(`/api/sessions/${encodeURIComponent(cleanCode)}`, {
    cache: 'no-store'
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.session) {
    throw new Error('場次資料無效');
  }
  state.session = data.session;
  state.activeEditSegmentId = null;
  state.editDraft = null;
  state.activeNoteSegmentId = null;
  state.noteDraft = null;
  state.noteLockedMs = null;
  localStorage.setItem(STORAGE_KEYS.roomCode, state.session.roomCode);
  audioEngine.setBaseElapsedMs(state.session.elapsedMs || 0);
  syncUrlQueryRoom(state.session.roomCode);
  renderAll();
  const stream = el('timelineStream');
  if (stream) stream.scrollTop = 0;

  // Also switch WebSocket room for real-time dual-device sync (reconnects if WS dropped)
  syncClient.switchRoom(state.session.roomCode);

  if (closeDrawer) {
    el('sideRail')?.classList.remove('mobile-drawer-open');
  }
  loadRecentSessionsList();
  return state.session;
}

async function loadRecentSessionsList() {
  try {
    const res = await fetch('/api/sessions', { cache: 'no-store' });
    const data = await res.json();
    const banner = el('cloudSyncStatusBanner');
    if (banner) {
      if (data.cloudSync?.enabled) {
        banner.classList.add('is-synced');
        banner.innerHTML = `${icon('cloud')}<span>雲端永久同步已啟用（${escapeHtml(data.cloudSync.branch)}）— 休眠重啟與跨裝置皆自動保留場次</span>`;
      } else {
        banner.classList.remove('is-synced');
        banner.innerHTML = `${icon('alert')}<span>尚未設定 GITHUB_SYNC_TOKEN：目前僅暫存於伺服器，休眠重啟後歷史場次會清空</span>`;
      }
    }
    const box = el('recentSessionsList');
    if (!data.sessions?.length) {
      box.innerHTML = `<div style="font-size:0.83rem;color:var(--text-muted);">尚無其他歷史場次</div>`;
      return;
    }
    box.innerHTML = '';
    for (const s of data.sessions) {
      const row = document.createElement('div');
      row.className = 'peer-row';
      row.style.gap = '10px';
      const isCurrent = s.roomCode === state.session.roomCode;
      const { label: sessionTimeLabel, tooltip: sessionTimeTooltip } = formatSessionTimeMeta(
        s.createdAt,
        s.updatedAt,
        s.endedAt
      );
      row.innerHTML = `
        <div style="min-width:0;flex:1;">
          <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
            ${escapeHtml(s.title)}
          </div>
          <div style="font-size:0.75rem;color:var(--text-muted);font-family:var(--font-mono);" title="${escapeHtml(sessionTimeTooltip)}">
            房號 ${escapeHtml(s.displayCode)} ｜ ${s.segmentCount} 段・${s.slideCount} 圖・${s.noteCount} 筆記
          </div>
          ${
            sessionTimeLabel
              ? `<div style="font-size:0.71rem;color:var(--text-muted);font-family:var(--font-mono);margin-top:2px;" title="${escapeHtml(sessionTimeTooltip)}">${escapeHtml(sessionTimeLabel)}</div>`
              : ''
          }
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <button type="button" class="btn btn-sm btn-subtle" data-action="rename" title="重新命名此場次">
            改名
          </button>
          <button type="button" class="btn btn-sm" data-action="load"${isCurrent ? ' disabled' : ''}>
            ${isCurrent ? '目前場次' : '載入'}
          </button>
          <button type="button" class="btn btn-sm btn-danger" data-action="delete" title="刪除此場次與所有逐字稿、錄音與投影片">
            刪除
          </button>
        </div>
      `;

      row.querySelector('[data-action="load"]')?.addEventListener('click', async (ev) => {
        if (isCurrent) return;
        const loadBtn = ev.currentTarget;
        const origText = loadBtn.textContent;
        loadBtn.disabled = true;
        loadBtn.textContent = '載入中...';
        try {
          const loaded = await switchToSession(s.roomCode, { closeDrawer: true });
          showToast(`已切換至場次 ${loaded?.displayCode || s.displayCode}`);
        } catch (err) {
          loadBtn.disabled = false;
          loadBtn.textContent = origText;
          showToast(`切換場次失敗：${err.message || '請稍後再試'}`);
        }
      });

      row.querySelector('[data-action="rename"]')?.addEventListener('click', async () => {
        const nextTitle = window.prompt('請輸入新的演講場次名稱：', s.title);
        if (nextTitle === null) return;
        const trimmed = nextTitle.trim();
        if (!trimmed || trimmed === s.title) return;
        try {
          const patchRes = await fetch(`/api/sessions/${encodeURIComponent(s.roomCode)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: trimmed })
          });
          if (!patchRes.ok) throw new Error('rename failed');
          if (isCurrent) {
            state.session.title = trimmed;
            const titleInput = el('lectureTitleInput');
            if (titleInput) titleInput.value = trimmed;
          }
          showToast(`已重新命名為「${trimmed}」`);
          loadRecentSessionsList();
        } catch {
          showToast('重新命名失敗，請稍後再試');
        }
      });

      row.querySelector('[data-action="delete"]')?.addEventListener('click', async () => {
        const stats = `${s.segmentCount || 0} 段逐字稿・${s.slideCount || 0} 張投影片・${s.noteCount || 0} 則筆記`;
        const msg = isCurrent
          ? `確定要永久刪除目前場次「${s.title}」（房號 ${s.displayCode}）嗎？\n\n內含：${stats}\n刪除後將自動切換至其他場次，且所有逐字稿、錄音與投影片皆無法復原。`
          : `確定要永久刪除場次「${s.title}」（房號 ${s.displayCode}）嗎？\n\n內含：${stats}\n此場次的逐字稿、錄音與投影片將會永久移除且無法復原。`;
        const ok = await showConfirmDialog({
          title: '確認刪除演講場次',
          message: msg,
          confirmText: '永久刪除場次'
        });
        if (!ok) return;
        try {
          if (isCurrent && audioEngine.isRecording) {
            await audioEngine.stop();
          }
          const delRes = await fetch(`/api/sessions/${encodeURIComponent(s.roomCode)}`, {
            method: 'DELETE'
          });
          if (!delRes.ok) throw new Error('delete failed');
          showToast(`已刪除場次 ${s.displayCode}`);
          if (isCurrent) {
            const remaining = data.sessions.filter((item) => item.roomCode !== s.roomCode);
            if (remaining.length > 0) {
              syncClient.switchRoom(remaining[0].roomCode);
            } else {
              const spec = getSpecialtyById(state.session.specialty || 'nephrology');
              const createRes = await fetch('/api/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  title: '新醫學演講場次',
                  specialty: spec.id,
                  keywords: spec.keywords
                })
              });
              const created = await createRes.json();
              if (created.session?.roomCode) {
                syncClient.switchRoom(created.session.roomCode);
              }
            }
          }
          loadRecentSessionsList();
        } catch {
          showToast('刪除場次失敗，請稍後再試');
        }
      });

      box.appendChild(row);
    }
  } catch {
    // ignore
  }
}

// Interactive Demo Rehearsal
async function runDemoLecture() {
  if (state.demoRunning) return;
  if (audioEngine.isRecording || state.session.isRecording) {
    showToast('目前正在錄音中，已鎖定「實況演練」避免干擾正式會議');
    return;
  }

  const hasContent =
    (state.session.segments?.length || 0) > 0 ||
    (state.session.slides?.length || 0) > 0 ||
    (state.session.notes?.length || 0) > 0;

  if (hasContent) {
    const ok = await showConfirmDialog({
      title: '在全新場次開始實況演練？',
      message:
        '目前場次已有演講紀錄、投影片或筆記。\n\n為避免覆寫標題或混入示範卡片，系統將自動為您建立一個「獨立的全新演練場次」，您原本的紀錄與錄音會完整保留在「場次管理」中。',
      confirmText: '開新場次演練',
      danger: false
    });
    if (!ok) return;
  }

  state.demoRunning = true;
  updateRecordingControlsUi();

  try {
    const spec = getSpecialtyById('oncology');
    const mergedKw = Array.from(new Set([...spec.keywords, 'KEYNOTE-189', 'Pemetrexed-Platinum']));

    if (hasContent) {
      const createRes = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: DEMO_LECTURE_META.title,
          speaker: DEMO_LECTURE_META.speaker,
          specialty: DEMO_LECTURE_META.specialty,
          abstractText: DEMO_LECTURE_META.abstractText,
          keywords: mergedKw
        })
      });
      if (!createRes.ok) throw new Error(`無法建立獨立演練場次 (HTTP ${createRes.status})`);
      const created = await createRes.json();
      if (!created?.session?.roomCode) throw new Error('建立演練場次失敗');
      await switchToSession(created.session.roomCode, { closeDrawer: true });
    }

    syncClient.send({
      type: 'SESSION_META_UPDATE',
      patch: {
        title: DEMO_LECTURE_META.title,
        speaker: DEMO_LECTURE_META.speaker,
        specialty: DEMO_LECTURE_META.specialty,
        abstractText: DEMO_LECTURE_META.abstractText,
        keywords: mergedKw,
        isRecording: true,
        activeMicDevice: 'ASCO 演講廳模擬音軌'
      }
    });

    showToast('開始播放臨床試驗演講實況演練（支援雙機同步與點擊秒數原音回放）');

    const baseOffset = getEffectiveElapsedMs();
    const freqs = [188, 204, 196, 212];

    for (let i = 0; i < DEMO_SEGMENTS.length; i++) {
      const item = DEMO_SEGMENTS[i];
      const startMs = baseOffset + item.offsetStartMs;
      const endMs = baseOffset + item.offsetEndMs;

      // Show live interim simulation
      const words = item.english.split(' ');
      const halfDraft = words.slice(0, Math.ceil(words.length * 0.55)).join(' ') + '...';
      renderInterimBar(halfDraft);
      syncClient.send({ type: 'LIVE_INTERIM', text: halfDraft, elapsedMs: startMs + 1200 });
      updateClockUi(startMs + 1500, true, 0.58);
      syncClient.send({ type: 'CLOCK_TICK', elapsedMs: startMs + 1500, isRecording: true, level: 0.58 });

      await new Promise((r) => setTimeout(r, 950));

      if (item.triggerDemoSlide) {
        const slideDataUrl = createDemoSlideDataUrl();
        const slideId = `slide_demo_${Date.now()}`;
        const upRes = await fetch(`/api/sessions/${state.session.roomCode}/slides`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slideId,
            timestampMs: startMs + 800,
            base64Image: slideDataUrl,
            mimeType: 'image/jpeg',
            title: 'KEYNOTE-189: 5-Year Overall Survival Kaplan-Meier Curve',
            keyPoints: [
              'Pembrolizumab + Pemetrexed-Platinum 組中位數 OS 達 22.0 個月 vs 對照組 10.6 個月（HR 0.60, 95% CI 0.50–0.72, p < 0.0001）。',
              '五年 OS 率達 19.4%（安慰劑化療組為 11.3%，儘管有 57.3% 病患後續 Crossover 接受免疫單藥治療）。'
            ],
            extractedTerms: ['KEYNOTE-189', 'mOS 22.0 mo', 'Crossover 57.3%', 'Pemetrexed-Platinum'],
            needsAi: false,
            deviceLabel: '手機隨身拍 (模擬)'
          })
        });
        const upSlide = await upRes.json();
        syncClient.send({
          type: 'SLIDE_UPSERT',
          slide: upSlide.slide,
          extractedTerms: ['KEYNOTE-189', 'Crossover', 'Pemetrexed-Platinum']
        });
      }

      const wavB64 = createDemoSpeechWavBase64(2.4, freqs[i % freqs.length]);
      const segId = `seg_demo_${Date.now()}_${i}`;
      await fetch(`/api/sessions/${state.session.roomCode}/audio`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          segmentId: segId,
          startTimeMs: startMs,
          endTimeMs: endMs,
          base64Audio: wavB64,
          englishDraft: item.english,
          zhTw: item.zhTw,
          preservedTerms: item.preservedTerms,
          needsAi: false,
          deviceLabel: 'ASCO 演講廳收音'
        })
      });

      updateClockUi(endMs, true, 0.25);
      syncClient.send({ type: 'CLOCK_TICK', elapsedMs: endMs, isRecording: true, level: 0.25 });
      renderInterimBar('');

      if (i === 1) {
        addTimestampedNote({
          text: '晨會討論重點：東亞病患先排除 EGFR/ALK 後，PD-L1 低表現族群是否仍優先選 KN-189 處方？',
          tag: 'pearl',
          explicitTimestampMs: startMs + 3200,
          segmentId: segId
        });
      }

      await new Promise((r) => setTimeout(r, 750));
    }

    const finalMs = baseOffset + 45000;
    syncClient.send({
      type: 'SESSION_META_UPDATE',
      patch: { isRecording: false, activeMicDevice: null, elapsedMs: finalMs }
    });
    updateClockUi(finalMs, false, 0);
    renderInterimBar('');
    showToast('演練段落載入完成，可點擊段落秒數回放原音、新增筆記、或至右側產出 AI 總結與匯出');
  } catch (err) {
    showToast(`演練執行錯誤：${err.message}`);
  } finally {
    state.demoRunning = false;
    updateRecordingControlsUi();
  }
}

// Modal Helpers
function openSyncModal() {
  updateSyncModalContent();
  el('syncModalBackdrop').classList.remove('hidden');
}

function openSettingsModal() {
  el('geminiApiKeyInput').value = state.apiKey;
  el('geminiModelSelect').value = normalizeGeminiModel(state.model);
  if (el('transcriptionModeSelect')) {
    el('transcriptionModeSelect').value = state.transcriptionMode === 'live' ? 'live' : 'standard';
  }
  el('deviceLabelInput').value = state.deviceLabel;
  el('apiVerifyFeedback').innerHTML =
    state.hasServerGeminiKey && !state.apiKey
      ? `<span style="display:inline-flex;align-items:center;gap:6px;color:var(--accent-teal);">${icon('info', 'icon-sm')}<span>偵測到伺服器端已設定 GEMINI_API_KEY，不填寫此欄亦可直接使用。</span></span>`
      : '';
  el('settingsModalBackdrop').classList.remove('hidden');
}

function openSlideLightbox(slide) {
  el('lightboxSlideTitle').textContent = `[${formatTimestamp(slide.timestampMs)}] ${slide.title || '演講投影片'}`;
  el('lightboxSlideImg').src = slide.imageUrl;
  el('lightboxSlidePoints').innerHTML = (slide.keyPoints || [])
    .map((p) => `<li>${formatZhWithTerms(p, slide.extractedTerms)}</li>`)
    .join('');
  el('slideLightboxBackdrop').classList.remove('hidden');
}

function setViewMode(mode) {
  state.viewMode = mode === 'companion' ? 'companion' : 'desktop';
  document.documentElement.setAttribute('data-view', state.viewMode);
  localStorage.setItem(STORAGE_KEYS.viewMode, state.viewMode);
  el('btnViewDesktop').classList.toggle('active', state.viewMode === 'desktop');
  el('btnViewCompanion').classList.toggle('active', state.viewMode === 'companion');
  syncUrlQueryRoom(state.session.roomCode);
  syncClient.updatePeerMeta({ deviceRole: state.viewMode });
}

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', state.theme);
  localStorage.setItem(STORAGE_KEYS.theme, state.theme);
  el('btnToggleTheme').innerHTML = state.theme === 'dark' ? icon('sun') : icon('moon');
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', state.theme === 'dark' ? '#111916' : '#1C5947');
  }
}

// Bootstrap & Event Listeners
function init() {
  hydrateIcons();

  // Populate Specialty Select
  const specSelect = el('specialtySelect');
  for (const s of MEDICAL_SPECIALTIES) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.label;
    specSelect.appendChild(opt);
  }

  applyTheme(state.theme);

  // Parse URL params for QR pairing (never auto-switch away from 筆記台 on reload)
  const params = new URLSearchParams(window.location.search);
  const urlRoom = params.get('room');
  const urlView = params.get('view');
  const savedView = localStorage.getItem(STORAGE_KEYS.viewMode);

  if (urlView === 'companion' || urlView === 'desktop') {
    state.viewMode = urlView;
  } else if (savedView === 'companion' || savedView === 'desktop') {
    state.viewMode = savedView;
  } else {
    state.viewMode = 'desktop';
  }
  setViewMode(state.viewMode);

  const ua = navigator.userAgent || '';
  const isIPad = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isIPhone = /iPhone/i.test(ua);

  const savedLabel = localStorage.getItem(STORAGE_KEYS.deviceLabel);
  if (savedLabel) {
    state.deviceLabel = savedLabel.replace(/^(?:📱|💻)\s*/u, '');
  } else {
    if (isIPhone) {
      state.deviceLabel = 'iPhone 隨身端';
    } else if (isIPad) {
      state.deviceLabel = 'iPad 筆記台';
    } else {
      state.deviceLabel = state.viewMode === 'companion' ? '手機隨身端' : '筆電筆記台';
    }
  }

  // Hide Tab Audio button on iPadOS / iOS (WebKit doesn't support tab audio capture)
  if (isIPad || isIPhone || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    el('btnRecordTab').hidden = true;
  }

  // Responsive mobile sub-page button visibility (3 independent entries on <= 980px)
  const updateResponsiveChrome = () => {
    const hideMobileBtns = window.innerWidth > 980 || state.viewMode === 'companion';
    for (const id of ['btnMobileVocab', 'btnMobileSummary', 'btnMobileSessions']) {
      const btn = el(id);
      if (btn) btn.hidden = hideMobileBtns;
    }
    if (window.innerWidth > 980) {
      el('sideRail')?.classList.remove('mobile-drawer-open');
    }
  };
  updateResponsiveChrome();
  window.addEventListener('resize', updateResponsiveChrome);

  // Default to a brand-new session on fresh open; keep ?room=... for QR pairing and in-session reloads
  const initialRoom = urlRoom || '';
  syncClient.connect({
    roomCode: initialRoom,
    deviceLabel: state.deviceLabel,
    deviceRole: state.viewMode,
    hasApiKey: hasDirectGemini()
  });

  // Topbar Events
  el('lectureTitleInput').addEventListener('change', (e) => {
    const title = e.target.value.trim() || '未命名醫學演講場次';
    state.session.title = title;
    syncClient.send({ type: 'SESSION_META_UPDATE', patch: { title } });
  });

  // Language Mode Selector (Auto EN<->ZH / EN / ZH code-switching)
  const langSelect = el('sourceLangSelect');
  if (langSelect) {
    langSelect.value = state.sourceLang || 'auto';
    langSelect.addEventListener('change', (e) => {
      state.sourceLang = e.target.value || 'auto';
      localStorage.setItem(STORAGE_KEYS.sourceLang, state.sourceLang);
      audioEngine.setSpeechLang(state.sourceLang);
      liveTranscribeClient.updateConfig({
        sourceLang: state.sourceLang,
        keywords: state.session.keywords
      });
      const labelMap = {
        auto: '已切換為「中英自動雙向」模式',
        en: '已切換為「英文演講 → 繁中翻譯」模式',
        zh: '已切換為「華語／中英夾雜 → 繁中精修＋專業英譯」模式'
      };
      showToast(labelMap[state.sourceLang] || '已更新語言模式');
    });
  }

  el('btnRecordMic').addEventListener('click', async () => {
    if (audioEngine.isRecording) {
      await audioEngine.stop();
      return;
    }

    let isHandoff = false;
    if (state.session.isRecording) {
      const prevDevice = state.session.activeMicDevice || '另一台裝置';
      const ok = await showConfirmDialog({
        title: '無縫切換收音裝置',
        message: `目前正由「${prevDevice}」收音中。\n\n確認要改由本機（${state.deviceLabel}）接手收音嗎？\n確認後將自動停止對方的收音，並從目前時間軸無縫接續錄製。`,
        confirmText: '確認接手收音',
        danger: false
      });
      if (!ok) return;
      isHandoff = true;
    } else if ((state.session.segments || []).length > 0) {
      const segCount = state.session.segments.length;
      const ok = await showConfirmDialog({
        title: '是否確認繼續錄音？',
        message: `目前場次「${state.session.title || '未命名場次'}」已有 ${segCount} 段錄音紀錄（已錄至 ${formatTimestamp(getEffectiveElapsedMs())}）。\n\n確定要接續在此場次後方繼續錄音嗎？\n（若要錄製新演講，請先點擊「新場次」）`,
        confirmText: '確認繼續錄音',
        danger: false
      });
      if (!ok) return;
    }

    try {
      const startMs = getEffectiveElapsedMs();
      const useLive = state.transcriptionMode === 'live' && hasDirectGemini();
      await audioEngine.start({
        sourceType: 'mic',
        initialElapsedMs: startMs,
        speechLang: state.sourceLang || 'auto',
        liveMode: useLive
      });
      if (useLive) {
        liveTranscribeClient.start({
          apiKey: state.apiKey,
          useServerProxy: state.hasServerGeminiKey && !state.apiKey,
          sourceLang: state.sourceLang || 'auto',
          keywords: state.session.keywords || []
        });
      }
      if (isHandoff) {
        syncClient.send({
          type: 'REQUEST_STOP_RECORDING',
          newActiveDevice: state.deviceLabel
        });
      }
      state.session.isRecording = true;
      state.session.activeMicDevice = state.deviceLabel;
      updateRecordingControlsUi();
      syncClient.send({
        type: 'SESSION_META_UPDATE',
        patch: { isRecording: true, activeMicDevice: state.deviceLabel, elapsedMs: startMs }
      });
      if (isHandoff) {
        showToast(`已由「${state.deviceLabel}」無縫接手收音，已自動暫停原裝置錄音`, 4200);
      } else if (!hasDirectGemini() && !peerHasApiKey()) {
        showToast('已開始本地原音錄製（填入 Gemini API Key 即可啟用即時台灣醫學繁中翻譯）', 4500);
      } else if (useLive) {
        showToast('已啟動「Live 無限串流模式」：即時跑字聽寫 + Gemma 4 台灣繁中翻譯', 4200);
      } else {
        showToast('已啟動現場收音與防休眠保護，講者停頓時自動輸出雙語時間軸');
      }
    } catch {
      // Handled by audioEngine.onError
    }
  });

  el('btnRecordTab').addEventListener('click', async () => {
    if (audioEngine.isRecording) return;

    let isHandoff = false;
    const nextLabel = `${state.deviceLabel} (分頁音訊)`;
    if (state.session.isRecording) {
      const prevDevice = state.session.activeMicDevice || '另一台裝置';
      const ok = await showConfirmDialog({
        title: '無縫切換至分頁音訊',
        message: `目前正由「${prevDevice}」收音中。\n\n確認要改由本機擷取分頁音訊，並自動停止對方的收音嗎？`,
        confirmText: '確認切換收音',
        danger: false
      });
      if (!ok) return;
      isHandoff = true;
    } else if ((state.session.segments || []).length > 0) {
      const segCount = state.session.segments.length;
      const ok = await showConfirmDialog({
        title: '是否確認繼續錄音？',
        message: `目前場次「${state.session.title || '未命名場次'}」已有 ${segCount} 段錄音紀錄（已錄至 ${formatTimestamp(getEffectiveElapsedMs())}）。\n\n確定要接續在此場次後方繼續擷取分頁音訊嗎？\n（若要錄製新演講，請先點擊「新場次」）`,
        confirmText: '確認繼續錄音',
        danger: false
      });
      if (!ok) return;
    }

    try {
      const startMs = getEffectiveElapsedMs();
      const useLive = state.transcriptionMode === 'live' && hasDirectGemini();
      await audioEngine.start({
        sourceType: 'tab',
        initialElapsedMs: startMs,
        liveMode: useLive
      });
      if (useLive) {
        liveTranscribeClient.start({
          apiKey: state.apiKey,
          useServerProxy: state.hasServerGeminiKey && !state.apiKey,
          sourceLang: state.sourceLang || 'auto',
          keywords: state.session.keywords || []
        });
      }
      if (isHandoff) {
        syncClient.send({
          type: 'REQUEST_STOP_RECORDING',
          newActiveDevice: nextLabel
        });
      }
      state.session.isRecording = true;
      state.session.activeMicDevice = nextLabel;
      updateRecordingControlsUi();
      syncClient.send({
        type: 'SESSION_META_UPDATE',
        patch: { isRecording: true, activeMicDevice: nextLabel, elapsedMs: startMs }
      });
      showToast(
        isHandoff
          ? '已無縫切換為分頁純淨音訊流，並自動暫停原裝置錄音'
          : useLive
          ? '已連線分頁純淨音訊流（Live 無限串流模式）'
          : '已連線分頁純淨音訊流'
      );
    } catch {
      // Handled by audioEngine.onError
    }
  });

  el('btnFlushChunk').addEventListener('click', () => {
    if (liveTranscribeClient.active) {
      liveTranscribeClient.signalTurnEnd();
      showToast('已手動結束本句，正送交 Gemma 4 繁中翻譯');
      return;
    }
    if (audioEngine.flushCurrentChunk(null, { force: true })) {
      showToast('已手動切段送交 Gemini 翻譯');
    } else {
      showToast('目前緩衝區尚無錄音資料');
    }
  });

  el('btnRunDemo').addEventListener('click', runDemoLecture);

  el('btnViewDesktop').addEventListener('click', () => {
    setViewMode('desktop');
    updateResponsiveChrome();
  });
  el('btnViewCompanion').addEventListener('click', () => {
    setViewMode('companion');
    updateResponsiveChrome();
  });

  const MOBILE_RAIL_TITLES = {
    vocab: '詞庫預載',
    summary: '總結 & 匯出',
    sessions: '場次管理'
  };

  const activateRailTab = (tab) => {
    document.querySelectorAll('.rail-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll('.rail-pane').forEach((p) => p.classList.remove('active'));
    if (tab === 'vocab') el('railPaneVocab')?.classList.add('active');
    if (tab === 'summary') el('railPaneSummary')?.classList.add('active');
    if (tab === 'sessions') {
      el('railPaneSessions')?.classList.add('active');
      loadRecentSessionsList();
    }
    const titleEl = el('mobileRailTitle');
    if (titleEl && MOBILE_RAIL_TITLES[tab]) {
      titleEl.textContent = MOBILE_RAIL_TITLES[tab];
    }
  };

  const openMobileRailPage = (tab) => {
    activateRailTab(tab);
    el('sideRail')?.classList.add('mobile-drawer-open');
  };

  el('btnMobileVocab')?.addEventListener('click', () => openMobileRailPage('vocab'));
  el('btnMobileSummary')?.addEventListener('click', () => openMobileRailPage('summary'));
  el('btnMobileSessions')?.addEventListener('click', () => openMobileRailPage('sessions'));

  el('btnCloseMobileRail')?.addEventListener('click', () => {
    el('sideRail')?.classList.remove('mobile-drawer-open');
  });

  el('btnReloadPage')?.addEventListener('click', () => {
    if (
      audioEngine.isRecording &&
      !window.confirm('目前正在錄音中，重新整理將會停止收音並重新載入頁面，確定要重新整理嗎？')
    ) {
      return;
    }
    window.location.reload();
  });

  el('btnToggleTheme').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  // Filter Pills & Toggles
  document.querySelectorAll('.filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.filter = btn.dataset.filter || 'all';
      renderTimeline();
    });
  });

  el('chkShowEnglish').addEventListener('change', (e) => {
    state.showEnglish = e.target.checked;
    renderTimeline();
  });

  el('chkAutoScroll').addEventListener('change', (e) => {
    state.autoScroll = e.target.checked;
  });

  el('btnRetranslateAll')?.addEventListener('click', retranslateAllSegments);

  // Quick Note Input with Start-of-Typing Timestamp Lock!
  const quickInput = el('quickNoteInput');
  const lockTimestampIfNeeded = () => {
    if (state.noteLockedMs === null) {
      state.noteLockedMs = getEffectiveElapsedMs();
      el('lockedTimeBadge').textContent = `@${formatTimestamp(state.noteLockedMs)} 鎖定`;
    }
  };
  quickInput.addEventListener('focus', lockTimestampIfNeeded);
  quickInput.addEventListener('input', () => {
    if (quickInput.value.trim()) {
      lockTimestampIfNeeded();
    } else {
      state.noteLockedMs = null;
      delete quickInput.dataset.targetSegmentId;
      el('lockedTimeBadge').textContent = `@${formatTimestamp(getEffectiveElapsedMs())}`;
    }
  });

  el('quickNoteForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = quickInput.value.trim();
    if (!val) return;
    const tag = el('noteTagSelect').value;
    const explicitSegId = quickInput.dataset.targetSegmentId || undefined;
    addTimestampedNote({
      text: val,
      tag,
      explicitTimestampMs: state.noteLockedMs ?? getEffectiveElapsedMs(),
      segmentId: explicitSegId
    });
    quickInput.value = '';
    delete quickInput.dataset.targetSegmentId;
    state.noteLockedMs = null;
    el('lockedTimeBadge').textContent = `@${formatTimestamp(getEffectiveElapsedMs())}`;
  });

  // Slide Upload & Clipboard Paste
  el('slideFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleSlideFileOrBlob(file);
    e.target.value = '';
  });

  el('companionSlideInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleSlideFileOrBlob(file);
    e.target.value = '';
  });

  window.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        const blob = item.getAsFile();
        if (blob) handleSlideFileOrBlob(blob);
        break;
      }
    }
  });

  // Companion Mode Actions
  el('btnCompanionStar').addEventListener('click', () => {
    const lastSeg = state.session.segments[state.session.segments.length - 1];
    if (lastSeg) {
      lastSeg.starred = true;
      syncClient.send({ type: 'SEGMENT_UPSERT', segment: lastSeg });
      renderTimeline();
      renderCompanionFeed();
      showToast(`已標記 [${formatTimestamp(lastSeg.startTimeMs)}] 為重點並同步至筆電`);
    } else {
      addTimestampedNote({ text: '現場重點標記', tag: 'pearl' });
      showToast('已在當前秒數釘選重點標記');
    }
  });

  el('btnCompanionQuestion').addEventListener('click', () => {
    const lastSeg = state.session.segments[state.session.segments.length - 1];
    if (lastSeg) {
      lastSeg.questionFlag = true;
      syncClient.send({ type: 'SEGMENT_UPSERT', segment: lastSeg });
      renderTimeline();
      renderCompanionFeed();
      showToast(`已標記 [${formatTimestamp(lastSeg.startTimeMs)}] 待查證`);
    } else {
      addTimestampedNote({ text: '待確認數據/問題', tag: 'question' });
      showToast('已新增待查證時間點');
    }
  });

  el('companionNoteForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = el('companionNoteInput');
    const val = input.value.trim();
    if (!val) return;
    addTimestampedNote({ text: val, tag: 'note' });
    input.value = '';
    showToast('筆記已同步釘選至筆電時間軸');
  });

  // Right Side Rail Tabs (desktop / wide tablet)
  document.querySelectorAll('.rail-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activateRailTab(btn.dataset.tab);
    });
  });

  // Vocabulary & Context Controls
  el('speakerInput').addEventListener('change', (e) => {
    const speaker = e.target.value.trim();
    state.session.speaker = speaker;
    syncClient.send({ type: 'SESSION_META_UPDATE', patch: { speaker } });
  });

  el('specialtySelect').addEventListener('change', (e) => {
    const specId = e.target.value;
    const spec = getSpecialtyById(specId);
    const merged = Array.from(new Set([...spec.keywords, ...(state.session.slideExtractedTerms || [])]));
    state.session.specialty = specId;
    state.session.keywords = merged;
    renderKeywordCloud();
    syncClient.send({
      type: 'SESSION_META_UPDATE',
      patch: { specialty: specId, keywords: merged }
    });
    showToast(`已載入「${spec.label}」預設醫學詞庫`);
  });

  el('abstractTextarea').addEventListener('change', (e) => {
    const abstractText = e.target.value.trim();
    state.session.abstractText = abstractText;
    syncClient.send({ type: 'SESSION_META_UPDATE', patch: { abstractText } });
  });

  el('btnExtractAbstractTerms').addEventListener('click', async () => {
    const abstractText = el('abstractTextarea').value.trim();
    if (!abstractText && !state.session.title) {
      showToast('請先輸入講題或貼上演講摘要內容');
      return;
    }
    if (!hasDirectGemini()) {
      openSettingsModal();
      showToast('請先設定 Google Gemini API Key');
      return;
    }
    const btn = el('btnExtractAbstractTerms');
    btn.disabled = true;
    btn.innerHTML = `${icon('loader', 'icon-sm icon-spin')}<span>抽取中...</span>`;
    try {
      const spec = getSpecialtyById(state.session.specialty);
      const extracted = await extractAbstractKeywords({
        apiKey: state.apiKey,
        useServerProxy: state.hasServerGeminiKey && !state.apiKey,
        model: state.model,
        title: state.session.title,
        specialtyLabel: spec.label,
        abstractText
      });
      const merged = Array.from(new Set([...extracted, ...(state.session.keywords || [])]));
      state.session.keywords = merged;
      state.session.abstractText = abstractText;
      renderKeywordCloud();
      syncClient.send({
        type: 'SESSION_META_UPDATE',
        patch: { abstractText, keywords: merged }
      });
      showToast(`已從摘要抽取並新增 ${extracted.length} 個專有名詞`);
    } catch (err) {
      showToast(`抽取失敗：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('sparkle', 'icon-sm')}<span>Gemini 抽取詞彙</span>`;
    }
  });

  el('addKeywordForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = el('newKeywordInput');
    const raw = input.value.trim();
    if (!raw) return;
    const parts = raw.split(/[,，;；]+/).map((s) => s.trim()).filter(Boolean);
    const merged = Array.from(new Set([...parts, ...(state.session.keywords || [])]));
    state.session.keywords = merged;
    input.value = '';
    renderKeywordCloud();
    syncClient.send({ type: 'SESSION_META_UPDATE', patch: { keywords: merged } });
  });

  // Summary & Export Controls
  el('btnGenerateSummary').addEventListener('click', async () => {
    if (!state.session.segments?.length && !state.session.slides?.length && !state.session.notes?.length) {
      showToast('目前時間軸尚無內容可供總結（可先收音或執行「實況演練」）');
      return;
    }

    if (!hasDirectGemini()) {
      // If running the ASCO Demo without an API key, provide an authentic structured summary demonstration
      if (state.session.title.includes('KEYNOTE-189')) {
        const demoSummary = {
          executiveSummary:
            '本場 ASCO 專題演講回顧 KEYNOTE-189 隨機對照試驗之五年長期追蹤結果：針對無 EGFR 或 ALK 敏感性突變之第一線轉移性非鱗狀 NSCLC 病患，Pembrolizumab 合併 Pemetrexed-Platinum 相較單純化療可將中位數 OS 自 10.6 個月顯著提升至 22.0 個月（HR 0.60），確立其第一線標準治療 (SoC) 地位。',
          takeHomeMessages: [
            '第一線 Pembrolizumab + Pemetrexed-Platinum 使五年長期存活率達 19.4%（單純化療組為 11.3%，即便對照組有 57.3% 後續 Crossover 至免疫治療）。',
            '跨所有 PD-L1 表現量次族群皆具臨床獲益，包含 PD-L1 TPS < 1% 族群（OS HR 0.55）。',
            '長期追蹤未出現預期外之新毒性訊號，但臨床實務仍須密切監測 Grade 3+ Pneumonitis 與 Nephritis 等 irAE。'
          ],
          clinicalTrials: [
            {
              trialAndRegimen: 'KEYNOTE-189 (Pembrolizumab + Pemetrexed-Platinum)',
              population: '1L Metastatic Non-Squamous NSCLC (EGFR/ALK WT)',
              keyData: 'mOS 22.0 vs 10.6 mo; HR 0.60 (95% CI 0.50–0.72); 5-yr OS 19.4%',
              clinicalImplication: '不論 PD-L1 TPS 高低皆可作為第一線標準治療選擇'
            }
          ],
          actionItemsAndNotes: [
            ...(state.session.notes || []).map((n) => `[${formatTimestamp(n.timestampMs)}] ${n.text}`),
            '確認本院健保給付條款於 PD-L1 TPS < 1% 族群之最新事前審查規定'
          ],
          generatedAt: new Date().toISOString()
        };
        state.session.summary = demoSummary;
        syncClient.send({ type: 'SUMMARY_UPDATE', summary: demoSummary });
        renderSummaryPane();
        showToast('已生成示範晨會結構化總結（填入 Gemini API Key 後可針對任意真實演講即時生成）');
        return;
      }
      openSettingsModal();
      showToast('請先填入 Google Gemini API Key 以生成 AI 會後總結');
      return;
    }

    const btn = el('btnGenerateSummary');
    btn.disabled = true;
    btn.innerHTML = `${icon('loader', 'icon-spin')}<span>Gemini 正在彙整全場重點與臨床數據...</span>`;
    try {
      const summary = await generateLectureSummary({
        apiKey: state.apiKey,
        useServerProxy: state.hasServerGeminiKey && !state.apiKey,
        model: state.model,
        session: state.session,
        formatMsFn: formatTimestamp
      });
      state.session.summary = summary;
      syncClient.send({ type: 'SUMMARY_UPDATE', summary });
      renderSummaryPane();
    } catch (err) {
      if (isGeminiQuotaError(err)) {
        showQuotaLimitAlert({ context: 'single', err });
      } else {
        showToast(`總結生成失敗：${err.message}`);
      }
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${icon('sparkle')}<span>由 Gemini 產出結構化會議總結</span>`;
    }
  });

  el('btnExportMd').addEventListener('click', () => {
    const md = buildMarkdownReport(state.session);
    const safeTitle = (state.session.title || 'medlecture').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 48);
    downloadTextFile(`${safeTitle}_${state.session.roomCode}.md`, md);
    showToast('已匯出 Markdown 筆記（可直接匯入 Obsidian / Notion）');
  });

  el('btnExportWord').addEventListener('click', async () => {
    showToast('正在打包投影片與雙語逐字稿為 Word 文件...');
    await exportWordDocument(state.session);
  });

  el('btnExportPdf').addEventListener('click', () => {
    window.print();
  });

  el('btnExportAudio')?.addEventListener('click', async () => {
    const btn = el('btnExportAudio');
    const hasAudio = (state.session.segments || []).some((s) => s.hasAudio || s.audioUrl);
    if (!hasAudio) {
      showToast('本場次尚無可匯出的錄音檔（請先開始收音）');
      return;
    }
    btn.disabled = true;
    const origHtml = btn.innerHTML;
    btn.innerHTML = `${icon('loader', 'icon-sm icon-spin')}<span>打包錄音中...</span>`;

    const triggerDownload = (blob, filename) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    };

    try {
      const code = state.session.roomCode;
      const safeTitle = (state.session.title || 'medlecture').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 48);
      let res = await fetch(`/api/sessions/${encodeURIComponent(code)}/audio-export`);

      if (res.status === 404) {
        // Server restarted before cloud MP4 existed — rescue from this device's local IndexedDB!
        btn.innerHTML = `${icon('loader', 'icon-sm icon-spin')}<span>從本機救回原音中...</span>`;
        const sortedSegs = [...(state.session.segments || [])].sort(
          (a, b) => (a.startTimeMs || 0) - (b.startTimeMs || 0)
        );
        const pcmParts = [];
        let sampleRate = 16000;
        let numChannels = 1;
        let bitsPerSample = 16;

        for (const seg of sortedSegs) {
          const localBlob = await getLocalAudioBlob(seg.id);
          if (!localBlob) continue;
          const arrBuf = await localBlob.arrayBuffer();
          if (arrBuf.byteLength <= 44) continue;
          const view = new DataView(arrBuf);
          const riff =
            String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
          if (riff !== 'RIFF') continue;
          numChannels = view.getUint16(22, true) || 1;
          sampleRate = view.getUint32(24, true) || 16000;
          bitsPerSample = view.getUint16(34, true) || 16;

          // Locate 'data' chunk
          let off = 12;
          let dataStart = 44;
          let dataLen = arrBuf.byteLength - 44;
          while (off + 8 <= arrBuf.byteLength) {
            const cid = String.fromCharCode(
              view.getUint8(off),
              view.getUint8(off + 1),
              view.getUint8(off + 2),
              view.getUint8(off + 3)
            );
            const csize = view.getUint32(off + 4, true);
            if (cid === 'data') {
              dataStart = off + 8;
              dataLen = Math.min(csize, arrBuf.byteLength - dataStart);
              break;
            }
            off += 8 + csize + (csize % 2);
          }
          if (dataLen > 0) {
            if (pcmParts.length > 0) {
              // 200ms silence gap between utterances
              const bytesPerSample = numChannels * Math.floor(bitsPerSample / 8);
              const gapBytes = Math.floor(sampleRate * 0.2) * bytesPerSample;
              pcmParts.push(new Uint8Array(gapBytes));
            }
            pcmParts.push(new Uint8Array(arrBuf, dataStart, dataLen));
          }
        }

        if (!pcmParts.length) {
          throw new Error('伺服器與此裝置本機皆無此場次原音（請至當初錄音的那台裝置點擊匯出以救回）');
        }

        const totalPcm = pcmParts.reduce((s, p) => s + p.byteLength, 0);
        const blockAlign = numChannels * Math.floor(bitsPerSample / 8);
        const wavOut = new Uint8Array(44 + totalPcm);
        const hdr = new DataView(wavOut.buffer);
        const writeAscii = (o, str) => {
          for (let i = 0; i < str.length; i++) hdr.setUint8(o + i, str.charCodeAt(i));
        };
        writeAscii(0, 'RIFF');
        hdr.setUint32(4, 36 + totalPcm, true);
        writeAscii(8, 'WAVE');
        writeAscii(12, 'fmt ');
        hdr.setUint32(16, 16, true);
        hdr.setUint16(20, 1, true);
        hdr.setUint16(22, numChannels, true);
        hdr.setUint32(24, sampleRate, true);
        hdr.setUint32(28, sampleRate * blockAlign, true);
        hdr.setUint16(32, blockAlign, true);
        hdr.setUint16(34, bitsPerSample, true);
        writeAscii(36, 'data');
        hdr.setUint32(40, totalPcm, true);
        let cursor = 44;
        for (const p of pcmParts) {
          wavOut.set(p, cursor);
          cursor += p.byteLength;
        }
        const mergedWavBlob = new Blob([wavOut], { type: 'audio/wav' });

        btn.innerHTML = `${icon('loader', 'icon-sm icon-spin')}<span>轉檔並備份 MP4...</span>`;
        const postRes = await fetch(`/api/sessions/${encodeURIComponent(code)}/audio-export`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: mergedWavBlob
        });
        if (postRes.ok) {
          const mp4Blob = await postRes.blob();
          triggerDownload(mp4Blob, `${safeTitle}_${code}.mp4`);
          showToast('已從本機救回錄音並轉檔匯出 (.mp4)，同時已補備份至雲端');
          return;
        }
        // Fallback: if ffmpeg is unavailable, still save the rescued WAV locally
        triggerDownload(mergedWavBlob, `${safeTitle}_${code}.wav`);
        showToast('已從本機救回並匯出錄音檔 (.wav)');
        return;
      }

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || '無法匯出錄音檔');
      }
      const blob = await res.blob();
      triggerDownload(blob, `${safeTitle}_${code}.mp4`);
      showToast('已匯出完整場次錄音檔 (.mp4)');
    } catch (err) {
      showToast(`匯出錄音檔失敗：${err.message}`, 5000);
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  });

  // Session Management Controls
  el('btnNewSession').addEventListener('click', async () => {
    if (state.batchRetranslating) {
      state.batchRetranslateAbort = true;
    }
    state.quotaAlertShown = false;
    if (audioEngine.isRecording) await audioEngine.stop();
    const spec = getSpecialtyById(state.session.specialty || 'nephrology');
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '新醫學演講場次',
        specialty: spec.id,
        keywords: spec.keywords
      })
    });
    const data = await res.json();
    if (data.session?.roomCode) {
      state.session = data.session;
      localStorage.setItem(STORAGE_KEYS.roomCode, state.session.roomCode);
      audioEngine.setBaseElapsedMs(0);
      syncUrlQueryRoom(state.session.roomCode);
      renderAll();
      syncClient.switchRoom(data.session.roomCode);
      el('sideRail')?.classList.remove('mobile-drawer-open');
      loadRecentSessionsList();
      showToast(`已建立新演講場次（房號 ${data.session.displayCode}）`);
    }
  });

  el('btnClearTimeline').addEventListener('click', async () => {
    const segCount = (state.session.segments || []).length;
    const slideCount = (state.session.slides || []).length;
    const noteCount = (state.session.notes || []).length;
    if (!segCount && !slideCount && !noteCount) {
      showToast('本場次時間軸目前為空');
      return;
    }
    const ok = await showConfirmDialog({
      title: '確認清空本場紀錄',
      message: `確定要清空目前場次「${state.session.title || '未命名場次'}」的所有內容嗎？\n\n將清除：${segCount} 段逐字稿・${slideCount} 張投影片・${noteCount} 則筆記。\n此操作會同步至所有配對裝置且無法復原。`,
      confirmText: '確認清空本場'
    });
    if (!ok) return;
    syncClient.send({ type: 'CLEAR_TIMELINE' });
    showToast('已清空本場時間軸紀錄');
  });

  el('btnPruneEmptySessions')?.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/sessions');
      const data = await res.json();
      const empties = (data.sessions || []).filter(
        (s) =>
          s.roomCode !== state.session.roomCode &&
          !s.segmentCount &&
          !s.slideCount &&
          !s.noteCount
      );
      if (!empties.length) {
        showToast('沒有其他可清理的空白場次');
        return;
      }
      const ok = await showConfirmDialog({
        title: '確認清除空白場次',
        message: `即將一鍵刪除 ${empties.length} 個沒有任何逐字稿、投影片與筆記的空白歷史場次。\n\n確定要清除嗎？`,
        confirmText: `確認清除 (${empties.length})`
      });
      if (!ok) return;
      for (const s of empties) {
        await fetch(`/api/sessions/${encodeURIComponent(s.roomCode)}`, { method: 'DELETE' });
      }
      showToast(`已清理 ${empties.length} 個空白場次`);
      loadRecentSessionsList();
    } catch {
      showToast('清理空白場次失敗，請稍後再試');
    }
  });

  // Sync Modal Controls
  el('btnOpenSyncModal').addEventListener('click', openSyncModal);
  el('btnCloseSyncModal').addEventListener('click', () => {
    el('syncModalBackdrop').classList.add('hidden');
  });

  el('btnCopySyncLink').addEventListener('click', async () => {
    const url = getCompanionPairingUrl();
    try {
      await navigator.clipboard.writeText(url);
      showToast('已複製手機隨身端同步連結');
    } catch {
      showToast(url);
    }
  });

  el('btnOpenCompanionTab').addEventListener('click', () => {
    window.open(getCompanionPairingUrl(), '_blank');
  });

  el('joinRoomForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = el('joinRoomInput').value.trim();
    if (!code) return;
    try {
      const loaded = await switchToSession(code, { closeDrawer: true });
      el('joinRoomInput').value = '';
      el('syncModalBackdrop').classList.add('hidden');
      showToast(`已連線至同步房號 ${loaded?.displayCode || code.toUpperCase()}`);
    } catch (err) {
      showToast(`加入房號失敗：${err.message || '請稍後再試'}`);
    }
  });

  el('btnShareKeyToPeers').addEventListener('click', () => {
    if (!state.apiKey) {
      showToast('本機尚未手動輸入 Gemini API Key（若已設於伺服器 .env 則所有裝置皆自動可用）');
      return;
    }
    syncClient.send({
      type: 'SHARE_API_KEY',
      apiKey: state.apiKey,
      model: state.model
    });
    showToast('已將 Gemini 金鑰安全同步至同房號配對裝置（僅存記憶體）');
  });

  // Settings Modal Controls
  el('btnOpenSettings').addEventListener('click', openSettingsModal);
  el('btnCloseSettingsModal').addEventListener('click', () => {
    el('settingsModalBackdrop').classList.add('hidden');
  });

  el('btnTestGeminiKey').addEventListener('click', async () => {
    const key = el('geminiApiKeyInput').value.trim();
    const model = normalizeGeminiModel(el('geminiModelSelect').value);
    const fb = el('apiVerifyFeedback');
    if (!key && !state.hasServerGeminiKey) {
      fb.innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;color:var(--accent-coral);">${icon('alert', 'icon-sm')}<span>請先輸入 API Key</span></span>`;
      return;
    }
    fb.innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;color:var(--text-secondary);">${icon('loader', 'icon-sm icon-spin')}<span>正在向 Google Gemini 伺服器驗證連線...</span></span>`;
    try {
      const { usedModel } = await verifyGeminiKey({
        apiKey: key,
        useServerProxy: state.hasServerGeminiKey && !key,
        model
      });
      fb.innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;color:var(--accent-green);">${icon('check', 'icon-sm')}<span>驗證成功，模型 ${escapeHtml(usedModel)} 連線正常。</span></span>`;
    } catch (err) {
      fb.innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;color:var(--accent-coral);">${icon('alert', 'icon-sm')}<span>驗證失敗：${escapeHtml(err.message)}</span></span>`;
    }
  });

  el('btnSaveSettings').addEventListener('click', () => {
    state.apiKey = el('geminiApiKeyInput').value.trim();
    state.model = normalizeGeminiModel(el('geminiModelSelect').value);
    const modeVal = el('transcriptionModeSelect')?.value === 'live' ? 'live' : 'standard';
    state.transcriptionMode = modeVal;
    state.deviceLabel = el('deviceLabelInput').value.trim() || state.deviceLabel;
    state.quotaAlertShown = false;

    localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
    localStorage.setItem(STORAGE_KEYS.model, state.model);
    localStorage.setItem(STORAGE_KEYS.transcriptionMode, state.transcriptionMode);
    localStorage.setItem(STORAGE_KEYS.deviceLabel, state.deviceLabel);

    updateApiKeyBadge();
    syncClient.updatePeerMeta({
      deviceLabel: state.deviceLabel,
      hasApiKey: hasDirectGemini()
    });

    el('settingsModalBackdrop').classList.add('hidden');
    const modeLabel = state.transcriptionMode === 'live' ? 'Live 無限串流模式' : '標準分段模式';
    showToast(`設定已儲存（${modeLabel}｜模型：${state.model}）`);
  });

  // Lightbox Close
  el('btnCloseLightbox').addEventListener('click', () => {
    el('slideLightboxBackdrop').classList.add('hidden');
  });

  // Backdrop click & Escape key to close modals
  for (const backdropId of ['syncModalBackdrop', 'settingsModalBackdrop', 'slideLightboxBackdrop']) {
    const backdrop = el(backdropId);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      el('syncModalBackdrop').classList.add('hidden');
      el('settingsModalBackdrop').classList.add('hidden');
      el('slideLightboxBackdrop').classList.add('hidden');
    }
  });
}

init();
