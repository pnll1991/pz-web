import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { attachBridge, createDecoder, MAX_WS_SESSIONS } from '../../dev-server/ws-bridge.mjs';

function makeMaskedClientFrame(payload, { fin = true, opcode = 0x2 } = {}) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const n = payload.length;
  const first = (fin ? 0x80 : 0x00) | opcode;
  let head;
  if (n < 126) {
    head = Buffer.from([first, 0x80 | n]);
  } else if (n < 65536) {
    head = Buffer.from([first, 0x80 | 126, (n >> 8) & 0xff, n & 0xff]);
  } else {
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeBigUInt64BE(BigInt(n));
    head = Buffer.concat([Buffer.from([first, 0x80 | 127]), lenBuf]);
  }
  const maskedPayload = Buffer.from(payload);
  for (let i = 0; i < maskedPayload.length; i++) maskedPayload[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, maskedPayload]);
}

test('createDecoder reassembles fragmented frames within maxBytes and blocks fragmented OOM floods', () => {
  assert.equal(MAX_WS_SESSIONS, 8);
  const received = [];
  const decode = createDecoder((op, data) => received.push([op, data.toString('utf8')]), 16);

  decode(makeMaskedClientFrame(Buffer.from('hello '), { fin: false, opcode: 0x2 }));
  decode(makeMaskedClientFrame(Buffer.from('world'), { fin: true, opcode: 0x0 }));
  assert.deepEqual(received, [[0x2, 'hello world']]);

  // Each fragment is <= 16 bytes, but cumulative total (10 + 10 = 20) exceeds maxBytes (16).
  const decodeOverflow = createDecoder(() => {}, 16);
  decodeOverflow(makeMaskedClientFrame(Buffer.alloc(10, 0x41), { fin: false, opcode: 0x2 }));
  assert.throws(
    () => decodeOverflow(makeMaskedClientFrame(Buffer.alloc(10, 0x42), { fin: false, opcode: 0x0 })),
    /fragmented message too large/,
  );

  // Continuation without initial frame is rejected.
  const decodeBadCont = createDecoder(() => {}, 64);
  assert.throws(
    () => decodeBadCont(makeMaskedClientFrame(Buffer.from('orphan'), { fin: true, opcode: 0x0 })),
    /unexpected continuation frame/,
  );
});

test('attachBridge caps concurrent sessions and closes excess connections cleanly with RFC 6455 code 1013', async () => {
  const server = http.createServer();
  const bridge = attachBridge(server, {
    command: process.execPath,
    args: ['-e', 'process.stdin.on("end", () => process.exit(0)); process.stdin.resume();'],
    maxSessions: 2,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  const openWsRaw = ({ waitForServerEnd = false } = {}) =>
    new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          [
            'GET /ws HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            `Origin: http://127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            '',
            '',
          ].join('\r\n'),
        );
      });
      let buf = Buffer.alloc(0);
      let resolved = false;
      const tryFinish = ended => {
        if (resolved) return;
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        if (waitForServerEnd && !ended) return;
        resolved = true;
        sock.off('data', onData);
        sock.resume();
        resolve({
          sock,
          head: buf.subarray(0, idx).toString('utf8'),
          rest: buf.subarray(idx + 4),
        });
      };
      const onData = chunk => {
        buf = Buffer.concat([buf, chunk]);
        tryFinish(false);
      };
      sock.on('data', onData);
      sock.on('end', () => {
        sock.end();
        tryFinish(true);
      });
      sock.on('error', reject);
    });

  try {
    const s1 = await openWsRaw();
    const s2 = await openWsRaw();
    assert.match(s1.head, /^HTTP\/1\.1 101 /);
    assert.match(s2.head, /^HTTP\/1\.1 101 /);
    assert.equal(bridge.sessions.size, 2);

    // 3rd concurrent connection exceeds maxSessions=2 -> clean close frame (opcode 0x8, status 1013), no extra child spawned.
    const s3 = await openWsRaw({ waitForServerEnd: true });
    assert.match(s3.head, /^HTTP\/1\.1 101 /);
    const frame = s3.rest;
    assert.equal(bridge.sessions.size, 2);
    assert.equal(frame[0], 0x88, 'FIN + close opcode 0x8');
    const closeLen = frame[1] & 0x7f;
    assert.ok(closeLen >= 2);
    assert.equal(frame.readUInt16BE(2), 1013, '1013 Try Again Later');
    s3.sock.destroy();

    // Closing s1 frees a slot so a new client can connect.
    s1.sock.destroy();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(bridge.sessions.size, 1);

    const s4 = await openWsRaw();
    assert.match(s4.head, /^HTTP\/1\.1 101 /);
    assert.equal(bridge.sessions.size, 2);

    s2.sock.destroy();
    s4.sock.destroy();
    await new Promise(r => setTimeout(r, 40));
  } finally {
    await new Promise(r => server.close(r));
  }
});
