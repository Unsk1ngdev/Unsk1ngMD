'use strict';

const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
    createAudioStickerReferenceStore,
    extractAudioStickerParts,
    AUDIO_STICKER_REF_TTL_MS
} = require('../lib/audioStickerRefs');

async function run() {
    const filePath = path.join(os.tmpdir(), `audio-sticker-refs-${crypto.randomUUID()}.json`);
    let now = 1000;
    const store = createAudioStickerReferenceStore({ filePath, now: () => now });
    const stickerHash = Buffer.alloc(32, 7);
    const audioHash = Buffer.alloc(32, 8);
    const mediaKey = Buffer.alloc(32, 9);
    const stickerMessage = {
        mimetype: 'image/webp',
        isAnimated: true,
        fileSha256: stickerHash,
        audioMessage: {
            url: 'https://media.example/audio',
            directPath: '/audio/path',
            mediaKey,
            fileSha256: audioHash,
            fileEncSha256: Buffer.alloc(32, 10),
            fileLength: 1234,
            seconds: 5,
            mimetype: 'audio/ogg; codecs=opus',
            mediaKeyTimestamp: 2000,
            ptt: false,
            waveform: Buffer.from('do not persist extra audio fields')
        }
    };
    const wrapped = { audioStickerMessage: { message: { stickerMessage } } };

    try {
        const parts = extractAudioStickerParts(wrapped);
        assert.strictEqual(parts?.stickerMessage, stickerMessage);
        assert.strictEqual(parts?.audioMessage, stickerMessage.audioMessage);

        assert.strictEqual(store.captureMessage({
            key: { id: 'source-message' },
            message: wrapped
        }), true);

        const match = store.getBySticker({ fileSha256: Buffer.from(stickerHash) });
        assert.strictEqual(match.status, 'found');
        assert.strictEqual(match.isAnimated, true);
        assert.deepStrictEqual(match.audioMessage.mediaKey, mediaKey);
        assert.strictEqual(match.audioMessage.seconds, 5);
        assert.strictEqual(match.audioMessage.waveform, undefined, 'Solo debe persistir la referencia de descarga permitida');

        assert.strictEqual(store.captureMessage({
            key: { id: 'source-without-hash' },
            message: {
                stickerMessage: {
                    mimetype: 'image/webp',
                    audioMessage: { mediaKey, mimetype: 'audio/ogg; codecs=opus' }
                }
            }
        }), true, 'Si falta la huella, debe conservar el respaldo por ID del mensaje');
        assert.strictEqual(store.getByMessageId('source-without-hash').status, 'found');

        await store.flush();
        const persisted = await fs.readJson(filePath);
        const serialized = JSON.stringify(persisted);
        assert.ok(serialized.includes('audio/ogg; codecs=opus'));
        assert.ok(!serialized.includes('do not persist extra audio fields'));

        now += AUDIO_STICKER_REF_TTL_MS + 1;
        const expired = store.getByMessageId('source-message');
        assert.strictEqual(expired.status, 'expired');
        assert.strictEqual(expired.audioMessage, undefined, 'No debe entregar referencias de medios expiradas');

        for (let i = 0; i < 55; i++) {
            store.rememberSticker({ fileSha256: Buffer.alloc(32, i + 30) }, {
                mediaKey: Buffer.alloc(32, i + 50),
                seconds: 1,
                mimetype: 'audio/ogg; codecs=opus'
            }, false, `message-${i}`);
        }
        assert.ok(store.size <= 50, 'El almacén debe limitarse a 50 referencias');
        console.log('✅ Referencias de audio: captura por hash, persistencia, TTL y límite de 50 verificados.');
    } finally {
        await store.flush();
        store.dispose();
        await fs.remove(filePath);
    }
}

run().catch(err => {
    console.error('❌ audioStickerRefs.test failed:', err);
    process.exitCode = 1;
});
