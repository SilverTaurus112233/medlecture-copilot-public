const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const RECOMMENDED_GEMINI_MODELS = [
  {
    id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite（免費 500/天・推薦主力：極速音訊轉譯）'
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'gemini-3.1-flash-lite（免費 500/天・主力備援：額度翻倍接力）'
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'gemini-4-hydrogen（免費 20/天・第 4 代通用多模態：適合總結／精譯）'
  },
  {
    id: 'gemini-3.8-flash',
    label: 'gemini-3.8-flash（免費 20/天・高階推理 Flash）'
  },
  {
    id: 'gemini-3.6-flash',
    label: 'gemini-3.6-flash（免費 20/天・進階多模態圖表推理）'
  },
  {
    id: 'gemini-3-flash',
    label: 'gemini-3-flash（免費 20/天・通用備援 Flash）'
  }
];

export function isGeminiQuotaError(err) {
  if (!err) return false;
  if (err.isQuotaError || err.status === 429) return true;
  const text = String(err.message || err);
  return /\b429\b|RESOURCE_EXHAUSTED|quota|rate[\s-]?limit|too many requests|exceeded your current quota/i.test(text);
}

export function describeGeminiQuotaError(err) {
  const rawMsg = String(err?.message || err || '');
  const detailsJson = Array.isArray(err?.rawDetails) ? JSON.stringify(err.rawDetails) : '';
  const combined = `${rawMsg} ${detailsJson}`;

  // Extract retry delay if provided by Google (e.g. "Please retry in 34.5s" or "retryDelay":"35s")
  let retrySeconds = null;
  const retryMatch =
    /retry\s+in\s+(\d+(?:\.\d+)?)\s*s/i.exec(combined) ||
    /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(combined);
  if (retryMatch) {
    const sec = Math.ceil(Number(retryMatch[1]));
    if (Number.isFinite(sec) && sec > 0) retrySeconds = sec;
  }

  let limitType = 'UNKNOWN';
  let limitLabel = 'API 額度／速率上限（HTTP 429）';
  let retryHint = retrySeconds
    ? `建議約 ${retrySeconds} 秒後重試，或前往設定更換 API Key／切換其他模型。`
    : '建議稍候片刻再試，或前往設定更換 API Key／切換其他模型。';

  if (/PerDay|requests?\s*per\s*day|daily|RPD/i.test(combined)) {
    limitType = 'RPD';
    limitLabel = '每日請求次數上限（RPD）';
    retryHint = '此模型今日免費額度已用盡，建議更換 API Key、切換其他模型，或待隔日額度重置後再試。';
  } else if (/InputTokens|TokensPerMinute|tokens?\s*per\s*minute|TPM/i.test(combined)) {
    limitType = 'TPM';
    limitLabel = '每分鐘 Token 流量上限（TPM）';
    retryHint = retrySeconds
      ? `單分鐘音訊／文字流量達上限，建議約 ${retrySeconds} 秒後重試。`
      : '單分鐘音訊／文字流量達上限，稍候約 1 分鐘即可恢復。';
  } else if (/PerMinute|requests?\s*per\s*minute|RPM|rate[\s-]?limit/i.test(combined)) {
    limitType = 'RPM';
    limitLabel = '每分鐘請求次數上限（RPM）';
    retryHint = retrySeconds
      ? `單分鐘請求頻率達上限，建議約 ${retrySeconds} 秒後重試。`
      : '單分鐘請求頻率達上限，稍候約 1 分鐘即可恢復。';
  }

  const rawSummary = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 180);
  return { limitType, limitLabel, retrySeconds, retryHint, rawSummary };
}

/**
 * Automatically migrates deprecated Dec 2026 model IDs (gemini-2.5-flash / gemini-2.5-pro / gemini-2.5-flash-lite)
 * to their official Google AI Studio replacements.
 */
export function normalizeGeminiModel(modelId) {
  const m = String(modelId || '').trim();
  if (!m || m === 'gemini-2.5-flash' || m === 'gemini-2.5-flash-lite') return 'gemini-3.5-flash-lite';
  if (m === 'gemini-2.5-pro') return 'gemini-4-hydrogen';
  return m;
}

