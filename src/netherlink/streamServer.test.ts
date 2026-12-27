import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
    DaemonControlClient,
    NetherLinkStreamServer,
    StreamPacketSplitter,
    encodeLengthPrefixedJson,
} from './streamServer';

function buildNlsmPacket(meta: Record<string, unknown>): Buffer {
    const jsonBytes = Buffer.from(JSON.stringify(meta), 'utf8');
    const pkt = Buffer.allocUnsafe(8 + jsonBytes.length);
    pkt.write('NLSM', 0, 'ascii');
    pkt.writeUInt32BE(jsonBytes.length, 4);
    jsonBytes.copy(pkt, 8);
    return pkt;
}

function buildNlsvPacket(codec: number, flags: number, width: number, height: number, payload: Buffer): Buffer {
    const pkt = Buffer.allocUnsafe(24 + payload.length);
    pkt.write('NLSV', 0, 'ascii');
    pkt[4] = codec;
    pkt[5] = flags;
    pkt.writeUInt16BE(width, 6);
    pkt.writeUInt16BE(height, 8);
    pkt.writeUInt16BE(width * 2, 10);
    pkt.writeUInt16BE(height * 2, 12);
    pkt.writeUIntBE(123456, 14, 6);
    pkt.writeUInt32BE(payload.length, 20);
    payload.copy(pkt, 24);
    return pkt;
}

function buildNlsePacket(info: Record<string, unknown>): Buffer {
    const jsonBytes = Buffer.from(JSON.stringify(info), 'utf8');
    const pkt = Buffer.allocUnsafe(8 + jsonBytes.length);
    pkt.write('NLSE', 0, 'ascii');
    pkt.writeUInt32BE(jsonBytes.length, 4);
    jsonBytes.copy(pkt, 8);
    return pkt;
}

function encodeMaskedClientWsText(text: string): Buffer {
    const payload = Buffer.from(text, 'utf8');
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const header = Buffer.allocUnsafe(2 + 4);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
    const maskedPayload = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) {
        maskedPayload[i] = payload[i] ^ mask[i & 3];
    }
    return Buffer.concat([header, maskedPayload]);
}

test('StreamPacketSplitter reassembles fragmented and coalesced NLSM/NLSV/NLSE frames', () => {
    const splitter = new StreamPacketSplitter();
    const metaPkt = buildNlsmPacket({ codec: 'h265', encoder: 'c2.qti.hevc.encoder', width: 960, height: 432 });
    const videoPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0xaa, 0xbb]);
    const videoPkt = buildNlsvPacket(1, 0x01, 960, 432, videoPayload);
    const endPkt = buildNlsePacket({ ok: true });

    const combined = Buffer.concat([metaPkt, videoPkt, endPkt]);
    const collected = [
        ...splitter.push(combined.subarray(0, 5)),
        ...splitter.push(combined.subarray(5, metaPkt.length + 11)),
        ...splitter.push(combined.subarray(metaPkt.length + 11)),
    ];

    assert.equal(collected.length, 3);
    assert.equal(collected[0].kind, 'meta');
    if (collected[0].kind === 'meta') {
        assert.equal(collected[0].meta.codec, 'h265');
        assert.equal(collected[0].meta.encoder, 'c2.qti.hevc.encoder');
    }
    assert.equal(collected[1].kind, 'video');
    if (collected[1].kind === 'video') {
        assert.deepEqual(collected[1].packet, videoPkt);
    }
    assert.equal(collected[2].kind, 'end');
    if (collected[2].kind === 'end') {
        assert.equal(collected[2].info.ok, true);
    }
});

