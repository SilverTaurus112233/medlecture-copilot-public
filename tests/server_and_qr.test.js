import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../server/index.js';
import { generateQrMatrix, renderQrSvg } from '../public/js/qrcode.js';
import { normalizeGeminiModel, DEFAULT_GEMINI_MODEL } from '../public/js/geminiClient.js';

function waitForWsEvent(ws, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', handler);
      reject(new Error('Timed out waiting for WS event'));
    }, timeoutMs);

    function handler(evt) {
      const data = JSON.parse(evt.data);
      if (predicate(data)) {
        clearTimeout(timer);
        ws.removeEventListener('message', handler);
        resolve(data);
      }
    }
    ws.addEventListener('message', handler);
  });
}

test('Gemini model normalizer migrates deprecated Dec 2026 2.5 models to 3.5 Flash-Lite and 4 Hydrogen', () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(normalizeGeminiModel('gemini-2.5-flash'), 'gemini-3.5-flash-lite');
  assert.equal(normalizeGeminiModel('gemini-2.5-pro'), 'gemini-4-hydrogen');
  assert.equal(normalizeGeminiModel('gemini-4-hydrogen'), 'gemini-4-hydrogen');
});

test('QR code generator produces valid finder patterns and SVG for pairing URLs', () => {
  const shortUrl = 'http://localhost:3210/?room=842915&view=companion';
  const qr1 = generateQrMatrix(shortUrl);
  assert.ok(qr1.version >= 3 && qr1.version <= 6);
  assert.equal(qr1.size, qr1.version * 4 + 17);
  // Top-left finder corner (0,0) and center (3,3) must be dark (1)
  assert.equal(qr1.modules[0][0], 1);
  assert.equal(qr1.modules[3][3], 1);
  // Dark module at (size - 8, 8) must be 1
  assert.equal(qr1.modules[qr1.size - 8][8], 1);

  const svg = renderQrSvg('https://medlecture-copilot-prod.example.org/?room=938472&view=companion');
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('<path d="M'));
});

