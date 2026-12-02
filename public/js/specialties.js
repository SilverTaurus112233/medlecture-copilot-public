export const MEDICAL_SPECIALTIES = [
  {
    id: 'nephrology',
    label: '腎臟內科 / 透析醫學 (Nephrology & Dialysis)',
    keywords: [
      'eGFR', 'UACR', 'UPCR', 'CKD', 'ESKD', 'AKI', 'CRRT', 'CVVHDF', 'HD', 'HDF', 'PD', 'Kt/V', 'URR',
      'SGLT2i', 'Dapagliflozin', 'Empagliflozin', 'Finerenone', 'Semaglutide', 'Sparsentan', 'Iptacopan',
      'Vadadustat', 'Roxadustat', 'Etelcalcetide', 'Patiromer', 'SZC', 'IgAN', 'FSGS', 'Lupus Nephritis',
      'DAPA-CKD', 'EMPA-KIDNEY', 'FIDELIO-DKD', 'FLOW', 'KDIGO Guideline', 'AVF', 'AVG', 'SHPT'
    ]
  },
  {
    id: 'oncology',
    label: '腫瘤內科 / 血液腫瘤 (Oncology)',
    keywords: [
      'OS', 'PFS', 'mPFS', 'mOS', 'ORR', 'DCR', 'DoR', 'HR', '95% CI', 'p-value',
      'PD-L1', 'TPS', 'CPS', 'TMB', 'EGFR', 'ALK', 'ROS1', 'KRAS G12C', 'BRAF V600E',
      'HER2', 'BRCA1/2', 'ctDNA', 'MRD', 'NGS', 'Grade 3+ TRAE', 'irAE',
      'Pembrolizumab', 'Nivolumab', 'Atezolizumab', 'Durvalumab', 'Osimertinib',
      'Trastuzumab deruxtecan', 'T-DXd', 'KEYNOTE-189', 'ADAURA', 'FLAURA2', 'DESTINY-Breast04'
    ]
  },
  {
    id: 'cardiology',
    label: '心臟血管內科 (Cardiology)',
    keywords: [
      'MACE', 'HFrEF', 'HFmrEF', 'HFpEF', 'LVEF', 'NT-proBNP', 'eGFR', 'HR', '95% CI', 'NNT',
      'SGLT2i', 'ARNI', 'Sacubitril/Valsartan', 'Dapagliflozin', 'Empagliflozin',
      'Semaglutide', 'Finerenone', 'PCSK9i', 'Inclisiran', 'AF', 'DOAC', 'TAVR', 'PCI', 'DES',
      'DAPA-HF', 'EMPEROR-Preserved', 'SELECT', 'PARADIGM-HF', 'STEP-HFpEF', 'GDMT'
    ]
  },
  {
    id: 'endocrinology',
    label: '內分泌暨新陳代謝科 (Endocrinology)',
    keywords: [
      'HbA1c', 'TIR', 'CGM', 'FPG', 'HOMA-IR', 'BMI', 'UACR', 'eGFR', 'MASH', 'MASLD',
      'GLP-1 RA', 'GIP/GLP-1', 'Tirzepatide', 'Semaglutide', 'Retatrutide', 'SGLT2i',
      'SURMOUNT-1', 'SURPASS', 'SUSTAIN', 'FLOW', 'CREDENCE', 'CVOT', 'Hypoglycemia'
    ]
  },
  {
    id: 'pulmonology',
    label: '胸腔暨重症醫學科 (Pulmonology & ICU)',
    keywords: [
      'ARDS', 'COPD', 'FEV1', 'FVC', 'DLCO', 'SpO2', 'PaO2/FiO2', 'PEEP', 'ECMO',
      'Dupilumab', 'Tezepelumab', 'Benralizumab', 'Mepolizumab', 'Nintedanib', 'Pirfenidone',
      'IPF', 'ILD', 'AECOPD', 'Eosinophils', 'FeNO', 'GOLD Guideline', 'BOREAS', 'NAVIGATOR'
    ]
  },
  {
    id: 'neurology',
    label: '神經內科 (Neurology)',
    keywords: [
      'NIHSS', 'mRS', 'EVT', 'tPA', 'Tenecteplase', 'ASPECTS', 'LVO', 'ICH',
      'Lecanemab', 'Donanemab', 'Amyloid-beta', 'PET SUVR', 'CDR-SB', 'ARIA-E', 'ARIA-H',
      'Clarity AD', 'TRAILBLAZER-ALZ 2', 'EDSS', 'Ocrelizumab', 'NMOSD', 'Myasthenia Gravis'
    ]
  },
  {
    id: 'gastroenterology',
    label: '胃腸肝膽科 (GI & Hepatology)',
    keywords: [
      'HCC', 'HBV', 'HCV', 'FIB-4', 'LSM', 'MASH', 'Resmetirom', 'MAESTRO-NASH',
      'IBD', 'Ulcerative Colitis', 'Crohn Disease', 'Vedolizumab', 'Ustekinumab', 'Risankizumab',
      'Upadacitinib', 'Atezolizumab + Bevacizumab', 'IMbrave150', 'HIMALAYA', 'Endoscopic Remission'
    ]
  },
  {
    id: 'rheumatology_id',
    label: '風濕免疫與感染科 (Rheum & ID)',
    keywords: [
      'ACR20/50/70', 'DAS28-CRP', 'SLEDAI', 'ASDAS', 'bDMARD', 'tsDMARD', 'JAKi',
      'Anifrolumab', 'Belimumab', 'Secukinumab', 'Bimekizumab', 'ANCA Vasculitis', 'Avacopan',
      'MDRO', 'CRE', 'MRSA', 'Cefiderocol', 'Ceftazidime-Avibactam', 'MIC', 'PK/PD'
    ]
  }
];

