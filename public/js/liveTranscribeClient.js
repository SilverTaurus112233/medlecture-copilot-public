const GEMINI_LIVE_WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export const LIVE_TRANSCRIBE_MODEL = 'models/gemini-3.5-transcribe-live';

/**
 * Builds the official BidiGenerateContent setup payload for gemini-3.5-transcribe-live.
 * Uses VERBATIM mode (immutable per-utterance finals) + up to 1,000 custom medical vocabulary terms.
 */
export function buildLiveSetupMessage({ sourceLang = 'auto', keywords = [] } = {}) {
  const languageCodes =
    sourceLang === 'en' ? ['en-US'] : sourceLang === 'zh' ? ['zh-TW'] : [];

  const customVocabulary = Array.from(
    new Set(
      (keywords || [])
        .map((k) => String(k || '').trim())
        .filter((k) => k.length > 0 && k.length <= 64)
    )
  ).slice(0, 1000);

  return {
    setup: {
      model: LIVE_TRANSCRIBE_MODEL,
      generationConfig: {
        responseModalities: ['TEXT']
      },
      inputAudioTranscription: {
        mode: 'VERBATIM',
        languageCodes,
        ...(customVocabulary.length > 0 ? { customVocabulary } : {})
      }
    }
  };
}

function int16ToBase64(int16Arr) {
  const bytes = new Uint8Array(int16Arr.buffer, int16Arr.byteOffset, int16Arr.byteLength);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/**
 * Streaming client for Google Gemini 3.5 Transcribe Live (Unlimited RPD/RPM on Free Tier).
 * Supports direct browser WebSocket (when user API key is set) and Render /ws/live proxy
 * (when relying on server-side GEMINI_API_KEY), with automatic 9-minute session rotation.
 */
export class GeminiLiveTranscribeClient {
  constructor({ onInterim, onFinalTranscript, onStatus, onError }) {
    this.onInterim = onInterim;
    this.onFinalTranscript = onFinalTranscript;
    this.onStatus = onStatus;
    this.onError = onError;

    this.ws = null;
    this.active = false;
    this.setupDone = false;
    this.apiKey = '';
    this.useServerProxy = false;
    this.sourceLang = 'auto';
    this.keywords = [];

    this.pcmQueue = [];
    this.pcmQueuedSamples = 0;
    this.pendingInterim = '';
    this.reconnectTimer = null;
    this.rotateTimer = null;
    this.consecutiveErrors = 0;
  }

  start({ apiKey = '', useServerProxy = false, sourceLang = 'auto', keywords = [] } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.useServerProxy = Boolean(useServerProxy);
    this.sourceLang = sourceLang || 'auto';
    this.keywords = Array.isArray(keywords) ? keywords : [];
    this.active = true;
    this.consecutiveErrors = 0;
    this.pendingInterim = '';
    this.pcmQueue = [];
    this.pcmQueuedSamples = 0;
    this.openConnection();
  }

  updateConfig({ sourceLang, keywords } = {}) {
    let changed = false;
    if (sourceLang !== undefined && sourceLang !== this.sourceLang) {
      this.sourceLang = sourceLang;
      changed = true;
    }
    if (Array.isArray(keywords)) {
      this.keywords = keywords;
    }
    // Reconnect cleanly if user switches language mode mid-session
    if (changed && this.active) {
      this.rotateConnection();
    }
  }

  openConnection() {
    this.clearTimers();
    this.closeSocketOnly();
    this.setupDone = false;

    if (!this.active) return;

    let wsUrl = '';
    if (this.apiKey) {
      wsUrl = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(this.apiKey)}`;
    } else if (this.useServerProxy) {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${proto}//${window.location.host}/ws/live`;
    } else {
      this.active = false;
      this.onError?.(new Error('尚未設定 Gemini API Key，無法啟動 Live 無限串流模式'));
      return;
    }

    this.onStatus?.('connecting');
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || !this.active) return;
      const setupMsg = buildLiveSetupMessage({
        sourceLang: this.sourceLang,
        keywords: this.keywords
      });
      try {
        ws.send(JSON.stringify(setupMsg));
      } catch (err) {
        this.onError?.(err);
      }
    };

    ws.onmessage = async (evt) => {
      if (this.ws !== ws || !this.active) return;
      try {
        let rawText = '';
        if (typeof evt.data === 'string') {
          rawText = evt.data;
        } else if (evt.data instanceof Blob) {
          rawText = await evt.data.text();
        } else if (evt.data instanceof ArrayBuffer) {
          rawText = new TextDecoder().decode(evt.data);
        }
        if (!rawText) return;
        const msg = JSON.parse(rawText);
        this.handleServerMessage(msg);
      } catch (err) {
        console.warn('[LiveTranscribe] Failed to parse message:', err);
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect / fallback reporting
    };

    ws.onclose = (evt) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setupDone = false;
      this.clearTimers();

      if (!this.active) return;

      this.consecutiveErrors += 1;
      // Flush any trailing partial text before reconnect
      if (this.pendingInterim.trim()) {
        const trailing = this.pendingInterim.trim();
        this.pendingInterim = '';
        this.onFinalTranscript?.(trailing);
      }

      if (this.consecutiveErrors >= 3) {
        const reason = evt?.reason || `WebSocket closed (${evt?.code || 'network'})`;
        this.active = false;
        this.onStatus?.('failed');
        this.onError?.(new Error(`Live API 連線失敗：${reason}`));
        return;
      }

      this.onStatus?.('reconnecting');
      const delayMs = this.consecutiveErrors === 1 ? 800 : 2000;
      this.reconnectTimer = setTimeout(() => this.openConnection(), delayMs);
    };
  }

  handleServerMessage(msg) {
    if (msg.setupComplete) {
      this.setupDone = true;
      this.consecutiveErrors = 0;
      this.onStatus?.('connected');
      this.flushPcmQueue();
      // Proactively rotate session every 9 minutes before Google's ~10-15 min Live session timeout
      clearTimeout(this.rotateTimer);
      this.rotateTimer = setTimeout(() => {
        if (this.active) this.rotateConnection();
      }, 9 * 60 * 1000);
      return;
    }

    if (msg.goAway) {
      if (this.active) this.rotateConnection();
      return;
    }

    const sc = msg.serverContent;
    if (!sc) return;

    const tx = sc.inputTranscription || sc.inputAudioTranscription;
    if (tx && typeof tx.text === 'string') {
      const text = tx.text.trim();
      if (tx.finished) {
        this.pendingInterim = '';
        this.onInterim?.('');
        if (text) {
          this.onFinalTranscript?.(text);
        }
      } else if (text) {
        this.pendingInterim = text;
        this.onInterim?.(text);
      }
    }

    if (sc.turnComplete && this.pendingInterim.trim()) {
      const finalized = this.pendingInterim.trim();
      this.pendingInterim = '';
      this.onInterim?.('');
      this.onFinalTranscript?.(finalized);
    }
  }

  /**
   * Accepts 16kHz Int16 PCM frames from LectureAudioEngine and sends ~100ms chunks (1,600 samples).
   */
  sendPcm16(int16Chunk) {
    if (!this.active || !int16Chunk?.length) return;
    this.pcmQueue.push(int16Chunk);
    this.pcmQueuedSamples += int16Chunk.length;

    // Keep queue bounded (~4 seconds max) while connecting so memory stays tiny
    while (this.pcmQueuedSamples > 16000 * 4 && this.pcmQueue.length > 1) {
      const dropped = this.pcmQueue.shift();
      this.pcmQueuedSamples -= dropped.length;
    }

    if (this.setupDone && this.pcmQueuedSamples >= 1600) {
      this.flushPcmQueue();
    }
  }

  flushPcmQueue() {
    if (!this.setupDone || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.pcmQueuedSamples === 0) return;

    const merged = new Int16Array(this.pcmQueuedSamples);
    let offset = 0;
    for (const part of this.pcmQueue) {
      merged.set(part, offset);
      offset += part.length;
    }
    this.pcmQueue = [];
    this.pcmQueuedSamples = 0;

    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: int16ToBase64(merged)
            }
          }
        })
      );
    } catch {
      // onclose will handle reconnect
    }
  }

  /**
   * Signals an immediate utterance boundary (e.g. when user clicks「立即切段」).
   */
  signalTurnEnd() {
    if (!this.setupDone || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.flushPcmQueue();
    try {
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    } catch {
      // ignore
    }
  }

  rotateConnection() {
    if (!this.active) return;
    if (this.pendingInterim.trim()) {
      const trailing = this.pendingInterim.trim();
      this.pendingInterim = '';
      this.onInterim?.('');
      this.onFinalTranscript?.(trailing);
    }
    this.consecutiveErrors = 0;
    this.openConnection();
  }

  stop() {
    this.active = false;
    this.clearTimers();
    if (this.pendingInterim.trim()) {
      const trailing = this.pendingInterim.trim();
      this.pendingInterim = '';
      this.onInterim?.('');
      this.onFinalTranscript?.(trailing);
    }
    this.closeSocketOnly();
    this.pcmQueue = [];
    this.pcmQueuedSamples = 0;
    this.setupDone = false;
    this.onStatus?.('stopped');
  }

  closeSocketOnly() {
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  clearTimers() {
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.rotateTimer);
    this.reconnectTimer = null;
    this.rotateTimer = null;
  }
}