const TAIWAN_MEDICAL_SYSTEM_PROMPT = `你是一位具備台灣醫學中心臨床背景的「國際醫學研討會同步口譯與學術筆記專家」。
請嚴格遵守以下台灣醫界繁體中文（zh-TW）翻譯規範：
1. 【強制保留英文專有名詞】：所有藥品學名/商品名（如 Pembrolizumab, Osimertinib, Semaglutide）、臨床試驗代號（如 KEYNOTE-189, ADAURA, DAPA-HF）、基因與生物標記（如 EGFR exon 19 del, PD-L1 TPS ≥ 50%, BRCA1/2, ctDNA）、臨床評估終點與統計數據（如 OS, PFS, mOS, mPFS, ORR, HR, 95% CI, p < 0.001, Grade 3+ irAE, NNT）一律保留英文原文與精確數值，絕不硬翻成中文藥名或縮寫。
2. 【台灣臨床慣用語彙】：採用台灣醫師日常查房與晨會用語（如「病患、隨機對照試驗、世代研究、次族群、中位數、不良反應、標準治療、臨床指引、交叉治療 Crossover」）。嚴禁出現中國大陸醫學譯詞（如「患者獲益、總生存期、無進展生存期、帕博利珠單抗、隊列研究、指南、不良事件」）。
3. 【忠實精準】：數字、小數點、百分比、信賴區間與統計顯著性必須與講者原音或投影片完全一致，不可自行推測竄改。`;

function safeParseJson(rawText) {
  if (!rawText) throw new Error('Gemini 回傳內容為空');
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

function extractNonThoughtText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

const GEMINI_AUDIO_FALLBACKS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash'
];

const GEMMA_TEXT_VISION_MODELS = [
  'gemma-4-26b-a4b-it',
  'gemma-4-31b-it'
];

export function buildModelChain(model, { taskType = 'audio', allowModelFallback = true } = {}) {
  const primaryModel = normalizeGeminiModel(model);
  if (!allowModelFallback) return [primaryModel];
  if (taskType === 'text_or_vision') {
    // Prefer Gemma 4 (14,400 RPD each) to preserve Gemini audio quota; seamlessly fall back to Gemini chain
    return Array.from(new Set([...GEMMA_TEXT_VISION_MODELS, primaryModel, ...GEMINI_AUDIO_FALLBACKS]));
  }
  if (taskType === 'summary') {
    // Prefer Gemini (250K TPM for long transcripts), fall back to Gemma 4 31B/26B if Gemini quota is exhausted
    return Array.from(new Set([primaryModel, ...GEMINI_AUDIO_FALLBACKS, 'gemma-4-31b-it', 'gemma-4-26b-a4b-it']));
  }
  return Array.from(new Set([primaryModel, ...GEMINI_AUDIO_FALLBACKS]));
}

function buildRequestBodyForModel(candidateModel, body) {
  if (!candidateModel.startsWith('gemma-4-')) return body;
  return {
    ...body,
    generationConfig: {
      ...(body.generationConfig || {}),
      thinkingConfig: { thinkingLevel: 'MINIMAL' }
    }
  };
}

