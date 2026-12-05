import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function encodeWsFrame(opcode, payloadBuffer) {
  const len = payloadBuffer.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

export class WsHub {
  constructor({ onMessage, onClose }) {
    this.clients = new Set();
    this.rooms = new Map(); // roomCode -> Set<client>
    this.onMessage = onMessage;
    this.onClose = onClose;

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          this.disconnectClient(client);
          continue;
        }
        client.isAlive = false;
        this.sendRaw(client, encodeWsFrame(0x9, Buffer.alloc(0)));
      }
    }, 25000);
    this.heartbeatTimer.unref?.();
  }

  handleUpgrade(req, socket) {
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

    const client = {
      id: crypto.randomUUID(),
      deviceId: '',
      socket,
      roomCode: null,
      deviceLabel: 'Browser',
      deviceRole: 'desktop',
      hasApiKey: false,
      isAlive: true,
      buffer: Buffer.alloc(0),
      fragments: []
    };

    this.clients.add(client);

    socket.on('data', (chunk) => this.onSocketData(client, chunk));
    socket.on('close', () => this.cleanupClient(client));
    socket.on('end', () => this.cleanupClient(client));
    socket.on('error', () => this.cleanupClient(client));
  }

  onSocketData(client, chunk) {
    client.buffer = Buffer.concat([client.buffer, chunk]);

    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        const bigLen = client.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(32 * 1024 * 1024)) {
          this.disconnectClient(client);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (client.buffer.length < totalFrameLen) return;

      const maskKey = masked ? client.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(
        client.buffer.subarray(offset + maskLen, totalFrameLen)
      );
      client.buffer = client.buffer.subarray(totalFrameLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      client.isAlive = true;

      if (opcode === 0x8) {
        // Close
        this.sendRaw(client, encodeWsFrame(0x8, Buffer.alloc(0)));
        this.disconnectClient(client);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this.sendRaw(client, encodeWsFrame(0x0a, payload));
        continue;
      }
      if (opcode === 0x0a) {
        // Pong
        continue;
      }

      if (opcode === 0x1 || opcode === 0x0) {
        client.fragments.push(payload);
        if (fin) {
          const fullPayload = Buffer.concat(client.fragments);
          client.fragments = [];
          try {
            const parsed = JSON.parse(fullPayload.toString('utf8'));
            this.onMessage?.(client, parsed);
          } catch (err) {
            console.error('Invalid WS JSON message:', err.message);
          }
        }
      }
    }
  }

  sendRaw(client, frameBuffer) {
    if (!client.socket || client.socket.destroyed || !client.socket.writable) {
      return;
    }
    try {
      client.socket.write(frameBuffer);
    } catch {
      this.cleanupClient(client);
    }
  }

  send(client, data) {
    const json = Buffer.from(JSON.stringify(data), 'utf8');
    this.sendRaw(client, encodeWsFrame(0x1, json));
  }

  joinRoom(client, roomCode) {
    if (client.roomCode && client.roomCode !== roomCode) {
      this.leaveRoom(client);
    }
    if (client.deviceId) {
      for (const other of Array.from(this.clients)) {
        if (other !== client && other.deviceId === client.deviceId) {
          this.disconnectClient(other);
        }
      }
    }
    client.roomCode = roomCode;
    if (!this.rooms.has(roomCode)) {
      this.rooms.set(roomCode, new Set());
    }
    this.rooms.get(roomCode).add(client);
  }

  leaveRoom(client) {
    if (!client.roomCode) return;
    const roomSet = this.rooms.get(client.roomCode);
    if (roomSet) {
      roomSet.delete(client);
      if (roomSet.size === 0) {
        this.rooms.delete(client.roomCode);
      }
    }
    const prevRoom = client.roomCode;
    client.roomCode = null;
    this.broadcastPeers(prevRoom);
  }

  getRoomPeers(roomCode) {
    const set = this.rooms.get(roomCode);
    if (!set) return [];
    return Array.from(set).map((c) => ({
      id: c.id,
      deviceLabel: c.deviceLabel,
      deviceRole: c.deviceRole,
      hasApiKey: c.hasApiKey
    }));
  }

  broadcastPeers(roomCode) {
    const peers = this.getRoomPeers(roomCode);
    this.broadcastToRoom(roomCode, {
      type: 'PEERS_UPDATE',
      roomCode,
      peers
    });
  }

  broadcastToRoom(roomCode, data, excludeClient = null) {
    const set = this.rooms.get(roomCode);
    if (!set) return;
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(data), 'utf8'));
    for (const c of set) {
      if (c !== excludeClient) {
        this.sendRaw(c, frame);
      }
    }
  }

  pickAiWorker(roomCode) {
    const set = this.rooms.get(roomCode);
    if (!set) return null;
    for (const c of set) {
      if (c.hasApiKey) return c;
    }
    return null;
  }

  disconnectClient(client) {
    try {
      client.socket.end();
      client.socket.destroy();
    } catch {
      // ignore
    }
    this.cleanupClient(client);
  }

  cleanupClient(client) {
    if (!this.clients.has(client)) return;
    this.clients.delete(client);
    const prevRoom = client.roomCode;
    if (prevRoom) {
      const roomSet = this.rooms.get(prevRoom);
      if (roomSet) {
        roomSet.delete(client);
        if (roomSet.size === 0) this.rooms.delete(prevRoom);
      }
      this.broadcastPeers(prevRoom);
      this.onClose?.(client, prevRoom);
    }
  }

  closeAll() {
    clearInterval(this.heartbeatTimer);
    for (const client of this.clients) {
      this.disconnectClient(client);
    }
  }
}
