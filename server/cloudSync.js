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