async function callGemini({
  apiKey = '',
  useServerProxy = false,
  model = DEFAULT_GEMINI_MODEL,
  body,
  allowModelFallback = true,
  taskType = 'audio'
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey && !useServerProxy) {
    throw new Error('尚未設定 Google Gemini API Key');
  }

  const modelChain = buildModelChain(model, { taskType, allowModelFallback });

  let primaryErr = null;
  let quotaErr = null;
  let lastErr = null;

  for (let mIdx = 0; mIdx < modelChain.length; mIdx++) {
    const candidateModel = modelChain[mIdx];
    const reqBody = buildRequestBodyForModel(candidateModel, body);
    const isGemmaOffload = candidateModel.startsWith('gemma-4-') && taskType === 'text_or_vision';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let res;
        if (!cleanKey && useServerProxy) {
          res = await fetch('/api/gemini/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: candidateModel, payload: reqBody })
          });
        } else {
          const url = `${GEMINI_BASE}/${encodeURIComponent(candidateModel)}:generateContent`;
          res = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': cleanKey
            },
            body: JSON.stringify(reqBody)
          });
        }

        if (!res.ok) {
          const errPayload = await res.json().catch(() => ({}));
          const msg = errPayload?.error?.message || errPayload?.error || `HTTP ${res.status}`;
          const errObj = new Error(`${candidateModel}: ${msg}`);
          errObj.status = res.status;
          errObj.rawDetails = errPayload?.error?.details || null;
          errObj.isQuotaError =
            res.status === 429 ||
            errPayload?.error?.status === 'RESOURCE_EXHAUSTED' ||
            isGeminiQuotaError(errObj);

          if (errObj.isQuotaError && !quotaErr) {
            quotaErr = errObj;
          }

          // 404 / model restricted -> immediately try next fallback model
          if (res.status === 404 || /deprecated|not found|not supported|no longer available/i.test(msg)) {
            if (!isGemmaOffload && !primaryErr) primaryErr = errObj;
            lastErr = errObj;
            break;
          }

          // 429 / 503: skip immediately to next fallback model on daily RPD exhaustion; brief backoff for transient RPM/503
          if (res.status === 429 || res.status === 503) {
            if (!isGemmaOffload && !primaryErr) primaryErr = errObj;
            lastErr = errObj;
            const hasMoreFallbacks = mIdx < modelChain.length - 1;
            if (isGemmaOffload && hasMoreFallbacks) {
              break;
            }
            if (res.status === 429 && hasMoreFallbacks && describeGeminiQuotaError(errObj).limitType === 'RPD') {
              break;
            }
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 1400));
              continue;
            }
            break;
          }

          throw errObj;
        }

        const data = await res.json();
        const text = extractNonThoughtText(data);
        if (!text) {
          throw new Error('模型未回傳有效文字結果');
        }
        return { text, usedModel: candidateModel };
      } catch (err) {
        if (!isGemmaOffload && !primaryErr) primaryErr = err;
        if (isGeminiQuotaError(err) && !quotaErr) quotaErr = err;
        lastErr = err;
        if (attempt === 0 && !isGemmaOffload && /network|fetch/i.test(err.message)) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        // Auth / 400 schema errors shouldn't loop through every model unnecessarily if key is invalid
        if (/API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(err.message)) {
          throw err;
        }
        break;
      }
    }
  }

  throw quotaErr || primaryErr || lastErr || new Error('Gemini API 呼叫失敗');
}

export async function verifyGeminiKey({ apiKey, useServerProxy = false, model = DEFAULT_GEMINI_MODEL }) {
  const { text, usedModel } = await callGemini({
    apiKey,
    useServerProxy,
    model,
    allowModelFallback: false,
    body: {
      contents: [{ role: 'user', parts: [{ text: 'Return JSON: {"ok": true}' }] }],
      generationConfig: {
        maxOutputTokens: 64,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: { ok: { type: 'BOOLEAN' } },
          required: ['ok']
        }
      }
    }
  });
  const parsed = safeParseJson(text);
  return { ok: Boolean(parsed?.ok), usedModel };
}

export async function extractAbstractKeywords({
  apiKey,
  useServerProxy = false,
  model = DEFAULT_GEMINI_MODEL,
  title,
  specialtyLabel,
  abstractText
}) {
  const prompt = `請從以下醫學演講標題與摘要中，抽取出最重要的 15~45 個英文醫學專有名詞、藥名、基因標記、臨床試驗名稱與關鍵縮寫，以提升後續語音辨識準確率。
科別：${specialtyLabel || '一般醫學'}
講題：${title || ''}
摘要內容：
${abstractText || ''}`;

  const { text } = await callGemini({
    apiKey,
    useServerProxy,
    model,
    taskType: 'text_or_vision',
    body: {
      systemInstruction: { parts: [{ text: TAIWAN_MEDICAL_SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            keywords: { type: 'ARRAY', items: { type: 'STRING' } }
          },
          required: ['keywords']
        }
      }
    }
  });
  const parsed = safeParseJson(text);
  return Array.isArray(parsed.keywords) ? parsed.keywords : [];
}