test('DaemonControlClient reuses single keep_alive socket across multiple calls', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nlk-ctl-test-'));
    let connectionCount = 0;
    const receivedMethods: string[] = [];

    const mockServer = net.createServer(sock => {
        connectionCount++;
        let buf = Buffer.alloc(0);
        sock.on('data', chunk => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 4) {
                const len = buf.readUInt32BE(0);
                if (buf.length < 4 + len) {
                    break;
                }
                const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')) as Record<string, unknown>;
                buf = buf.subarray(4 + len);
                receivedMethods.push(String(req.method));
                sock.write(encodeLengthPrefixedJson({ ok: true, result: { echo: req.method } }));
            }
        });
    });

    await new Promise<void>(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as net.AddressInfo).port;
    fs.writeFileSync(
        path.join(tmpHome, 'daemon.json'),
        JSON.stringify({ pid: process.pid, port, token: 'secret-tok', version: '0.1.2', stream: true, keep_alive: true })
    );

    const client = new DaemonControlClient(() => tmpHome);
    try {
        const r1 = await client.call<{ echo: string }>('devices', {});
        const r2 = await client.call<{ echo: string }>('device.call', { method: 'game.automation' });
        assert.equal(r1.ok, true);
        assert.equal(r1.result?.echo, 'devices');
        assert.equal(r2.ok, true);
        assert.equal(r2.result?.echo, 'device.call');
        assert.equal(connectionCount, 1);
        assert.deepEqual(receivedMethods, ['devices', 'device.call']);
    } finally {
        client.dispose();
        mockServer.close();
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('NetherLinkStreamServer bridges binary NLSV packets and upstream control messages over WebSocket', async () => {
    const videoPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]);
    const expectedVideoPacket = buildNlsvPacket(2, 0x01, 960, 544, videoPayload);
    let upstreamKeyframeReceived = false;

    const mockDaemon = net.createServer(sock => {
        let buf = Buffer.alloc(0);
        let upgraded = false;
        sock.on('data', chunk => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 4) {
                const len = buf.readUInt32BE(0);
                if (buf.length < 4 + len) {
                    break;
                }
                const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')) as Record<string, unknown>;
                buf = buf.subarray(4 + len);
                if (!upgraded) {
                    upgraded = true;
                    assert.equal(req.method, 'device.stream');
                    sock.write(encodeLengthPrefixedJson({ ok: true, result: { streaming: true } }));
                    sock.write(buildNlsmPacket({ codec: 'h264', width: 960, height: 544 }));
                    sock.write(expectedVideoPacket);
                } else if (req.op === 'keyframe') {
                    upstreamKeyframeReceived = true;
                    sock.write(buildNlsePacket({ ok: true }));
                }
            }
        });
    });

    await new Promise<void>(resolve => mockDaemon.listen(0, '127.0.0.1', resolve));
    const daemonPort = (mockDaemon.address() as net.AddressInfo).port;

    let observedMetaCodec = '';
    const streamServer = new NetherLinkStreamServer({
        ensureStreamDaemon: async () => ({
            pid: process.pid,
            port: daemonPort,
            token: 'tok-123',
            version: '0.1.2',
            streamCapable: true,
            keepAliveCapable: true,
        }),
        onStreamMeta: (_devId, meta) => {
            observedMetaCodec = meta.codec;
        },
    });

    try {
        const ep = await streamServer.ensureStarted();
        const wsKey = crypto.randomBytes(16).toString('base64');

        await new Promise<void>((resolve, reject) => {
            const clientSock = net.createConnection({ host: '127.0.0.1', port: ep.port }, () => {
                clientSock.write(
                    [
                        `GET /?token=${ep.token}&device=dev1&codecs=h265,h264&fps=30 HTTP/1.1`,
                        `Host: 127.0.0.1:${ep.port}`,
                        'Upgrade: websocket',
                        'Connection: Upgrade',
                        `Sec-WebSocket-Key: ${wsKey}`,
                        'Sec-WebSocket-Version: 13',
                        '\r\n',
                    ].join('\r\n')
                );
            });

            let rawBuf = Buffer.alloc(0);
            let httpDone = false;
            let gotBinaryVideo = false;

            clientSock.on('data', chunk => {
                rawBuf = Buffer.concat([rawBuf, chunk]);
                if (!httpDone) {
                    const idx = rawBuf.indexOf('\r\n\r\n');
                    if (idx < 0) {
                        return;
                    }
                    const headers = rawBuf.subarray(0, idx).toString('utf8');
                    assert.ok(headers.includes('101 Switching Protocols'));
                    rawBuf = rawBuf.subarray(idx + 4);
                    httpDone = true;
                }

                while (rawBuf.length >= 2) {
                    const opcode = rawBuf[0] & 0x0f;
                    let len = rawBuf[1] & 0x7f;
                    let offset = 2;
                    if (len === 126) {
                        if (rawBuf.length < 4) {
                            break;
                        }
                        len = rawBuf.readUInt16BE(2);
                        offset = 4;
                    }
                    if (rawBuf.length < offset + len) {
                        break;
                    }
                    const payload = rawBuf.subarray(offset, offset + len);
                    rawBuf = rawBuf.subarray(offset + len);

                    if (opcode === 0x02) {
                        assert.deepEqual(payload, expectedVideoPacket);
                        gotBinaryVideo = true;
                        clientSock.write(encodeMaskedClientWsText(JSON.stringify({ op: 'keyframe' })));
                    } else if (opcode === 0x01) {
                        const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
                        if (msg.type === 'end' && gotBinaryVideo) {
                            clientSock.destroy();
                            resolve();
                            return;
                        }
                    }
                }
            });

            clientSock.on('error', reject);
        });

        assert.equal(observedMetaCodec, 'h264');
        assert.equal(upstreamKeyframeReceived, true);
    } finally {
        streamServer.dispose();
        mockDaemon.close();
    }
});

