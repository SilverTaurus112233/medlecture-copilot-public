import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_REPO = '';
const DEFAULT_BRANCH = 'session-data';

function getConfig() {
  const token = (process.env.GITHUB_SYNC_TOKEN || '').trim();
  const repo = (process.env.GITHUB_SYNC_REPO || DEFAULT_REPO).trim();
  const branch = (process.env.GITHUB_SYNC_BRANCH || DEFAULT_BRANCH).trim();
  return { enabled: Boolean(token && repo), token, repo, branch };
}

export function isCloudSyncEnabled() {
  return getConfig().enabled;
}

export function getCloudSyncInfo() {
  const cfg = getConfig();
  return {
    enabled: cfg.enabled,
    repo: cfg.enabled ? cfg.repo : null,
    branch: cfg.enabled ? cfg.branch : null
  };
}

// Track known GitHub blob SHAs to avoid extra GETs and serialize writes per path
const knownShas = new Map();
const pathQueues = new Map();
const debounceTimers = new Map();

function enqueuePathOp(remotePath, fn) {
  const prev = pathQueues.get(remotePath) || Promise.resolve();
  const next = prev.then(fn, fn).catch((err) => {
    console.error(`[CloudSync] Operation failed for ${remotePath}:`, err?.message || err);
  });
  pathQueues.set(remotePath, next);
  return next;
}

async function ghRequest(endpoint, { method = 'GET', body } = {}) {
  const cfg = getConfig();
  if (!cfg.enabled) return null;
  const url = `https://api.github.com/repos/${cfg.repo}/${endpoint}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'MedLecture-Copilot-CloudSync',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return res;
}

async function getRemoteFileSha(remotePath) {
  if (knownShas.has(remotePath)) return knownShas.get(remotePath);
  const cfg = getConfig();
  const res = await ghRequest(`contents/${remotePath}?ref=${encodeURIComponent(cfg.branch)}`);
  if (!res || !res.ok) return null;
  const json = await res.json();
  if (json?.sha) {
    knownShas.set(remotePath, json.sha);
    return json.sha;
  }
  return null;
}

async function putRemoteFile(remotePath, buffer, message) {
  const cfg = getConfig();
  if (!cfg.enabled) return false;

  const attemptPut = async (forceRefreshSha = false) => {
    if (forceRefreshSha) knownShas.delete(remotePath);
    const sha = await getRemoteFileSha(remotePath);
    const payload = {
      message,
      content: buffer.toString('base64'),
      branch: cfg.branch,
      ...(sha ? { sha } : {})
    };
    return ghRequest(`contents/${remotePath}`, { method: 'PUT', body: payload });
  };

  let res = await attemptPut(false);
  if (res && res.status === 409) {
    // SHA mismatch (e.g. concurrent device/restart) — refresh SHA once and retry
    res = await attemptPut(true);
  }
  if (!res || !res.ok) {
    const errText = res ? await res.text().catch(() => '') : 'disabled';
    throw new Error(`PUT ${remotePath} failed (${res?.status}): ${errText.slice(0, 180)}`);
  }
  const json = await res.json();
  if (json?.content?.sha) {
    knownShas.set(remotePath, json.content.sha);
  }
  return true;
}

async function deleteRemoteFile(remotePath, message) {
  const cfg = getConfig();
  if (!cfg.enabled) return false;
  const sha = await getRemoteFileSha(remotePath);
  if (!sha) return false;
  const res = await ghRequest(`contents/${remotePath}`, {
    method: 'DELETE',
    body: {
      message,
      sha,
      branch: cfg.branch
    }
  });
  if (res && (res.ok || res.status === 404)) {
    knownShas.delete(remotePath);
    return true;
  }
  return false;
}

export function scheduleSessionUpload(roomCode, jsonString) {
  if (!isCloudSyncEnabled()) return;
  const remotePath = `sessions/${roomCode}.json`;
  if (debounceTimers.has(remotePath)) {
    clearTimeout(debounceTimers.get(remotePath));
  }
  const timer = setTimeout(() => {
    debounceTimers.delete(remotePath);
    enqueuePathOp(remotePath, () =>
      putRemoteFile(remotePath, Buffer.from(jsonString, 'utf8'), `Sync session ${roomCode}`)
    );
  }, 2500);
  debounceTimers.set(remotePath, timer);
}

export function queueSlideUpload(roomCode, filename, buffer) {
  if (!isCloudSyncEnabled()) return;
  const remotePath = `slides/${roomCode}/${filename}`;
  enqueuePathOp(remotePath, () =>
    putRemoteFile(remotePath, buffer, `Sync slide ${roomCode}/${filename}`)
  );
}

const MAX_CLOUD_AUDIO_BYTES = Number(process.env.CLOUD_AUDIO_MAX_BYTES) || 500 * 1024 * 1024; // 500 MB
const MAX_SINGLE_AUDIO_BYTES = 90 * 1024 * 1024; // Stay safely under GitHub's 100 MB single-file limit

async function ghRequestRaw(endpoint) {
  const cfg = getConfig();
  if (!cfg.enabled) return null;
  const url = `https://api.github.com/repos/${cfg.repo}/${endpoint}`;
  return fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'MedLecture-Copilot-CloudSync'
    }
  });
}