export async function transcribeAndTranslateChunk({
  apiKey,
  useServerProxy = false,
  model = DEFAULT_GEMINI_MODEL,
  base64Wav,
  mimeType = 'audio/wav',
  sourceLangMode = 'auto',
  lectureMeta = {},
  recentSegments = [],
  draftHint = ''
}) {
  const cleanBase64 = base64Wav.replace(/^data:[^;]+;base64,/, '');
  const contextLines = recentSegments
    .slice(-3)
    .map((s) => `- EN: ${s.english}\n  ZH: ${s.zhTw}`)
    .join('\n');

  const keywordsStr = (lectureMeta.keywords || []).slice(0, 120).join(', ');
  const langInstruction =
    sourceLangMode === 'zh'
      ? '【語言模式：華語／台灣醫界中英夾雜演講】講者主要以中文（常夾雜大量英文醫學名詞、藥名與縮寫）演講。請將 zhTw 輸出為「去除口語贅字、精確還原所有英文藥名與醫學縮寫拼字的台灣繁體中文逐字稿」（絕不可將英文藥名寫成同音中文字），並將 english 輸出為對應的「專業國際醫學英文翻譯 (Academic Medical English)」。'
      : sourceLangMode === 'en'
      ? '【語言模式：英文演講】講者以英文演講。請將 english 輸出為精確校正後的英文逐字稿，zhTw 輸出為台灣醫界慣用繁體中文翻譯。'
      : '【語言模式：中英雙向自動偵測】請自動判斷原音語言：(A) 若講者講英文（或其他外語），english 輸出精確英文逐字稿，zhTw 輸出台灣醫界慣用繁體中文翻譯；(B) 若講者講中文或台灣醫師中英夾雜口語（如座長開場、國內學會演講或 Q&A），zhTw 輸出精確校正後的台灣醫學繁體中文逐字稿（將口中唸到的英文藥名與縮寫還原為正確英文拼字），english 輸出對應的專業醫學英文翻譯。';

  const userPrompt = `請直接聆聽這段醫學會現場原音，完成高精準醫學雙語轉寫與翻譯。
若這段音訊完全只有空白背景雜音、咳嗽聲、掌聲或無任何人類語音內容，請將 isSpeech 設為 false；只要有任何英文、中文或中英夾雜語音，isSpeech 必須設為 true。

${langInstruction}

【本場演講背景與動態醫學詞庫（請優先對照拼字）】
- 講題：${lectureMeta.title || '醫學專題演講'}
- 講者：${lectureMeta.speaker || '未知'}
- 預載與投影片關鍵詞庫：${keywordsStr || 'OS, PFS, HR, 95% CI'}
${contextLines ? `\n【前幾句上下文（供語意連貫參考，請勿重複輸出前文）】\n${contextLines}` : ''}
${draftHint ? `\n【瀏覽器初步聽寫草稿參考（僅供輔助，可能有同音誤植，請以原音與醫學詞庫為準）】：${draftHint}` : ''}`;

  const { text, usedModel } = await callGemini({
    apiKey,
    useServerProxy,
    model,
    body: {
      systemInstruction: { parts: [{ text: TAIWAN_MEDICAL_SYSTEM_PROMPT }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType, data: cleanBase64 } },
            { text: userPrompt }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isSpeech: { type: 'BOOLEAN' },
            detectedLang: { type: 'STRING' },
            english: { type: 'STRING' },
            zhTw: { type: 'STRING' },
            preservedTerms: { type: 'ARRAY', items: { type: 'STRING' } },
            newKeywords: { type: 'ARRAY', items: { type: 'STRING' } }
          },
          required: ['isSpeech', 'english', 'zhTw', 'preservedTerms', 'newKeywords']
        }
      }
    }
  });

  return { ...safeParseJson(text), usedModel };
}