test('NetherLinkStreamServer streams PC background window MJPEG NLSV frames and forwards silent input commands', async () => {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const forwardedInputs: Array<{ pid: number; cmd: Record<string, unknown> }> = [];
    let observedMetaCodec = '';
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>(r => {
        resolveClosed = r;
    });

    const streamServer = new NetherLinkStreamServer({
        ensureStreamDaemon: async () => null,
        onStreamMeta: (_devId, meta) => {
            observedMetaCodec = meta.codec;
        },
        onStreamClosed: () => {
            resolveClosed();
        },
        capturePcWindowFrame: async (pid, _maxHeight) => {
            if (pid !== 4242) {
                return null;
            }
            return {
                jpeg: fakeJpeg,
                width: 960,
                height: 540,
                fullWidth: 1920,
                fullHeight: 1080,
            };
        },
        postPcWindowInput: async (pid, cmd) => {
            forwardedInputs.push({ pid, cmd });
        },
    });

    try {
        const endpoint = await streamServer.ensureStarted();
        await new Promise<void>((resolve, reject) => {
            const wsKey = crypto.randomBytes(16).toString('base64');
            const clientSock = net.createConnection({ host: '127.0.0.1', port: endpoint.port }, () => {
                clientSock.write(
                    [
                        `GET /?token=${endpoint.token}&device=pc:4242&fps=20 HTTP/1.1`,
                        `Host: 127.0.0.1:${endpoint.port}`,
                        'Upgrade: websocket',
                        'Connection: Upgrade',
                        `Sec-WebSocket-Key: ${wsKey}`,
                        'Sec-WebSocket-Version: 13',
                        '\r\n',
                    ].join('\r\n')
                );
            });

            let rawBuf = Buffer.alloc(0);
            let httpDone = false;
            let gotMeta = false;
            let gotNlsv = false;

            clientSock.on('data', chunk => {
                rawBuf = Buffer.concat([rawBuf, chunk]);
                if (!httpDone) {
                    const idx = rawBuf.indexOf('\r\n\r\n');
                    if (idx < 0) {
                        return;
                    }
                    const headers = rawBuf.subarray(0, idx).toString('utf8');
                    assert.ok(headers.includes('101 Switching Protocols'));
                    rawBuf = rawBuf.subarray(idx + 4);
                    httpDone = true;
                }

                while (rawBuf.length >= 2) {
                    const opcode = rawBuf[0] & 0x0f;
                    let len = rawBuf[1] & 0x7f;
                    let offset = 2;
                    if (len === 126) {
                        if (rawBuf.length < 4) {
                            break;
                        }
                        len = rawBuf.readUInt16BE(2);
                        offset = 4;
                    }
                    if (rawBuf.length < offset + len) {
                        break;
                    }
                    const payload = rawBuf.subarray(offset, offset + len);
                    rawBuf = rawBuf.subarray(offset + len);

                    if (opcode === 0x01) {
                        const msg = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
                        if (msg.type === 'meta') {
                            gotMeta = true;
                        }
                    } else if (opcode === 0x02 && !gotNlsv) {
                        assert.equal(payload.subarray(0, 4).toString('ascii'), 'NLSV');
                        assert.equal(payload[4], 3); // CODEC_ID_MJPEG
                        assert.equal(payload.readUInt16BE(6), 960);
                        assert.equal(payload.readUInt16BE(8), 540);
                        assert.equal(payload.readUInt16BE(10), 1920);
                        assert.equal(payload.readUInt16BE(12), 1080);
                        assert.equal(payload.readUInt32BE(20), fakeJpeg.length);
                        assert.deepEqual(payload.subarray(24), fakeJpeg);
                        gotNlsv = true;

                        clientSock.write(
                            encodeMaskedClientWsText(
                                JSON.stringify({ op: 'touch', phase: 'down', x: 0.25, y: 0.75 })
                            )
                        );
                        clientSock.write(
                            encodeMaskedClientWsText(
                                JSON.stringify({ op: 'key', key: 'w', action: 'down' })
                            )
                        );
                        clientSock.write(
                            encodeMaskedClientWsText(
                                JSON.stringify({ op: 'text', text: '/say 你好' })
                            )
                        );
                        setTimeout(() => {
                            clientSock.destroy();
                            resolve();
                        }, 60);
                    }
                }
            });

            clientSock.on('error', reject);
            setTimeout(() => {
                if (gotMeta && gotNlsv) {
                    resolve();
                } else {
                    reject(new Error('Timed out waiting for PC stream frames'));
                }
            }, 3000).unref();
        });

        // 确定性等待服务端处理完 WebSocket 断开 cleanup 回调
        await closedPromise;

        assert.equal(observedMetaCodec, 'mjpeg');
        assert.ok(forwardedInputs.some(i => i.pid === 4242 && i.cmd.op === 'touch' && i.cmd.phase === 'down'));
        assert.ok(forwardedInputs.some(i => i.pid === 4242 && i.cmd.op === 'key' && i.cmd.key === 'w'));
        assert.ok(forwardedInputs.some(i => i.pid === 4242 && i.cmd.op === 'text' && i.cmd.text === '/say 你好'));
        assert.ok(forwardedInputs.some(i => i.pid === 4242 && i.cmd.op === 'touch' && i.cmd.phase === 'cancel'));
    } finally {
        streamServer.dispose();
    }
});
