export function formatTimestamp(ms) {
  const safe = Math.max(0, Math.floor((ms || 0) / 1000));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatWallClock(iso, { withSeconds = true } = {}) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (!withSeconds) return `${hh}:${mm}`;
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatShortDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mo}/${day} ${hh}:${mm}`;
}

export function formatFullDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${yyyy}/${mo}/${day} ${formatWallClock(iso)}`;
}

export function formatSessionTimeMeta(createdAt, updatedAt, endedAt = null) {
  const cShort = formatShortDateTime(createdAt);
  const eShort = formatShortDateTime(endedAt);
  const uShort = formatShortDateTime(updatedAt);
  const cFull = formatFullDateTime(createdAt);
  const eFull = formatFullDateTime(endedAt);
  const uFull = formatFullDateTime(updatedAt);

  let createdPart = '';
  if (cShort && eShort && cShort !== eShort) {
    const sameDay = cShort.slice(0, 5) === eShort.slice(0, 5);
    createdPart = `Created ${cShort}–${sameDay ? eShort.slice(6) : eShort}`;
  } else if (cShort) {
    createdPart = `Created ${cShort}`;
  }

  let label = '';
  if (createdPart && uShort && uShort !== cShort && uShort !== eShort) {
    label = `${createdPart} · Updated ${uShort}`;
  } else if (createdPart) {
    label = createdPart;
  } else if (uShort) {
    label = `Updated ${uShort}`;
  }

  const tooltipParts = [];
  if (cFull) tooltipParts.push(`Created: ${cFull}`);
  if (eFull && eFull !== cFull) tooltipParts.push(`Ended: ${eFull}`);
  if (uFull) tooltipParts.push(`Updated: ${uFull}`);
  return { label, tooltip: tooltipParts.join(' | ') };
}