export function getSpecialtyById(id) {
  return MEDICAL_SPECIALTIES.find((s) => s.id === id) || MEDICAL_SPECIALTIES[0];
}

export const DEMO_LECTURE_META = {
  title: 'ASCO Plenary: Optimizing First-Line Chemo-Immunotherapy in Metastatic Non-Squamous NSCLC',
  speaker: 'Prof. Sarah Mitchell, MD, PhD (Dana-Farber Cancer Institute)',
  specialty: 'oncology',
  abstractText:
    'Long-term 5-year follow-up of KEYNOTE-189 evaluating pembrolizumab plus pemetrexed-platinum in metastatic non-squamous NSCLC without sensitizing EGFR or ALK alterations, including outcomes stratified by PD-L1 TPS and management of immune-related adverse events (irAEs).'
};

export const DEMO_SEGMENTS = [
  {
    offsetStartMs: 2000,
    offsetEndMs: 10500,
    english:
      'Good morning colleagues. Today we review the updated 5-year survival outcomes from KEYNOTE-189 in treatment-naive metastatic non-squamous NSCLC without EGFR or ALK mutations.',
    zhTw:
      '各位同道早安。今天我們將回顧 KEYNOTE-189 的最新五年存活結果，針對未曾接受治療、且無 EGFR 或 ALK 敏感性突變的轉移性非鱗狀 NSCLC 病患。',
    preservedTerms: ['KEYNOTE-189', 'NSCLC', 'EGFR', 'ALK']
  },
  {
    offsetStartMs: 11500,
    offsetEndMs: 21800,
    english:
      'Adding pembrolizumab to pemetrexed and platinum chemotherapy doubled median OS to 22.0 months versus 10.6 months with placebo, achieving a hazard ratio of 0.60 with a 95% CI of 0.50 to 0.72.',
    zhTw:
      '在 Pemetrexed 與 Platinum 化療組合中加入 Pembrolizumab，使中位數 OS 倍增至 22.0 個月（安慰劑組為 10.6 個月），HR 達 0.60（95% CI 0.50–0.72）。',
    preservedTerms: ['Pembrolizumab', 'Pemetrexed', 'Platinum', 'OS', 'HR 0.60', '95% CI']
  },
  {
    offsetStartMs: 23000,
    offsetEndMs: 32500,
    triggerDemoSlide: true,
    english:
      'As shown on this Kaplan-Meier slide, the 5-year OS rate reached 19.4% in the pembrolizumab arm despite a 57.3% effective crossover rate from chemotherapy to subsequent anti-PD-1 or anti-PD-L1 monotherapy.',
    zhTw:
      '如這張 Kaplan-Meier 投影片所示，儘管化療對照組有高達 57.3% 的病患後續交叉 (Crossover) 接受二線 anti-PD-1 或 anti-PD-L1 單藥治療，Pembrolizumab 組的五年 OS 率仍達到 19.4%。',
    preservedTerms: ['Kaplan-Meier', 'OS', 'Pembrolizumab', 'Crossover', 'anti-PD-1', 'anti-PD-L1']
  },
  {
    offsetStartMs: 34000,
    offsetEndMs: 44000,
    english:
      'Importantly, even in the PD-L1 TPS less than 1% subgroup, median PFS and OS favored chemo-immunotherapy with an OS HR of 0.55, though clinicians must vigilantly monitor Grade 3 or higher pneumonitis and nephritis.',
    zhTw:
      '值得注意的是，即使在 PD-L1 TPS < 1% 的次族群中，中位數 PFS 與 OS 依然傾向支持化療合併免疫治療（OS HR 0.55）；但臨床醫師仍須密切監測 Grade 3 以上的免疫相關肺炎 (Pneumonitis) 與腎炎 (Nephritis) 等不良反應。',
    preservedTerms: ['PD-L1 TPS < 1%', 'PFS', 'OS', 'HR 0.55', 'Grade 3', 'Pneumonitis', 'Nephritis']
  },
  {
    offsetStartMs: 45500,
    offsetEndMs: 54000,
    english:
      '[Moderator Q&A — Translated to EN] In clinical practice in Taiwan, once NGS rules out EGFR and ALK mutations in patients with baseline liver metastases, do you still recommend upfront Pembrolizumab plus Pemetrexed-Platinum?',
    zhTw:
      '【座長中文提問・中英夾雜精修】請問在台灣臨床實務上，若病患經 NGS 排除 EGFR 與 ALK 突變且合併 Liver Metastases，第一線是否仍建議直接使用 Pembrolizumab 合併 Pemetrexed-Platinum？',
    preservedTerms: ['NGS', 'EGFR', 'ALK', 'Liver Metastases', 'Pembrolizumab', 'Pemetrexed-Platinum']
  }
];