/**
 * Translates a finalized utterance from Gemini 3.5 Transcribe Live into Taiwan medical zh-TW
 * using Gemma 4 26B/31B first (28,800 RPD combined) with seamless fallback to Gemini chain.
 */
export async function translateTranscriptWithGemma({
  apiKey,
  useServerProxy = false,
  model = DEFAULT_GEMINI_MODEL,
  transcriptText,
  sourceLangMode = 'auto',
  lectureMeta = {},
  recentSegments = []
}) {
  const cleanText = String(transcriptText || '').trim();
  if (!cleanText) {
    return { isSpeech: false, english: '', zhTw: '', preservedTerms: [], newKeywords: [] };
  }

  const vocab = (lectureMeta.keywords || []).slice(0, 80).join(', ');
  const contextLines = recentSegments
    .slice(-3)
    .map((s) => `EN: ${s.english}\nZH: ${s.zhTw}`)
    .join('\n---\n');

  const langDirective =
    sourceLangMode === 'en'
      ? '【語言設定：外賓英文演講】輸入為英文逐字稿，請校正醫學拼字並翻譯為台灣醫界慣用繁體中文（zh-TW）。'
      : sourceLangMode === 'zh'
      ? '【語言設定：台灣中文／中英夾雜演講】輸入為中文或中英夾雜逐字稿，請將 zhTw 校正為流暢的台灣醫界繁體中文（保留英文藥名、臨床試驗與統計縮寫原文），並在 english 欄位提供簡潔專業的英文醫療對照譯文。'
      : '【語言設定：自動雙向切換（中／英／中英夾雜）】請自動判斷輸入語種：若以英文為主，english 放校正後英文原文、zhTw 放台灣醫界繁體中文翻譯；若以中文為主（含中英夾雜），zhTw 放校正後台灣醫界繁體中文、english 放精準英文醫療對照。';

  const prompt = `請將以下即時聽寫定稿的醫學演講句子，整理並翻譯為雙語醫學筆記 JSON。
${langDirective}

場次講題：${lectureMeta.title || '醫學會演講'}
講者：${lectureMeta.speaker || '未指定'}
本場醫學詞庫（請優先對齊以下藥名、試驗代號與專有名詞拼字）：
${vocab || '（無）'}

${contextLines ? `前幾句上下文（僅供語意連貫參考，請勿重複翻譯）：\n${contextLines}\n` : ''}
【本句聽寫定稿】：
${cleanText}

請嚴格輸出 JSON：
- isSpeech: 若為純雜訊或無意義語助詞設為 false，正常演講設為 true。
- detectedLang: "en" | "zh" | "mixed"
- english: 校正後英文原文（若原話為中文則放英文醫療對照）。
- zhTw: 台灣醫界慣用繁體中文翻譯（保留藥名、試驗代號、eGFR/UACR/OS/PFS/HR/95% CI 原文，嚴禁陸譯）。
- preservedTerms: 本句保留的關鍵英文醫學專有名詞陣列。
- newKeywords: 本句新出現值得加入詞庫的醫學專有名詞（最多 3 個）。`;

  const { text, usedModel } = await callGemini({
    apiKey,
    useServerProxy,
    model,
    taskType: 'text_or_vision',
    body: {
      systemInstruction: { parts: [{ text: TAIWAN_MEDICAL_SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            isSpeech: { type: 'BOOLEAN' },
            detectedLang: { type: 'STRING' },
            english: { type: 'STRING' },
            zhTw: { type: 'STRING' },
            preservedTerms: { type: 'ARRAY', items: { type: 'STRING' } },
            newKeywords: { type: 'ARRAY', items: { type: 'STRING' } }
          },
          required: ['isSpeech', 'english', 'zhTw', 'preservedTerms', 'newKeywords']
        }
      }
    }
  });

  return { ...safeParseJson(text), usedModel };
}

