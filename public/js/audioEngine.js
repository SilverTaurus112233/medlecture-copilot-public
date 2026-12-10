const IDB_NAME = 'medlecture_audio_db';
const IDB_STORE = 'audio_blobs';

function openAudioDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveLocalAudioBlob(segmentId, blob) {
  try {
    const db = await openAudioDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(blob, segmentId);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal if private browsing restricts IDB
  }
}

export async function getLocalAudioBlob(segmentId) {
  try {
    const db = await openAudioDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(segmentId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

function downsampleBuffer(float32Input, inputSampleRate, targetRate = 16000) {
  if (inputSampleRate === targetRate) {
    const out = new Int16Array(float32Input.length);
    for (let i = 0; i < float32Input.length; i++) {
      const s = Math.max(-1, Math.min(1, float32Input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputSampleRate / targetRate;
  const newLen = Math.round(float32Input.length / ratio);
  const result = new Int16Array(newLen);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < float32Input.length; i++) {
      accum += float32Input[i];
      count++;
    }
    const avg = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, avg));
    result[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

export function encodePcm16ToWav(int16Chunks, sampleRate = 16000) {
  let totalSamples = 0;
  for (const arr of int16Chunks) totalSamples += arr.length;

  const byteLength = 44 + totalSamples * 2;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(off + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  let byteOffset = 44;
  for (const chunk of int16Chunks) {
    for (let i = 0; i < chunk.length; i++) {
      view.setInt16(byteOffset, chunk[i], true);
      byteOffset += 2;
    }
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  const base64 = btoa(binary);
  const blob = new Blob([buffer], { type: 'audio/wav' });
  return { base64, blob };
}

export class LectureAudioEngine {
  constructor({ onLevel, onInterim, onPcmChunk, onUtteranceChunk, onStop, onError }) {
    this.onLevel = onLevel;
    this.onInterim = onInterim;
    this.onPcmChunk = onPcmChunk;
    this.onUtteranceChunk = onUtteranceChunk;
    this.onStop = onStop;
    this.onError = onError;

    this.isRecording = false;
    this.liveMode = false;
    this.baseElapsedMs = 0;
    this.startedPerfMs = 0;

    this.stream = null;
    this.audioCtx = null;
    this.sourceNode = null;
    this.processorNode = null;
    this.silentGain = null;

    this.pcmChunks = [];
    this.chunkStartMs = 0;
    this.speechMsInChunk = 0;
    this.silenceMs = 0;
    this.draftBuffer = '';
    this.interimText = '';

    this.recognition = null;
    this.wakeLock = null;
    this.activeSnippetAudio = null;
    this.boundVisibility = () => {
      if (this.isRecording && document.visibilityState === 'visible') {
        this.acquireWakeLock();
      }
    };
  }

  getCurrentElapsedMs() {
    if (!this.isRecording) return this.baseElapsedMs;
    return this.baseElapsedMs + Math.max(0, Math.round(performance.now() - this.startedPerfMs));
  }

  setBaseElapsedMs(ms) {
    this.baseElapsedMs = Math.max(0, ms || 0);
    if (this.isRecording) {
      this.startedPerfMs = performance.now();
    }
  }

  async acquireWakeLock() {
    if ('wakeLock' in navigator) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
      } catch {
        // Ignore if battery saver blocks wakeLock
      }
    }
  }

  async releaseWakeLock() {
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {
        // ignore
      }
      this.wakeLock = null;
    }
  }

  setLiveMode(enabled) {
    this.liveMode = Boolean(enabled);
  }

  async start({ sourceType = 'mic', initialElapsedMs = 0, speechLang = 'auto', liveMode = false } = {}) {
    if (this.isRecording) return;
    this.speechLang = speechLang;
    this.sourceType = sourceType;
    this.liveMode = Boolean(liveMode);

    const ua = navigator.userAgent || '';
    const isAppleMobile =
      /iPad|iPhone|iPod/i.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    try {
      // Create & unlock AudioContext synchronously inside the user gesture BEFORE await getUserMedia.
      // iPadOS Safari / PWA can mute or suspend AudioContext if created after an async boundary.
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioCtx();
      if (this.audioCtx.state !== 'running') {
        this.audioCtx.resume().catch(() => {});
      }

      if (sourceType === 'tab') {
        this.stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
          }
        });
        if (this.stream.getAudioTracks().length === 0) {
          this.stream.getTracks().forEach((t) => t.stop());
          this.stream = null;
          throw new Error('未偵測到分頁音訊，請在分享視窗勾選「同時分享分頁音訊 (Share tab audio)」');
        }
      } else if (isAppleMobile) {
        // On iPadOS / iOS multi-mic arrays, combining echoCancellation:false + noiseSuppression:true + channelCount:1
        // can cause WebKit CoreAudio to deliver all-zero PCM buffers. Use native default audio constraints.
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } else {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1
          }
        });
      }

      this.baseElapsedMs = Math.max(0, initialElapsedMs);
      this.startedPerfMs = performance.now();
      this.isRecording = true;

      if (this.audioCtx.state !== 'running') {
        await this.audioCtx.resume();
      }
      this.audioCtx.onstatechange = () => {
        if (this.isRecording && this.audioCtx && this.audioCtx.state !== 'running') {
          this.audioCtx.resume().catch(() => {});
        }
      };

      this.sourceNode = this.audioCtx.createMediaStreamSource(this.stream);
      const inChannels = Math.min(2, Math.max(1, this.sourceNode.channelCount || 1));
      this.processorNode = this.audioCtx.createScriptProcessor(4096, inChannels, 1);
      this.silentGain = this.audioCtx.createGain();
      // Non-zero (-100 dB) gain prevents WebKit from pruning/muting the upstream ScriptProcessor graph
      this.silentGain.gain.value = 0.00001;

      this.pcmChunks = [];
      this.chunkStartMs = this.getCurrentElapsedMs();
      this.speechMsInChunk = 0;
      this.silenceMs = 0;
      this.draftBuffer = '';
      this.interimText = '';
      this.peakRmsSinceStart = 0;
      this.zeroSignalWarned = false;

      const inSampleRate = this.audioCtx.sampleRate;
      const voiceThreshold = isAppleMobile ? 0.0028 : 0.0045;

      this.processorNode.onaudioprocess = (event) => {
        if (!this.isRecording) return;
        const buf = event.inputBuffer;
        let input = buf.getChannelData(0);
        let bestRms = 0;

        for (let ch = 0; ch < buf.numberOfChannels; ch++) {
          const data = buf.getChannelData(ch);
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            sumSq += data[i] * data[i];
          }
          const chRms = Math.sqrt(sumSq / data.length);
          if (chRms >= bestRms) {
            bestRms = chRms;
            input = data;
          }
        }

        const rms = bestRms;
        if (rms > this.peakRmsSinceStart) {
          this.peakRmsSinceStart = rms;
          if (this.zeroSignalWarned && rms > 0.0005 && isAppleMobile) {
            this.zeroSignalWarned = false;
            this.onInterim?.(
              'iPad / iPhone 原音擷取中（講者停頓或每 10 秒自動送交 Gemini 產出雙語時間軸）',
              this.getCurrentElapsedMs()
            );
          }
        }

        const level = Math.min(1, rms * (isAppleMobile ? 10.0 : 8.0));
        const nowElapsed = this.getCurrentElapsedMs();
        this.onLevel?.(level, nowElapsed);

        if (
          isAppleMobile &&
          !this.zeroSignalWarned &&
          nowElapsed - this.baseElapsedMs >= 5000 &&
          this.peakRmsSinceStart < 0.0001
        ) {
          this.zeroSignalWarned = true;
          this.onInterim?.(
            '偵測不到麥克風音量：請確認 iPad 未連到藍牙耳機、未靜音，或於控制中心將「麥克風模式」切回「標準」',
            nowElapsed
          );
        }

        const frameDurationMs = (input.length / inSampleRate) * 1000;
        const pcm16 = downsampleBuffer(input, inSampleRate, 16000);
        this.pcmChunks.push(pcm16);
        this.onPcmChunk?.(pcm16, nowElapsed);

        const isVoice = rms > voiceThreshold;
        if (isVoice) {
          this.speechMsInChunk += frameDurationMs;
          this.silenceMs = 0;
        } else {
          this.silenceMs += frameDurationMs;
        }

        const chunkDuration = nowElapsed - this.chunkStartMs;

        // In Live API mode, gemini-3.5-transcribe-live drives utterance boundaries.
        // Only trim long pure silence so PCM buffer stays bounded while idle.
        if (this.liveMode) {
          if (chunkDuration >= 12000 && this.speechMsInChunk < 220) {
            this.pcmChunks = [];
            this.chunkStartMs = nowElapsed;
            this.speechMsInChunk = 0;
            this.silenceMs = 0;
          }
          return;
        }

        const hasDraftSpeech = (this.draftBuffer || '').trim().length >= 16;
        const pauseCut =
          chunkDuration >= 4200 && (this.speechMsInChunk >= 500 || hasDraftSpeech) && this.silenceMs >= 650;
        const maxDurationCut =
          chunkDuration >= 10500 && (this.speechMsInChunk >= 450 || hasDraftSpeech);
        const pureSilenceTrim =
          chunkDuration >= 9000 && this.speechMsInChunk < 220 && !hasDraftSpeech;

        if (pureSilenceTrim) {
          this.pcmChunks = [];
          this.chunkStartMs = nowElapsed;
          this.speechMsInChunk = 0;
          this.silenceMs = 0;
          this.draftBuffer = '';
        } else if (pauseCut || maxDurationCut) {
          this.flushCurrentChunk(nowElapsed);
        }
      };

      this.sourceNode.connect(this.processorNode);
      this.processorNode.connect(this.silentGain);
      this.silentGain.connect(this.audioCtx.destination);

      this.stream.getTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (this.isRecording) this.stop();
        });
      });

      // CRITICAL iPadOS/iOS Safari fix:
      // Apple WebKit cannot share the hardware microphone between webkitSpeechRecognition
      // and getUserMedia/AudioContext simultaneously — starting SpeechRecognition mutes AudioContext to 0.0!
      // Only run concurrent Web Speech interim preview on desktop browsers in standard mode.
      if (this.liveMode) {
        this.onInterim?.(
          'Live 無限串流模式連線中（即時聽寫 + Gemma 4 台灣繁中翻譯）...',
          this.getCurrentElapsedMs()
        );
      } else if (sourceType === 'mic' && !isAppleMobile) {
        this.startWebSpeech();
      } else if (isAppleMobile) {
        this.onInterim?.(
          'iPad / iPhone 原音擷取中（講者停頓或每 10 秒自動送交 Gemini 產出雙語時間軸）',
          this.getCurrentElapsedMs()
        );
      }
      await this.acquireWakeLock();
      document.addEventListener('visibilitychange', this.boundVisibility);
    } catch (err) {
      this.isRecording = false;
      if (this.audioCtx) {
        this.audioCtx.close().catch(() => {});
        this.audioCtx = null;
      }
      this.onError?.(err);
      throw err;
    }
  }

  setSpeechLang(speechLang) {
    this.speechLang = speechLang || 'auto';
    const ua = navigator.userAgent || '';
    const isAppleMobile =
      /iPad|iPhone|iPod/i.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    if (this.isRecording && this.sourceType === 'mic' && !isAppleMobile) {
      if (this.recognition) {
        const oldRec = this.recognition;
        this.recognition = null;
        try {
          oldRec.stop();
        } catch {
          // ignore
        }
      }
      this.startWebSpeech();
    }
  }

  startWebSpeech() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) return;

    try {
      const rec = new SpeechRec();
      rec.lang = this.speechLang === 'zh' ? 'zh-TW' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;

      rec.onresult = (event) => {
        let interim = '';
        let finalPart = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const transcript = event.results[i][0].transcript;
          if (event.results[i].isFinal) {
            finalPart += transcript + ' ';
          } else {
            interim += transcript;
          }
        }
        if (finalPart) {
          this.draftBuffer = (this.draftBuffer + ' ' + finalPart).trim();
        }
        this.interimText = interim.trim();
        const combinedLive = [this.draftBuffer, this.interimText].filter(Boolean).join(' ');
        this.onInterim?.(combinedLive, this.getCurrentElapsedMs());
      };

      rec.onerror = () => {
        // Ignore non-fatal speech recognition hiccups; Web Audio + Gemini continues uninterrupted
      };

      rec.onend = () => {
        if (this.isRecording && this.recognition === rec) {
          try {
            rec.start();
          } catch {
            // ignore
          }
        }
      };

      this.recognition = rec;
      rec.start();
    } catch {
      this.recognition = null;
    }
  }

  flushCurrentChunk(explicitEndMs = null, { force = false } = {}) {
    if (this.pcmChunks.length === 0) return false;
    const endMs = explicitEndMs ?? this.getCurrentElapsedMs();
    const startMs = this.chunkStartMs;
    const draftHint = [this.draftBuffer, this.interimText].filter(Boolean).join(' ').trim();
    const hasMeaningfulSpeech = force || this.speechMsInChunk >= 350 || draftHint.length >= 10;

    const chunksCopy = this.pcmChunks;

    this.pcmChunks = [];
    this.chunkStartMs = endMs;
    this.speechMsInChunk = 0;
    this.silenceMs = 0;
    this.draftBuffer = '';
    this.interimText = '';
    if (this.recognition) {
      this.onInterim?.('', endMs);
    }

    if (!hasMeaningfulSpeech) return false;

    const { base64, blob } = encodePcm16ToWav(chunksCopy, 16000);
    const segmentId = `seg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    saveLocalAudioBlob(segmentId, blob);

    this.onUtteranceChunk?.({
      segmentId,
      startTimeMs: startMs,
      endTimeMs: endMs,
      base64Wav: base64,
      blob,
      draftHint
    });
    return true;
  }

  /**
   * Encodes the currently buffered PCM into a WAV chunk (saving to IndexedDB) and resets the buffer
   * without invoking onUtteranceChunk — used by Live API mode to attach real audio to finalized utterances.
   */
  extractCurrentChunkWav(explicitEndMs = null) {
    const endMs = explicitEndMs ?? this.getCurrentElapsedMs();
    const startMs = this.chunkStartMs;
    const chunksCopy = this.pcmChunks;

    this.pcmChunks = [];
    this.chunkStartMs = endMs;
    this.speechMsInChunk = 0;
    this.silenceMs = 0;

    const segmentId = `seg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (!chunksCopy.length) {
      return { segmentId, startTimeMs: startMs, endTimeMs: endMs, base64Wav: null, blob: null };
    }
    const { base64, blob } = encodePcm16ToWav(chunksCopy, 16000);
    saveLocalAudioBlob(segmentId, blob);
    return { segmentId, startTimeMs: startMs, endTimeMs: endMs, base64Wav: base64, blob };
  }

  async stop() {
    if (!this.isRecording) return;
    const finalElapsed = this.getCurrentElapsedMs();
    if (!this.liveMode) {
      this.flushCurrentChunk(finalElapsed);
    }

    this.isRecording = false;
    this.liveMode = false;
    this.baseElapsedMs = finalElapsed;
    document.removeEventListener('visibilitychange', this.boundVisibility);

    if (this.recognition) {
      const rec = this.recognition;
      this.recognition = null;
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }

    if (this.processorNode) {
      this.processorNode.disconnect();
      this.processorNode.onaudioprocess = null;
      this.processorNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.silentGain) {
      this.silentGain.disconnect();
      this.silentGain = null;
    }
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }

    await this.releaseWakeLock();
    this.onLevel?.(0, this.baseElapsedMs);
    this.onStop?.(this.baseElapsedMs);
  }

  async playSegmentAudio(segment, onStateChange) {
    if (this.activeSnippetAudio) {
      this.activeSnippetAudio.pause();
      if (this.activeSnippetAudio._revokeUrl) {
        URL.revokeObjectURL(this.activeSnippetAudio._revokeUrl);
      }
      const prevId = this.activeSnippetAudio._segmentId;
      this.activeSnippetAudio = null;
      onStateChange?.(prevId, false);
      if (prevId === segment.id) return;
    }

    let playUrl = null;
    let revokeAfter = false;
    const localBlob = await getLocalAudioBlob(segment.id);
    if (localBlob) {
      playUrl = URL.createObjectURL(localBlob);
      revokeAfter = true;
    } else if (segment.audioUrl) {
      playUrl = segment.audioUrl;
    }

    if (!playUrl) {
      throw new Error('此段落尚無可回放的原音檔案');
    }

    const audio = new Audio(playUrl);
    audio._segmentId = segment.id;
    audio._revokeUrl = revokeAfter ? playUrl : null;
    this.activeSnippetAudio = audio;

    onStateChange?.(segment.id, true);

    const cleanup = () => {
      if (revokeAfter && playUrl) URL.revokeObjectURL(playUrl);
      if (this.activeSnippetAudio === audio) {
        this.activeSnippetAudio = null;
      }
      onStateChange?.(segment.id, false);
    };

    audio.addEventListener('ended', cleanup, { once: true });
    audio.addEventListener('error', cleanup, { once: true });
    await audio.play();
  }
}