/**
 * Generates a real playable 16kHz Mono WAV Base64 clip with gentle spoken-cadence formant tones
 * so single-utterance audio replay works out-of-the-box during interactive demo rehearsals.
 */
export function createDemoSpeechWavBase64(durationSec = 2.6, seedFreq = 195) {
  const sampleRate = 16000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Syllable-like cadence envelope
    const syllableEnv = Math.max(0, Math.sin(t * Math.PI * 3.8)) * Math.exp(-t * 0.25);
    const fadeEdge = Math.min(1, i / 400, (numSamples - i) / 600);
    const f0 = seedFreq + 22 * Math.sin(t * 4.5);
    const sample =
      syllableEnv *
      fadeEdge *
      0.24 *
      (0.65 * Math.sin(2 * Math.PI * f0 * t) +
        0.25 * Math.sin(2 * Math.PI * f0 * 2 * t) +
        0.1 * Math.sin(2 * Math.PI * f0 * 3 * t));
    const pcm = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, pcm < 0 ? pcm * 0x8000 : pcm * 0x7fff, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Renders an authentic Kaplan-Meier clinical trial conference slide on an offscreen <canvas>
 */
export function createDemoSlideDataUrl() {
  const canvas = document.createElement('canvas');
  canvas.width = 1120;
  canvas.height = 630;
  const ctx = canvas.getContext('2d');

  // Slide dark navy clinical background
  ctx.fillStyle = '#0c1622';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Header bar
  ctx.fillStyle = '#132436';
  ctx.fillRect(0, 0, canvas.width, 86);
  ctx.fillStyle = '#26b8b8';
  ctx.fillRect(0, 83, canvas.width, 3);

  ctx.fillStyle = '#f1f5f9';
  ctx.font = 'bold 27px sans-serif';
  ctx.fillText('KEYNOTE-189: 5-Year Overall Survival (ITT Non-Squamous NSCLC)', 42, 48);
  ctx.fillStyle = '#94a3b8';
  ctx.font = '16px sans-serif';
  ctx.fillText('Pembrolizumab + Pemetrexed-Platinum vs Placebo + Pemetrexed-Platinum', 42, 72);

  // Plot axes
  const ox = 100;
  const oy = 470;
  const pw = 620;
  const ph = 310;

  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1;
  for (let pct = 0; pct <= 100; pct += 20) {
    const y = oy - (pct / 100) * ph;
    ctx.beginPath();
    ctx.moveTo(ox, y);
    ctx.lineTo(ox + pw, y);
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '14px monospace';
    ctx.fillText(`${pct}%`, ox - 46, y + 5);
  }

  for (let mo = 0; mo <= 60; mo += 12) {
    const x = ox + (mo / 60) * pw;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '14px monospace';
    ctx.fillText(`${mo}`, x - 8, oy + 26);
  }
  ctx.fillText('Months since Randomization', ox + 205, oy + 54);

  // KM Curve 1: Pembrolizumab + Chemo
  const ptsPembro = [
    [0, 100], [6, 84], [12, 70], [18, 57], [22, 50], [30, 39], [36, 31], [48, 23], [60, 19.4]
  ];
  ctx.strokeStyle = '#26b8b8';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ptsPembro.forEach(([m, s], idx) => {
    const x = ox + (m / 60) * pw;
    const y = oy - (s / 100) * ph;
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // KM Curve 2: Placebo + Chemo
  const ptsPlacebo = [
    [0, 100], [6, 72], [10.6, 50], [18, 36], [24, 26], [36, 17], [48, 13], [60, 11.3]
  ];
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = 3.5;
  ctx.setLineDash([8, 5]);
  ctx.beginPath();
  ptsPlacebo.forEach(([m, s], idx) => {
    const x = ox + (m / 60) * pw;
    const y = oy - (s / 100) * ph;
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.setLineDash([]);

  // Stats callout box on right
  ctx.fillStyle = '#152538';
  ctx.strokeStyle = '#29435c';
  ctx.lineWidth = 1.5;
  ctx.fillRect(760, 135, 320, 335);
  ctx.strokeRect(760, 135, 320, 335);

  ctx.fillStyle = '#26b8b8';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText('Primary Endpoint: OS', 784, 175);

  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 28px monospace';
  ctx.fillText('HR 0.60', 784, 218);
  ctx.font = '16px monospace';
  ctx.fillStyle = '#cbd5e1';
  ctx.fillText('95% CI: 0.50 – 0.72', 784, 245);
  ctx.fillText('p < 0.0001', 784, 270);

  ctx.fillStyle = '#26b8b8';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('■ Pembro + Pem-Plat (n=410)', 784, 318);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '15px monospace';
  ctx.fillText('  mOS: 22.0 mo | 5-yr OS: 19.4%', 784, 342);

  ctx.fillStyle = '#f59e0b';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('■ Placebo + Pem-Plat (n=206)', 784, 384);
  ctx.fillStyle = '#e2e8f0';
  ctx.font = '15px monospace';
  ctx.fillText('  mOS: 10.6 mo | 5-yr OS: 11.3%', 784, 408);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '14px sans-serif';
  ctx.fillText('Effective crossover rate: 57.3%', 784, 446);

  return canvas.toDataURL('image/jpeg', 0.88);
}