test('Dual-device WebSocket room sync, Safari range audio streaming, and AI worker delegation', async () => {
  const { server, wsHub } = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}/ws`;

  const laptopWs = new WebSocket(baseWs);
  await new Promise((resolve) => laptopWs.addEventListener('open', resolve, { once: true }));

  const laptopStatePromise = waitForWsEvent(laptopWs, (m) => m.type === 'SESSION_STATE');
  laptopWs.send(
    JSON.stringify({
      type: 'JOIN_ROOM',
      roomCode: '765432',
      deviceLabel: 'MacBook 筆記台',
      deviceRole: 'desktop',
      hasApiKey: true
    })
  );
  const laptopInit = await laptopStatePromise;
  assert.equal(laptopInit.session.roomCode, '765432');

  // Connect Companion Phone to same room
  const phoneWs = new WebSocket(baseWs);
  await new Promise((resolve) => phoneWs.addEventListener('open', resolve, { once: true }));

  const twoPeersPromise = waitForWsEvent(
    laptopWs,
    (m) => m.type === 'PEERS_UPDATE' && m.peers.length === 2
  );
  phoneWs.send(
    JSON.stringify({
      type: 'JOIN_ROOM',
      roomCode: '765-432',
      deviceLabel: 'iPhone 隨身拍',
      deviceRole: 'companion',
      hasApiKey: false
    })
  );
  const peersMsg = await twoPeersPromise;
  assert.equal(peersMsg.peers.length, 2);

  // Laptop pins a note -> Phone receives NOTE_UPSERT immediately
  const phoneNotePromise = waitForWsEvent(phoneWs, (m) => m.type === 'NOTE_UPSERT');
  laptopWs.send(
    JSON.stringify({
      type: 'NOTE_UPSERT',
      note: {
        id: 'note_test_1',
        timestampMs: 14200,
        text: '確認亞洲族群 HR 數據',
        tag: 'pearl'
      }
    })
  );
  const syncedNote = await phoneNotePromise;
  assert.equal(syncedNote.note.text, '確認亞洲族群 HR 數據');

  // Phone uploads WAV chunk with delegateToPeerAi -> Laptop gets DELEGATE_AUDIO_AI + Range HTTP 206 works
  const dummyWav = Buffer.alloc(64, 0x52).toString('base64');
  const delegateAudioPromise = waitForWsEvent(laptopWs, (m) => m.type === 'DELEGATE_AUDIO_AI');

  const audioPostRes = await fetch(`${baseHttp}/api/sessions/765432/audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      segmentId: 'seg_test_wav',
      startTimeMs: 5000,
      endTimeMs: 12000,
      base64Audio: dummyWav,
      englishDraft: 'pembrolizumab improved OS',
      needsAi: true,
      delegateToPeerAi: true,
      deviceLabel: 'iPhone 隨身拍'
    })
  });
  const audioPostJson = await audioPostRes.json();
  assert.equal(audioPostJson.delegated, true);

  const delegatedEvent = await delegateAudioPromise;
  assert.equal(delegatedEvent.segmentId, 'seg_test_wav');

  // Verify HTTP 206 Partial Content for iOS/macOS Safari audio playback
  const rangeRes = await fetch(`${baseHttp}${audioPostJson.audioUrl}`, {
    headers: { Range: 'bytes=0-15' }
  });
  assert.equal(rangeRes.status, 206);
  const buf = await rangeRes.arrayBuffer();
  assert.equal(buf.byteLength, 16);

  // Phone uploads Slide with delegateToPeerAi -> Laptop receives DELEGATE_SLIDE_AI
  const delegateSlidePromise = waitForWsEvent(laptopWs, (m) => m.type === 'DELEGATE_SLIDE_AI');
  const dummyJpg = Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64');
  const slideRes = await fetch(`${baseHttp}/api/sessions/765432/slides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slideId: 'slide_test_1',
      timestampMs: 18000,
      base64Image: dummyJpg,
      mimeType: 'image/jpeg',
      needsAi: true,
      delegateToPeerAi: true,
      deviceLabel: 'iPhone 隨身拍'
    })
  });
  const slideJson = await slideRes.json();
  assert.equal(slideJson.delegated, true);
  const delegatedSlide = await delegateSlidePromise;
  assert.equal(delegatedSlide.slideId, 'slide_test_1');

  laptopWs.close();
  phoneWs.close();
  wsHub.closeAll();
  await new Promise((resolve) => server.close(resolve));
});

test('Session management API supports renaming and deleting saved sessions', async () => {
  const { server, wsHub } = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;

  const createRes = await fetch(`${baseHttp}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '腎臟科年會測試場次' })
  });
  assert.equal(createRes.status, 201);
  const { session } = await createRes.json();

  const patchRes = await fetch(`${baseHttp}/api/sessions/${session.roomCode}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '2026 腎臟內科更新專題' })
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.session.title, '2026 腎臟內科更新專題');

  const delRes = await fetch(`${baseHttp}/api/sessions/${session.roomCode}`, {
    method: 'DELETE'
  });
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.deleted, true);

  const listRes = await fetch(`${baseHttp}/api/sessions`);
  const listJson = await listRes.json();
  assert.equal(
    listJson.sessions.some((s) => s.roomCode === session.roomCode),
    false
  );

  wsHub.closeAll();
  await new Promise((resolve) => server.close(resolve));
});

test('Merged session audio export combines recorded WAV segments into a playable WAV file', async () => {
  const { server, wsHub } = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;

  const createRes = await fetch(`${baseHttp}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '腎臟科錄音匯出測試' })
  });
  const { session } = await createRes.json();

  function makeValidWavBase64(pcmBytes) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(36 + pcmBytes, 4);
    header.write('WAVE', 8, 'ascii');
    header.write('fmt ', 12, 'ascii');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'ascii');
    header.writeUInt32LE(pcmBytes, 40);
    return Buffer.concat([header, Buffer.alloc(pcmBytes, 0x11)]).toString('base64');
  }

  for (const [id, start, end] of [
    ['seg_exp_1', 0, 2000],
    ['seg_exp_2', 3000, 5000]
  ]) {
    const upRes = await fetch(`${baseHttp}/api/sessions/${session.roomCode}/audio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segmentId: id,
        startTimeMs: start,
        endTimeMs: end,
        base64Audio: makeValidWavBase64(320),
        englishDraft: 'test segment'
      })
    });
    assert.equal(upRes.status, 200);
  }

  const wavRes = await fetch(`${baseHttp}/api/sessions/${session.roomCode}/audio-export?format=wav`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get('content-type'), 'audio/wav');
  const wavBuf = Buffer.from(await wavRes.arrayBuffer());
  assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wavBuf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wavBuf.length, 44 + 320 + 6400 + 320);

  const mp4Res = await fetch(`${baseHttp}/api/sessions/${session.roomCode}/audio-export`);
  if (mp4Res.status === 200) {
    assert.equal(mp4Res.headers.get('content-type'), 'audio/mp4');
    const mp4Buf = Buffer.from(await mp4Res.arrayBuffer());
    assert.equal(mp4Buf.toString('ascii', 4, 8), 'ftyp');
    assert.ok(mp4Buf.length > 100);
  } else {
    // Offline test environment without ffmpeg binary returns graceful 503
    assert.equal(mp4Res.status, 503);
  }

  // Cleanup test session
  await fetch(`${baseHttp}/api/sessions/${session.roomCode}`, { method: 'DELETE' });

  wsHub.closeAll();
  await new Promise((resolve) => server.close(resolve));
});

test('computeSegmentSliceWindow resolves exact merged timings and legacy cumulative fallback', async () => {
  const { computeSegmentSliceWindow } = await import('../server/sessionStore.js');

  const exactSession = {
    segments: [
      { id: 's1', startTimeMs: 0, endTimeMs: 4000, audioUrl: '/api/sessions/TEST/audio/s1.wav', mergedOffsetMs: 0, mergedDurationMs: 3800 },
      { id: 's2', startTimeMs: 30000, endTimeMs: 35000, audioUrl: '/api/sessions/TEST/audio/s2.wav', mergedOffsetMs: 4000, mergedDurationMs: 5100 }
    ]
  };
  const winExact = computeSegmentSliceWindow(exactSession, 's2.wav');
  assert.deepEqual(winExact, { startMs: 4000, durationMs: 5100, estimated: false });

  const legacySession = {
    segments: [
      { id: 'l1', startTimeMs: 0, endTimeMs: 4000, audioUrl: '/api/sessions/OLD/audio/l1.wav' },
      { id: 'l2', startTimeMs: 30000, endTimeMs: 35000, audioUrl: '/api/sessions/OLD/audio/l2.wav' }
    ]
  };
  const winLegacy = computeSegmentSliceWindow(legacySession, 'l2.wav');
  // l1 (4000ms) + 200ms silence = 4200ms; padded 250ms before and 500ms after
  assert.deepEqual(winLegacy, { startMs: 3950, durationMs: 5750, estimated: true });

  assert.equal(computeSegmentSliceWindow(exactSession, 'missing.wav'), null);
});

test('shouldBlockMp4Overwrite and parseFfmpegDurationMs protect cloud MP4 backups and post-restart stitching', async () => {
  const { shouldBlockMp4Overwrite } = await import('../server/cloudSync.js');
  const { parseFfmpegDurationMs } = await import('../server/sessionStore.js');

  // Layer 1: block shrinking overwrite (e.g., 55 KB demo replacing 9.85 MB lecture)
  assert.equal(shouldBlockMp4Overwrite(9849399, 55687), true);
  assert.equal(shouldBlockMp4Overwrite(1000000, 899999), true);
  // Allow equal, larger, or >= 90% size, or initial upload, or explicit forceOverwrite
  assert.equal(shouldBlockMp4Overwrite(1000000, 900000), false);
  assert.equal(shouldBlockMp4Overwrite(1000000, 1250000), false);
  assert.equal(shouldBlockMp4Overwrite(0, 55687), false);
  assert.equal(shouldBlockMp4Overwrite(9849399, 55687, { forceOverwrite: true }), false);

  // Layer 2: parse ffmpeg stderr duration accurately
  assert.equal(parseFfmpegDurationMs('  Duration: 00:40:12.50, start: 0.000000'), (40 * 60 + 12.5) * 1000);
  assert.equal(parseFfmpegDurationMs('  Duration: 01:05:00.25, bitrate: 48 kb/s'), (3600 + 300 + 0.25) * 1000);
  assert.equal(parseFfmpegDurationMs('no duration here'), null);
});

test('describeGeminiQuotaError classifies RPD, RPM, TPM, and retry delay accurately', async () => {
  const { isGeminiQuotaError, describeGeminiQuotaError } = await import('../public/js/geminiClient.js');

  const rpdErr = new Error('gemini-3.5-flash-lite: Quota exceeded for metric GenerateRequestsPerDayPerProjectPerModel-FreeTier');
  rpdErr.status = 429;
  assert.equal(isGeminiQuotaError(rpdErr), true);
  assert.equal(describeGeminiQuotaError(rpdErr).limitType, 'RPD');

  const rpmErr = new Error('gemini-3.5-flash-lite: Rate limit exceeded (requests per minute). Please retry in 34.2s.');
  rpmErr.status = 429;
  const rpmInfo = describeGeminiQuotaError(rpmErr);
  assert.equal(rpmInfo.limitType, 'RPM');
  assert.equal(rpmInfo.retrySeconds, 35);

  const tpmErr = new Error('RESOURCE_EXHAUSTED: GenerateContentInputTokensPerModelPerMinute exceeded');
  assert.equal(isGeminiQuotaError(tpmErr), true);
  assert.equal(describeGeminiQuotaError(tpmErr).limitType, 'TPM');
});

test('buildModelChain offloads text/vision to Gemma 4 and reserves Gemini chain for audio', async () => {
  const { buildModelChain } = await import('../public/js/geminiClient.js');

  const audioChain = buildModelChain('gemini-3.5-flash-lite', { taskType: 'audio' });
  assert.equal(audioChain[0], 'gemini-3.5-flash-lite');
  assert.equal(audioChain[1], 'gemini-3.1-flash-lite');
  assert.equal(audioChain.includes('gemma-4-26b-a4b-it'), false);

  const visionChain = buildModelChain('gemini-3.5-flash-lite', { taskType: 'text_or_vision' });
  assert.equal(visionChain[0], 'gemma-4-26b-a4b-it');
  assert.equal(visionChain[1], 'gemma-4-31b-it');
  assert.equal(visionChain[2], 'gemini-3.5-flash-lite');

  const summaryChain = buildModelChain('gemini-3.5-flash-lite', { taskType: 'summary' });
  assert.equal(summaryChain[0], 'gemini-3.5-flash-lite');
  assert.equal(summaryChain[summaryChain.length - 2], 'gemma-4-31b-it');
  assert.equal(summaryChain[summaryChain.length - 1], 'gemma-4-26b-a4b-it');
});

test('buildLiveSetupMessage constructs VERBATIM gemini-3.5-transcribe-live setup with deduplicated vocabulary', async () => {
  const { buildLiveSetupMessage, LIVE_TRANSCRIBE_MODEL } = await import('../public/js/liveTranscribeClient.js');

  const autoMsg = buildLiveSetupMessage({
    sourceLang: 'auto',
    keywords: ['eGFR', 'UACR', 'eGFR', '  Finerenone  ', '', 'SGLT2i']
  });
  assert.equal(autoMsg.setup.model, LIVE_TRANSCRIBE_MODEL);
  assert.equal(autoMsg.setup.inputAudioTranscription.mode, 'VERBATIM');
  assert.deepEqual(autoMsg.setup.inputAudioTranscription.languageCodes, []);
  assert.deepEqual(autoMsg.setup.inputAudioTranscription.customVocabulary, [
    'eGFR',
    'UACR',
    'Finerenone',
    'SGLT2i'
  ]);

  const enMsg = buildLiveSetupMessage({ sourceLang: 'en', keywords: [] });
  assert.deepEqual(enMsg.setup.inputAudioTranscription.languageCodes, ['en-US']);
  assert.equal(enMsg.setup.inputAudioTranscription.customVocabulary, undefined);

  const zhMsg = buildLiveSetupMessage({ sourceLang: 'zh', keywords: [] });
  assert.deepEqual(zhMsg.setup.inputAudioTranscription.languageCodes, ['zh-TW']);
});

test('resolveSessionEndedAt and formatSessionTimeMeta display start-end range and legacy fallback', async () => {
  const { resolveSessionEndedAt } = await import('../server/sessionStore.js');
  const { formatSessionTimeMeta } = await import('../public/js/exporter.js');

  assert.equal(
    resolveSessionEndedAt({
      createdAt: '2026-12-10T06:00:00.000Z',
      endedAt: '2026-12-10T07:12:00.000Z'
    }),
    '2026-12-10T07:12:00.000Z'
  );
  assert.equal(
    resolveSessionEndedAt({
      createdAt: '2026-12-10T06:00:00.000Z',
      segments: [
        { id: 'a', createdAt: '2026-12-10T06:05:00.000Z' },
        { id: 'b', createdAt: '2026-12-10T06:45:00.000Z' }
      ]
    }),
    '2026-12-10T06:45:00.000Z'
  );
  assert.equal(
    resolveSessionEndedAt({
      createdAt: '2026-12-10T06:00:00.000Z',
      elapsedMs: 1800000
    }),
    '2026-12-10T06:30:00.000Z'
  );

  // Same-day local timestamps using non-Z local strings so test is timezone-agnostic
  const sameDay = formatSessionTimeMeta(
    '2026-12-10T14:00:00',
    '2026-12-10T21:30:00',
    '2026-12-10T15:12:00'
  );
  assert.equal(sameDay.label, 'Created 12/10 14:00–15:12 · Updated 12/10 21:30');
  assert.ok(sameDay.tooltip.includes('Ended:'));

  const crossDay = formatSessionTimeMeta(
    '2026-12-10T23:30:00',
    '2026-12-11T00:45:00',
    '2026-12-11T00:45:00'
  );
  assert.equal(crossDay.label, 'Created 12/10 23:30–12/11 00:45');
});

test('Empty new sessions stay in memory and only appear in session list once content is added', async () => {
  const { server, wsHub } = createAppServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;

  const createRes = await fetch(`${baseHttp}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '空白不存檔測試場次' })
  });
  assert.equal(createRes.status, 201);
  const { session } = await createRes.json();

  // Before any recording/slide/note, it must NOT clutter GET /api/sessions
  const listBefore = await (await fetch(`${baseHttp}/api/sessions`)).json();
  assert.equal(
    listBefore.sessions.some((s) => s.roomCode === session.roomCode),
    false
  );

  // Adding a recorded audio segment persists it and makes it appear in GET /api/sessions
  const upRes = await fetch(`${baseHttp}/api/sessions/${session.roomCode}/audio`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      segmentId: 'seg_lazy_1',
      startTimeMs: 0,
      endTimeMs: 1500,
      base64Audio: Buffer.alloc(64, 0x00).toString('base64'),
      englishDraft: 'lazy persist test'
    })
  });
  assert.equal(upRes.status, 200);

  const listAfter = await (await fetch(`${baseHttp}/api/sessions`)).json();
  assert.equal(
    listAfter.sessions.some((s) => s.roomCode === session.roomCode),
    true
  );

  await fetch(`${baseHttp}/api/sessions/${session.roomCode}`, { method: 'DELETE' });
  wsHub.closeAll();
  await new Promise((resolve) => server.close(resolve));
});







