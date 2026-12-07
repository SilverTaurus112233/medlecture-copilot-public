function getOrCreateTabDeviceId() {
  const key = 'medlecture_tab_device_id';
  try {
    let id = sessionStorage.getItem(key);
    if (!id) {
      id =
        (typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);
      sessionStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export class RoomSyncClient {
  constructor({ onEvent, onConnectionChange }) {
    this.onEvent = onEvent;
    this.onConnectionChange = onConnectionChange;

    this.ws = null;
    this.deviceId = getOrCreateTabDeviceId();
    this.roomCode = null;
    this.deviceLabel = '筆電主控台';
    this.deviceRole = 'desktop';
    this.hasApiKey = false;
    this.connected = false;
    this.reconnectTimer = null;
    this.shouldReconnect = true;
    this.initialMeta = null;

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        this.disconnect();
      });
    }
  }

  connect({ roomCode, deviceLabel, deviceRole, hasApiKey, initialMeta = null }) {
    this.roomCode = roomCode;
    if (deviceLabel) this.deviceLabel = deviceLabel;
    if (deviceRole) this.deviceRole = deviceRole;
    if (typeof hasApiKey === 'boolean') this.hasApiKey = hasApiKey;
    this.initialMeta = initialMeta;
    this.shouldReconnect = true;

    this.openSocket();
  }

  openSocket() {
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.onConnectionChange?.(true);
      this.send({
        type: 'JOIN_ROOM',
        deviceId: this.deviceId,
        roomCode: this.roomCode,
        deviceLabel: this.deviceLabel,
        deviceRole: this.deviceRole,
        hasApiKey: this.hasApiKey,
        initialMeta: this.initialMeta
      });
      this.initialMeta = null;
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'SESSION_STATE' && msg.session?.roomCode) {
          this.roomCode = msg.session.roomCode;
        }
        this.onEvent?.(msg);
      } catch (err) {
        console.error('Failed to parse sync event:', err);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.onConnectionChange?.(false);
      if (this.shouldReconnect) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.openSocket(), 2000);
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  switchRoom(newRoomCode, initialMeta = null) {
    this.roomCode = newRoomCode;
    this.initialMeta = initialMeta;
    const sent =
      this.connected &&
      this.send({
        type: 'JOIN_ROOM',
        deviceId: this.deviceId,
        roomCode: newRoomCode,
        deviceLabel: this.deviceLabel,
        deviceRole: this.deviceRole,
        hasApiKey: this.hasApiKey,
        initialMeta
      });
    if (!sent) {
      this.openSocket();
    }
  }

  updatePeerMeta({ deviceLabel, deviceRole, hasApiKey }) {
    if (deviceLabel !== undefined) this.deviceLabel = deviceLabel;
    if (deviceRole !== undefined) this.deviceRole = deviceRole;
    if (typeof hasApiKey === 'boolean') this.hasApiKey = hasApiKey;
    this.send({
      type: 'PEER_META',
      deviceLabel: this.deviceLabel,
      deviceRole: this.deviceRole,
      hasApiKey: this.hasApiKey
    });
  }

  disconnect() {
    this.shouldReconnect = false;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

/**
 * Compresses captured camera photos or pasted screenshots to crisp ~1440px JPEG
 * so slides sync rapidly across devices even over congested conference venue Wi-Fi.
 */
export function compressImageToDataUrl(fileOrBlob, maxDim = 1440, quality = 0.84) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('無法讀取圖片檔案'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('無法解碼圖片格式'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#0f1720';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({ dataUrl, mimeType: 'image/jpeg', width, height });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(fileOrBlob);
  });
}

export async function urlToBase64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve({ base64, mimeType: blob.type || 'application/octet-stream' });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