async function getBranchHeadAndTree() {
  const cfg = getConfig();
  const refRes = await ghRequest(`git/ref/heads/${encodeURIComponent(cfg.branch)}`);
  if (!refRes || !refRes.ok) {
    throw new Error(`Cannot read ref heads/${cfg.branch} (${refRes?.status})`);
  }
  const refJson = await refRes.json();
  const headSha = refJson?.object?.sha;
  const commitRes = await ghRequest(`git/commits/${headSha}`);
  if (!commitRes || !commitRes.ok) {
    throw new Error(`Cannot read commit ${headSha} (${commitRes?.status})`);
  }
  const commitJson = await commitRes.json();
  const treeSha = commitJson?.tree?.sha;
  const treeRes = await ghRequest(`git/trees/${treeSha}?recursive=1`);
  if (!treeRes || !treeRes.ok) {
    throw new Error(`Cannot read tree ${treeSha} (${treeRes?.status})`);
  }
  const treeJson = await treeRes.json();
  const blobs = (treeJson?.tree || []).filter((item) => item.type === 'blob');
  return { cfg, headSha, treeSha, blobs };
}

async function createGitBlob(buffer) {
  const res = await ghRequest('git/blobs', {
    method: 'POST',
    body: {
      content: buffer.toString('base64'),
      encoding: 'base64'
    }
  });
  if (!res || !res.ok) {
    const errText = res ? await res.text().catch(() => '') : 'disabled';
    throw new Error(`POST git/blobs failed (${res?.status}): ${errText.slice(0, 180)}`);
  }
  const json = await res.json();
  return json.sha;
}