function formatCombinedTimestamp(ms, iso) {
  const elapsed = formatTimestamp(ms);
  const wall = formatWallClock(iso);
  return wall ? `${elapsed} · ${wall}` : elapsed;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildMarkdownReport(session) {
  const lines = [];
  lines.push(`# ${session.title || '醫學演講筆記'}`);
  lines.push('');
  if (session.speaker) lines.push(`- **講者 (Speaker)**：${session.speaker}`);
  lines.push(`- **場次房號**：\`${session.displayCode || session.roomCode}\``);
  const { label: sessionTimeLabel } = formatSessionTimeMeta(
    session.createdAt,
    session.updatedAt,
    session.endedAt
  );
  if (sessionTimeLabel) lines.push(`- **場次時間**：${sessionTimeLabel}`);
  lines.push(`- **匯出時間**：${new Date().toLocaleString('zh-TW')}`);
  if (session.keywords?.length) {
    lines.push(`- **本場關鍵詞庫**：${session.keywords.map((k) => `\`${k}\``).join(', ')}`);
  }
  lines.push('');

  if (session.summary) {
    lines.push('## 一、演講核心總結 (Executive Summary)');
    lines.push('');
    lines.push(session.summary.executiveSummary || '');
    lines.push('');

    if (session.summary.takeHomeMessages?.length) {
      lines.push('### Take-Home Messages');
      for (const msg of session.summary.takeHomeMessages) {
        lines.push(`- ${msg}`);
      }
      lines.push('');
    }

    if (session.summary.clinicalTrials?.length) {
      lines.push('### 關鍵臨床試驗與數據彙整');
      lines.push('');
      lines.push('| 試驗 / 處方 (Trial & Regimen) | 族群 (Population) | 關鍵數據 (Key Data) | 臨床意義 (Implication) |');
      lines.push('| :--- | :--- | :--- | :--- |');
      for (const t of session.summary.clinicalTrials) {
        lines.push(
          `| ${t.trialAndRegimen || '-'} | ${t.population || '-'} | ${t.keyData || '-'} | ${t.clinicalImplication || '-'} |`
        );
      }
      lines.push('');
    }

    if (session.summary.actionItemsAndNotes?.length) {
      lines.push('### 個人筆記整合與待查證事項');
      for (const item of session.summary.actionItemsAndNotes) {
        lines.push(`- [ ] ${item}`);
      }
      lines.push('');
    }
  }

  if (session.notes?.length) {
    lines.push('## 二、時間軸個人筆記彙整');
    lines.push('');
    for (const n of session.notes) {
      const icon = n.tag === 'pearl' ? '⭐' : n.tag === 'question' ? '❓' : '📝';
      lines.push(`- **[${formatCombinedTimestamp(n.timestampMs, n.createdAt)}] ${icon}** ${n.text}`);
    }
    lines.push('');
  }

  lines.push('## 三、完整時間軸雙語逐字稿與投影片');
  lines.push('');

  // Merge segments and slides chronologically
  const events = [
    ...(session.segments || []).map((s) => ({ kind: 'segment', ts: s.startTimeMs, data: s })),
    ...(session.slides || []).map((sl) => ({ kind: 'slide', ts: sl.timestampMs, data: sl }))
  ].sort((a, b) => a.ts - b.ts);

  for (const ev of events) {
    if (ev.kind === 'segment') {
      const s = ev.data;
      const flags = `${s.starred ? ' ⭐重點' : ''}${s.questionFlag ? ' ❓待確認' : ''}`;
      lines.push(`### [${formatCombinedTimestamp(s.startTimeMs, s.createdAt)}]${flags}`);
      lines.push(`> ${s.english}`);
      lines.push('');
      lines.push(s.zhTw || '');
      const linkedNotes = (session.notes || []).filter((n) => n.segmentId === s.id);
      for (const ln of linkedNotes) {
        lines.push(`- 📝 **筆記 (${formatCombinedTimestamp(ln.timestampMs, ln.createdAt)})**：${ln.text}`);
      }
      lines.push('');
    } else {
      const sl = ev.data;
      lines.push(`### [${formatCombinedTimestamp(sl.timestampMs, sl.createdAt)}] 📸 投影片：${sl.title || 'Slide'}`);
      if (sl.keyPoints?.length) {
        for (const kp of sl.keyPoints) {
          lines.push(`- ${kp}`);
        }
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

export function downloadTextFile(filename, content, mimeType = 'text/markdown;charset=utf-8') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function imageUrlToDataUri(url) {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => resolve(null);
      r.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

export async function exportWordDocument(session) {
  const slideDataMap = new Map();
  for (const sl of session.slides || []) {
    if (sl.imageUrl) {
      const dataUri = await imageUrlToDataUri(sl.imageUrl);
      if (dataUri) slideDataMap.set(sl.id, dataUri);
    }
  }

  let summaryHtml = '';
  if (session.summary) {
    const trialsRows = (session.summary.clinicalTrials || [])
      .map(
        (t) => `<tr>
          <td><b>${escapeHtml(t.trialAndRegimen)}</b></td>
          <td>${escapeHtml(t.population)}</td>
          <td><code>${escapeHtml(t.keyData)}</code></td>
          <td>${escapeHtml(t.clinicalImplication)}</td>
        </tr>`
      )
      .join('');

    summaryHtml = `
      <h2>一、演講核心總結 (Executive Summary)</h2>
      <p>${escapeHtml(session.summary.executiveSummary)}</p>
      ${
        session.summary.takeHomeMessages?.length
          ? `<h3>Take-Home Messages</h3><ul>${session.summary.takeHomeMessages
              .map((m) => `<li>${escapeHtml(m)}</li>`)
              .join('')}</ul>`
          : ''
      }
      ${
        trialsRows
          ? `<h3>關鍵臨床試驗與數據彙整</h3>
             <table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;width:100%;font-size:10.5pt;">
               <tr style="background:#e6f4f4;">
                 <th>試驗 / 處方</th><th>收案族群</th><th>關鍵數據</th><th>臨床意義</th>
               </tr>
               ${trialsRows}
             </table>`
          : ''
      }
    `;
  }

  const notesHtml = session.notes?.length
    ? `<h2>二、醫師個人時間軸筆記</h2><ul>${session.notes
        .map(
          (n) =>
            `<li><b>[${formatTimestamp(n.timestampMs)}]</b> ${
              n.tag === 'pearl' ? '★重點：' : n.tag === 'question' ? '？待查：' : ''
            }${escapeHtml(n.text)}</li>`
        )
        .join('')}</ul>`
    : '';

  const events = [
    ...(session.segments || []).map((s) => ({ kind: 'segment', ts: s.startTimeMs, data: s })),
    ...(session.slides || []).map((sl) => ({ kind: 'slide', ts: sl.timestampMs, data: sl }))
  ].sort((a, b) => a.ts - b.ts);

  const timelineHtml = events
    .map((ev) => {
      if (ev.kind === 'segment') {
        const s = ev.data;
        return `<div style="margin-bottom:12pt;padding-bottom:8pt;border-bottom:1px solid #d8e2ea;">
          <p style="margin:0 0 3pt 0;color:#0e6f73;font-family:Consolas,monospace;font-weight:bold;">
            [${formatCombinedTimestamp(s.startTimeMs, s.createdAt)}] ${s.starred ? '★ 重點標記' : ''} ${s.questionFlag ? '？ 待確認' : ''}
          </p>
          <p style="margin:0 0 4pt 0;color:#475569;font-size:9.5pt;">${escapeHtml(s.english)}</p>
          <p style="margin:0;color:#0f172a;font-size:11pt;font-weight:500;">${escapeHtml(s.zhTw)}</p>
        </div>`;
      }
      const sl = ev.data;
      const imgUri = slideDataMap.get(sl.id);
      return `<div style="margin:14pt 0;padding:10pt;background:#f8fafc;border:1px solid #cbd5e1;">
        <p style="margin:0 0 6pt 0;font-weight:bold;color:#0f172a;">
          [${formatCombinedTimestamp(sl.timestampMs, sl.createdAt)}] 投影片：${escapeHtml(sl.title)}
        </p>
        ${imgUri ? `<img src="${imgUri}" style="max-width:480pt;height:auto;display:block;margin-bottom:6pt;" />` : ''}
        ${
          sl.keyPoints?.length
            ? `<ul>${sl.keyPoints.map((kp) => `<li>${escapeHtml(kp)}</li>`).join('')}</ul>`
            : ''
        }
      </div>`;
    })
    .join('');

  const htmlDoc = `<html xmlns:o="urn:schemas-microsoft-com:office:office"
    xmlns:w="urn:schemas-microsoft-com:office:word"
    xmlns="http://www.w3.org/TR/REC-html40">
  <head>
    <meta charset="utf-8" />
    <title>${escapeHtml(session.title)}</title>
    <style>
      body { font-family: "Microsoft JhengHei", "PingFang TC", Arial, sans-serif; color: #0f172a; line-height: 1.55; }
      h1 { font-size: 18pt; color: #0b4f52; margin-bottom: 4pt; }
      h2 { font-size: 14pt; color: #0e6f73; border-bottom: 1.5pt solid #0e6f73; padding-bottom: 3pt; margin-top: 18pt; }
      h3 { font-size: 12pt; color: #1e293b; margin-top: 12pt; }
      code { font-family: Consolas, monospace; background: #f1f5f9; padding: 1pt 3pt; }
    </style>
  </head>
  <body>
    <h1>${escapeHtml(session.title || '醫學會演講雙語筆記')}</h1>
    <p style="color:#475569;font-size:10pt;">
      ${session.speaker ? `講者：${escapeHtml(session.speaker)} ｜ ` : ''}場次代碼：${escapeHtml(session.displayCode || session.roomCode)} ｜ 匯出日期：${escapeHtml(new Date().toLocaleString('zh-TW'))}
    </p>
    ${summaryHtml}
    ${notesHtml}
    <h2>三、雙語時間軸與投影片紀錄</h2>
    ${timelineHtml}
  </body>
  </html>`;

  const safeTitle = (session.title || 'medlecture')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .slice(0, 48);
  downloadTextFile(`${safeTitle}_${session.roomCode}.doc`, htmlDoc, 'application/msword;charset=utf-8');
}