export async function analyzeSlideWithGemini({
  apiKey,
  useServerProxy = false,
  model = DEFAULT_GEMINI_MODEL,
  base64Image,
  mimeType = 'image/jpeg',
  lectureMeta = {}
}) {
  const cleanBase64 = base64Image.replace(/^data:[^;]+;base64,/, '');
  const prompt = `這是剛在醫學會現場拍攝/擷取的演講投影片 (Slide)。
場次講題：${lectureMeta.title || '醫學演講'}
請解析這張投影片並輸出：
1. title：投影片核心標題（精簡清楚）。
2. keyPoints：2~4 點台灣醫界慣用繁體中文重點摘要（若為 Kaplan-Meier curve、Forest plot 或數據表，請精確列出試驗組別、mOS/mPFS、HR、95% CI、p-value 等核心數字）。
3. extractedTerms：投影片上出現的英文藥名、臨床試驗名稱、基因標記或關鍵醫學縮寫（最多 15 個，將自動補入後續語音辨識詞庫）。`;

  const { text, usedModel } = await callGemini({
    apiKey,
    useServerProxy,
    model,
    taskType: 'text_or_vision',
    body: {
      systemInstruction: { parts: [{ text: TAIWAN_MEDICAL_SYSTEM_PROMPT }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType, data: cleanBase64 } },
            { text: prompt }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            keyPoints: { type: 'ARRAY', items: { type: 'STRING' } },
            extractedTerms: { type: 'ARRAY', items: { type: 'STRING' } }
          },
          required: ['title', 'keyPoints', 'extractedTerms']
        }
      }
    }
  });

  return { ...safeParseJson(text), usedModel };
}

export async function generateLectureSummary({
  apiKey,
  useServerProxy = false,
  model = DEFAULT_GEMINI_MODEL,
  session,
  formatMsFn
}) {
  const fmt =
    formatMsFn ||
    ((ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`);

  const transcriptLines = (session.segments || [])
    .map((s) => `[${fmt(s.startTimeMs)}] ${s.starred ? '⭐ ' : ''}${s.questionFlag ? '❓ ' : ''}EN: ${s.english}\nZH: ${s.zhTw}`)
    .join('\n\n');

  const slideLines = (session.slides || [])
    .map((sl) => `[${fmt(sl.timestampMs)}] Slide: ${sl.title} — ${(sl.keyPoints || []).join('；')}`)
    .join('\n');

  const noteLines = (session.notes || [])
    .map((n) => `[${fmt(n.timestampMs)}] (${n.tag || 'note'}) ${n.text}`)
    .join('\n');

  const prompt = `請將以下完整的醫學會演講雙語時間軸逐字稿、拍攝投影片解析、以及醫師個人標記與筆記，整合成一份可直接用於「科內晨會報告 / Journal Club」的高品質結構化重點整理（台灣醫界繁體中文，保留關鍵英文藥名、試驗代號與統計數據）。

【演講資訊】
講題：${session.title || ''}
講者：${session.speaker || ''}
摘要背景：${session.abstractText || '無'}

【雙語時間軸逐字稿】
${transcriptLines || '（尚無逐字稿）'}

【投影片重點】
${slideLines || '（無投影片）'}

【聽講醫師個人筆記與重點標記】
${noteLines || '（無個人筆記）'}`;

  const { text, usedModel } = await callGemini({
    apiKey,
    useServerProxy,
    model,
    taskType: 'summary',
    body: {
      systemInstruction: { parts: [{ text: TAIWAN_MEDICAL_SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            executiveSummary: { type: 'STRING' },
            takeHomeMessages: { type: 'ARRAY', items: { type: 'STRING' } },
            clinicalTrials: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  trialAndRegimen: { type: 'STRING' },
                  population: { type: 'STRING' },
                  keyData: { type: 'STRING' },
                  clinicalImplication: { type: 'STRING' }
                },
                required: ['trialAndRegimen', 'population', 'keyData', 'clinicalImplication']
              }
            },
            actionItemsAndNotes: { type: 'ARRAY', items: { type: 'STRING' } }
          },
          required: ['executiveSummary', 'takeHomeMessages', 'clinicalTrials', 'actionItemsAndNotes']
        }
      }
    }
  });

  return {
    ...safeParseJson(text),
    modelUsed: usedModel,
    generatedAt: new Date().toISOString()
  };
}