async function readAudioIndexFromBlobs(blobs) {
  const idxEntry = blobs.find((b) => b.path === 'audio/index.json');
  if (!idxEntry) return {};
  try {
    const res = await ghRequestRaw(`git/blobs/${idxEntry.sha}`);
    if (!res || !res.ok) return {};
    const parsed = await res.json();
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function commitFullTreeAndUpdateRef({ cfg, headSha, treeEntries, message, squash = false }) {
  const treeRes = await ghRequest('git/trees', {
    method: 'POST',
    body: {
      tree: treeEntries.map((b) => ({
        path: b.path,
        mode: b.mode || '100644',
        type: 'blob',
        sha: b.sha
      }))
    }
  });
  if (!treeRes || !treeRes.ok) {
    const errText = treeRes ? await treeRes.text().catch(() => '') : 'disabled';
    throw new Error(`POST git/trees failed (${treeRes?.status}): ${errText.slice(0, 180)}`);
  }
  const newTree = await treeRes.json();

  const commitRes = await ghRequest('git/commits', {
    method: 'POST',
    body: {
      message,
      tree: newTree.sha,
      parents: squash ? [] : [headSha]
    }
  });
  if (!commitRes || !commitRes.ok) {
    const errText = commitRes ? await commitRes.text().catch(() => '') : 'disabled';
    throw new Error(`POST git/commits failed (${commitRes?.status}): ${errText.slice(0, 180)}`);
  }
  const newCommit = await commitRes.json();

  const patchRes = await ghRequest(`git/refs/heads/${encodeURIComponent(cfg.branch)}`, {
    method: 'PATCH',
    body: {
      sha: newCommit.sha,
      force: Boolean(squash)
    }
  });
  if (!patchRes || !patchRes.ok) {
    const errText = patchRes ? await patchRes.text().catch(() => '') : 'disabled';
    throw new Error(`PATCH ref failed (${patchRes?.status}): ${errText.slice(0, 180)}`);
  }
  return newCommit.sha;
}

export function shouldBlockMp4Overwrite(existingBytes, nextBytes, { forceOverwrite = false } = {}) {
  if (forceOverwrite) return false;
  if (!Number.isFinite(existingBytes) || existingBytes <= 0) return false;
  if (!Number.isFinite(nextBytes) || nextBytes <= 0) return true;
  return nextBytes < Math.floor(existingBytes * 0.9);
}

export function queueSessionMp4Upload(roomCode, mp4Buffer, { forceOverwrite = false } = {}) {
  if (!isCloudSyncEnabled() || !mp4Buffer?.length) return;
  if (mp4Buffer.length > MAX_SINGLE_AUDIO_BYTES) {
    console.warn(
      `[CloudSync] Skipping audio backup for ${roomCode}: ${(mp4Buffer.length / 1024 / 1024).toFixed(1)} MB exceeds 90 MB limit`
    );
    return;
  }

  enqueuePathOp('__audio_git__', async () => {
    const { cfg, headSha, blobs } = await getBranchHeadAndTree();
    const audioIndex = await readAudioIndexFromBlobs(blobs);
    const targetPath = `audio/${roomCode}.mp4`;

    // Guard against accidentally overwriting a full cloud recording with a partial post-restart slice
    const existingBlob = blobs.find((b) => b.path === targetPath);
    const existingSize = existingBlob?.size || audioIndex[roomCode]?.size || 0;
    if (shouldBlockMp4Overwrite(existingSize, mp4Buffer.length, { forceOverwrite })) {
      console.warn(
        `[CloudSync] Blocked smaller MP4 overwrite for ${roomCode}: new ${mp4Buffer.length} bytes < 90% of existing ${existingSize} bytes`
      );
      return;
    }

    const mp4Sha = await createGitBlob(mp4Buffer);
    const nowIso = new Date().toISOString();
    audioIndex[roomCode] = { size: mp4Buffer.length, updatedAt: nowIso };

    // Merge new MP4 into blob list
    let nextBlobs = blobs.filter((b) => b.path !== targetPath && b.path !== 'audio/index.json');
    nextBlobs.push({ path: targetPath, mode: '100644', sha: mp4Sha, size: mp4Buffer.length });

    // Calculate total audio bytes and evict oldest MP4s if over MAX_CLOUD_AUDIO_BYTES
    const audioBlobs = nextBlobs.filter((b) => /^audio\/[^/]+\.mp4$/i.test(b.path));
    let totalAudioBytes = audioBlobs.reduce((sum, b) => sum + (b.size || 0), 0);

    const evictedCodes = [];
    if (totalAudioBytes > MAX_CLOUD_AUDIO_BYTES) {
      const candidates = audioBlobs
        .filter((b) => b.path !== targetPath)
        .map((b) => {
          const code = b.path.replace(/^audio\//, '').replace(/\.mp4$/i, '');
          const ts = Date.parse(audioIndex[code]?.updatedAt || '') || 0;
          return { blob: b, code, ts, size: b.size || 0 };
        })
        .sort((a, b) => a.ts - b.ts);

      for (const item of candidates) {
        if (totalAudioBytes <= MAX_CLOUD_AUDIO_BYTES) break;
        nextBlobs = nextBlobs.filter((b) => b.path !== item.blob.path);
        delete audioIndex[item.code];
        totalAudioBytes -= item.size;
        evictedCodes.push(item.code);
      }
    }

    // Prune index entries whose files no longer exist
    const existingAudioPaths = new Set(nextBlobs.map((b) => b.path));
    for (const key of Object.keys(audioIndex)) {
      if (!existingAudioPaths.has(`audio/${key}.mp4`)) {
        delete audioIndex[key];
      }
    }

    const indexSha = await createGitBlob(Buffer.from(JSON.stringify(audioIndex, null, 2), 'utf8'));
    nextBlobs.push({ path: 'audio/index.json', mode: '100644', sha: indexSha });

    const shouldSquash = evictedCodes.length > 0;
    const msg = shouldSquash
      ? `Sync audio ${roomCode}.mp4 & squash (evicted oldest: ${evictedCodes.join(', ')})`
      : `Sync audio ${roomCode}.mp4`;

    await commitFullTreeAndUpdateRef({
      cfg,
      headSha,
      treeEntries: nextBlobs,
      message: msg,
      squash: shouldSquash
    });

    knownShas.set(targetPath, mp4Sha);
    if (shouldSquash) {
      console.log(
        `[CloudSync] Evicted ${evictedCodes.length} old audio file(s) and squashed ${cfg.branch} (now ${(totalAudioBytes / 1024 / 1024).toFixed(1)} MB)`
      );
    } else {
      console.log(
        `[CloudSync] Backed up ${targetPath} (${(mp4Buffer.length / 1024 / 1024).toFixed(2)} MB) to ${cfg.repo}@${cfg.branch}`
      );
    }
  });
}

export async function restoreSessionMp4FromCloud(roomCode) {
  if (!isCloudSyncEnabled()) return null;
  try {
    const { blobs } = await getBranchHeadAndTree();
    const targetPath = `audio/${roomCode}.mp4`;
    const entry = blobs.find((b) => b.path === targetPath);
    if (!entry) return null;
    const res = await ghRequestRaw(`git/blobs/${entry.sha}`);
    if (!res || !res.ok) return null;
    const arrBuf = await res.arrayBuffer();
    return Buffer.from(arrBuf);
  } catch (err) {
    console.error(`[CloudSync] Failed to restore audio for ${roomCode}:`, err?.message || err);
    return null;
  }
}

export function queueSessionDelete(roomCode) {
  if (!isCloudSyncEnabled()) return;
  const remotePath = `sessions/${roomCode}.json`;
  if (debounceTimers.has(remotePath)) {
    clearTimeout(debounceTimers.get(remotePath));
    debounceTimers.delete(remotePath);
  }
  enqueuePathOp(remotePath, () =>
    deleteRemoteFile(remotePath, `Delete session ${roomCode}`)
  );
  // Also remove backed-up audio MP4 (and squash history to reclaim space) if present
  enqueuePathOp('__audio_git__', async () => {
    const { cfg, headSha, blobs } = await getBranchHeadAndTree();
    const audioPath = `audio/${roomCode}.mp4`;
    if (!blobs.some((b) => b.path === audioPath)) return;
    const audioIndex = await readAudioIndexFromBlobs(blobs);
    delete audioIndex[roomCode];
    const nextBlobs = blobs.filter((b) => b.path !== audioPath && b.path !== 'audio/index.json');
    const indexSha = await createGitBlob(Buffer.from(JSON.stringify(audioIndex, null, 2), 'utf8'));
    nextBlobs.push({ path: 'audio/index.json', mode: '100644', sha: indexSha });
    await commitFullTreeAndUpdateRef({
      cfg,
      headSha,
      treeEntries: nextBlobs,
      message: `Delete audio ${roomCode}.mp4 & squash`,
      squash: true
    });
    knownShas.delete(audioPath);
  });
}

export async function restoreSlideFromCloud(roomCode, filename, localFullPath) {
  if (!isCloudSyncEnabled()) return false;
  const cfg = getConfig();
  const remotePath = `slides/${roomCode}/${filename}`;
  try {
    const res = await ghRequest(`contents/${remotePath}?ref=${encodeURIComponent(cfg.branch)}`);
    if (!res || !res.ok) return false;
    const json = await res.json();
    if (!json?.content) return false;
    const buf = Buffer.from(json.content.replace(/\n/g, ''), 'base64');
    fs.mkdirSync(path.dirname(localFullPath), { recursive: true });
    fs.writeFileSync(localFullPath, buf);
    if (json.sha) knownShas.set(remotePath, json.sha);
    return true;
  } catch (err) {
    console.error(`[CloudSync] Failed to restore slide ${remotePath}:`, err?.message || err);
    return false;
  }
}

export async function restoreSessionsFromCloud(sessionsDir) {
  const cfg = getConfig();
  if (!cfg.enabled) return { restored: 0, enabled: false };

  try {
    const listRes = await ghRequest(`contents/sessions?ref=${encodeURIComponent(cfg.branch)}`);
    if (!listRes) return { restored: 0, enabled: true };
    if (listRes.status === 404) {
      // No sessions folder yet on cloud branch
      return { restored: 0, enabled: true };
    }
    if (!listRes.ok) {
      console.error(`[CloudSync] Failed to list cloud sessions (${listRes.status})`);
      return { restored: 0, enabled: true };
    }

    const entries = await listRes.json();
    if (!Array.isArray(entries)) return { restored: 0, enabled: true };

    let restored = 0;
    for (const item of entries) {
      if (item.type !== 'file' || !item.name.endsWith('.json')) continue;
      const remotePath = `sessions/${item.name}`;
      if (item.sha) knownShas.set(remotePath, item.sha);
      const localPath = path.join(sessionsDir, item.name);
      if (fs.existsSync(localPath)) continue;

      try {
        const fileRes = await ghRequest(`contents/${remotePath}?ref=${encodeURIComponent(cfg.branch)}`);
        if (!fileRes || !fileRes.ok) continue;
        const fileJson = await fileRes.json();
        if (!fileJson?.content) continue;
        const raw = Buffer.from(fileJson.content.replace(/\n/g, ''), 'base64').toString('utf8');
        // Validate JSON before saving locally
        JSON.parse(raw);
        fs.mkdirSync(sessionsDir, { recursive: true });
        fs.writeFileSync(localPath, raw, 'utf8');
        restored++;
      } catch (err) {
        console.error(`[CloudSync] Failed to restore ${item.name}:`, err?.message || err);
      }
    }

    if (restored > 0) {
      console.log(`[CloudSync] Restored ${restored} lecture session(s) from ${cfg.repo}@${cfg.branch}`);
    }
    return { restored, enabled: true };
  } catch (err) {
    console.error('[CloudSync] Startup restore error:', err?.message || err);
    return { restored: 0, enabled: true };
  }
}
