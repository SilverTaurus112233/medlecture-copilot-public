import crypto from 'node:crypto';
import { encodeWsFrame } from './wsHub.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const GEMINI_LIVE_WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/**
 * Bidirectional WebSocket proxy between browser client and Google Gemini Live API
 * so devices without a browser-stored API key can securely use the server's GEMINI_API_KEY.
 */
export function handleLiveProxyUpgrade(req, socket, serverApiKey) {
  const cleanKey = String(serverApiKey || '').trim();
  if (!cleanKey) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\n\r\nMissing server GEMINI_API_KEY');
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const upstreamUrl = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(cleanKey)}`;
  const upstream = new WebSocket(upstreamUrl);
  const pendingToUpstream = [];
  let clientClosed = false;
  let clientBuf = Buffer.alloc(0);
  let fragments = [];

  const sendToClient = (opcode, payloadBuf) => {
    if (clientClosed || socket.destroyed || !socket.writable) return;
    try {
      socket.write(encodeWsFrame(opcode, payloadBuf));
    } catch {
      cleanup();
    }
  };

  const cleanup = () => {
    if (clientClosed) return;
    clientClosed = true;
    try {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.close();
      }
    } catch {
      // ignore
    }
    try {
      if (!socket.destroyed) socket.destroy();
    } catch {
      // ignore
    }
  };

  upstream.addEventListener('open', () => {
    while (pendingToUpstream.length > 0 && upstream.readyState === WebSocket.OPEN) {
      upstream.send(pendingToUpstream.shift());
    }
  });

  upstream.addEventListener('message', async (evt) => {
    if (clientClosed) return;
    try {
      let textData = '';
      if (typeof evt.data === 'string') {
        textData = evt.data;
      } else if (evt.data instanceof Blob) {
        textData = await evt.data.text();
      } else if (evt.data instanceof ArrayBuffer) {
        textData = Buffer.from(evt.data).toString('utf8');
      } else {
        textData = String(evt.data || '');
      }
      sendToClient(0x1, Buffer.from(textData, 'utf8'));
    } catch {
      // ignore malformed upstream frame
    }
  });

  upstream.addEventListener('close', (evt) => {
    if (!clientClosed) {
      const code = Number.isInteger(evt?.code) && evt.code >= 1000 && evt.code < 5000 ? evt.code : 1000;
      const reasonBuf = Buffer.from(String(evt?.reason || '').slice(0, 120), 'utf8');
      const closePayload = Buffer.alloc(2 + reasonBuf.length);
      closePayload.writeUInt16BE(code, 0);
      reasonBuf.copy(closePayload, 2);
      sendToClient(0x8, closePayload);
    }
    cleanup();
  });

  upstream.addEventListener('error', () => {
    cleanup();
  });

  socket.on('data', (chunk) => {
    clientBuf = Buffer.concat([clientBuf, chunk]);

    while (clientBuf.length >= 2) {
      const b0 = clientBuf[0];
      const b1 = clientBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (clientBuf.length < 4) return;
        payloadLen = clientBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (clientBuf.length < 10) return;
        const bigLen = clientBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          cleanup();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (clientBuf.length < totalLen) return;

      const maskKey = masked ? clientBuf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(clientBuf.subarray(offset + maskLen, totalLen));
      clientBuf = clientBuf.subarray(totalLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        cleanup();
        return;
      }
      if (opcode === 0x9) {
        sendToClient(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        fragments.push(payload);
        if (fin) {
          const fullText = Buffer.concat(fragments).toString('utf8');
          fragments = [];
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(fullText);
          } else if (upstream.readyState === WebSocket.CONNECTING) {
            pendingToUpstream.push(fullText);
          }
        }
      }
    }
  });

  socket.on('close', cleanup);
  socket.on('end', cleanup);
  socket.on('error', cleanup);
}
