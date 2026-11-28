'use strict';

const assert = require('assert');
const wmCmd = require('../commands/media/wm');
const config = require('../config');
const serializeUtils = require('../lib/serialize');
const audioStickerUtils = require('../lib/audioSticker');
const { createAudioStickerReferenceStore, AUDIO_STICKER_REF_TTL_MS } = require('../lib/audioStickerRefs');
const recentMessagesManager = require('../lib/recentMessages');

console.log('🧪 [TEST] Iniciando pruebas de comando .wm (Sticker Watermark)...');

// 1. Verificación de metadata y aliases
{
    assert.strictEqual(wmCmd.name, 'wm', 'El nombre principal debe ser wm');
    assert(Array.isArray(wmCmd.alias), 'alias debe ser un array');
    assert(wmCmd.alias.includes('take'), 'debe incluir alias take');
    assert(!wmCmd.alias.includes('robar'), 'NO debe incluir alias robar para evitar conflicto con economia');
    assert(wmCmd.alias.includes('watermark'), 'debe incluir alias watermark');
    assert(wmCmd.alias.includes('stickerwm'), 'debe incluir alias stickerwm');
    assert(wmCmd.alias.includes('sautor'), 'debe incluir alias sautor');
    assert.strictEqual(wmCmd.category, 'multimedia', 'la categoría debe ser multimedia');
    console.log('  ✅ Prueba 1 superada: Metadata y aliases de .wm verificados correctamente.');
}

// 2. Validación de rechazo cuando no hay multimedia ni citado
async function runAsyncTests() {
    let sentText = '';
    const mockSock = {
        sendMessage: async (jid, content) => {
            sentText = content.text || '';
            return { key: { id: 'msg_test' } };
        }
    };

    const mockMsgNoMedia = {
        chat: '12345@s.whatsapp.net',
        pushName: 'Carlos Dev',
        type: 'conversation',
        quoted: null,
        react: async () => {}
    };

    await wmCmd.execute({
        sock: mockSock,
        m: mockMsgNoMedia,
        text: 'hola'
    });

    assert(sentText.includes('Debes responder a un sticker, imagen o video corto'), 'Debe mostrar instrucciones cuando no hay multimedia');
    console.log('  ✅ Prueba 2 superada: Rechazo correcto con instrucciones ante ausencia de multimedia.');

    // 3. Procesamiento de Sticker citado con frase simple (Arriba: PushName, Abajo: Frase)
    let processedSticker = null;
    const sharp = require('sharp');
    const realWebp = await sharp({
        create: {
            width: 10,
            height: 10,
            channels: 4,
            background: { r: 255, g: 0, b: 0, alpha: 1 }
        }
    }).webp().toBuffer();

    const mockSockSticker = {
        sendMessage: async (jid, content) => {
            processedSticker = content.sticker;
            return { key: { id: 'msg_sticker' } };
        }
    };

    const mockMsgWithSticker = {
        chat: '12345@s.whatsapp.net',
        pushName: 'Alexander',
        type: 'extendedTextMessage',
        quoted: {
            type: 'stickerMessage',
            download: async () => realWebp
        },
        react: async () => {}
    };

    await wmCmd.execute({
        sock: mockSockSticker,
        m: mockMsgWithSticker,
        text: 'hola mi gente'
    });

    assert(processedSticker && Buffer.isBuffer(processedSticker), 'Debe generar y enviar un buffer de sticker');
    console.log('  ✅ Prueba 3 superada: Sticker citado re-empaquetado exitosamente con frase.');

    // 4. Procesamiento con separación explícita de Pack y Autor (Pack | Autor)
    let processedCustom = null;
    const mockSockCustom = {
        sendMessage: async (jid, content) => {
            processedCustom = content.sticker;
            return { key: { id: 'msg_custom' } };
        }
    };

    await wmCmd.execute({
        sock: mockSockCustom,
        m: mockMsgWithSticker,
        text: 'Mi Pack Especial | Creado por Alex'
    });

    assert(processedCustom && Buffer.isBuffer(processedCustom), 'Debe procesar correctamente pack | autor');
    console.log('  ✅ Prueba 4 superada: Packname y Autor explícitos procesados correctamente.');

    // 5. Procesamiento sin texto (solo .wm): Debe usar el nombre del usuario y NO 'Unknown Codex'
    let processedEmptyText = null;
    const mockSockEmpty = {
        sendMessage: async (jid, content) => {
            processedEmptyText = content.sticker;
            return { key: { id: 'msg_empty' } };
        }
    };

    await wmCmd.execute({
        sock: mockSockEmpty,
        m: mockMsgWithSticker,
        text: ''
    });

    assert(processedEmptyText && Buffer.isBuffer(processedEmptyText), 'Debe generar sticker cuando text está vacío');
    const strEmpty = processedEmptyText.toString('utf-8');
    assert(strEmpty.includes('Alexander'), 'Debe contener el nombre del usuario en los metadatos');
    assert(!strEmpty.includes('Unknown Codex'), 'NO debe contener "Unknown Codex" cuando se ejecuta sin texto');
    console.log('  ✅ Prueba 5 superada: Sin texto usa el nombre del usuario y no "Unknown Codex".');

    // 6. Un sticker con audio conserva su audio al actualizar el pack y el autor
    const originalDownload = serializeUtils.downloadMediaMessage;
    const originalSendAudioSticker = audioStickerUtils.sendAudioSticker;
    const originalOpusAudio = Buffer.from('audio original del sticker');
    let audioDownloadInput = null;
    let audioStickerSend = null;
    let sentAsPlainSticker = false;
    let sentAudioWarning = false;

    serializeUtils.downloadMediaMessage = async (message) => {
        audioDownloadInput = message;
        return originalOpusAudio;
    };
    audioStickerUtils.sendAudioSticker = async (sock, chat, options) => {
        audioStickerSend = { sock, chat, options };
    };

    try {
        const audioStickerMessage = {
            audioStickerMessage: {
                message: {
                    stickerMessage: {
                        isAnimated: true,
                        audioMessage: { url: 'https://media.test/sound.ogg' }
                    }
                }
            }
        };
        const sock = {
            user: { id: '12345@s.whatsapp.net' },
            sendMessage: async (jid, content) => {
                if (content.sticker) sentAsPlainSticker = true;
                if (content.text?.includes('no pude recuperarlo')) sentAudioWarning = true;
                return { key: { id: 'msg_sound_sticker' } };
            }
        };
        const serializedMessage = serializeUtils.serialize(sock, {
            key: {
                id: 'command-message',
                remoteJid: '12345@s.whatsapp.net',
                participant: '12345@s.whatsapp.net',
                fromMe: false
            },
            message: {
                extendedTextMessage: {
                    text: '.wm Mi Pack | Mi Autor',
                    contextInfo: {
                        stanzaId: 'sound-sticker-message',
                        participant: '12345@s.whatsapp.net',
                        quotedMessage: audioStickerMessage
                    }
                }
            }
        });
        assert.strictEqual(serializedMessage.quoted.type, 'stickerMessage', 'El serializador normaliza el tipo de sticker con audio');
        assert.strictEqual(serializedMessage.quoted.isAudioSticker, true, 'El serializador debe conservar que el citado tenía audioStickerMessage');
        serializedMessage.quoted.download = async () => realWebp;

        // El contexto original del comando es la fuente final si el objeto quoted llega reducido.
        serializedMessage.quoted.isAudioSticker = false;
        serializedMessage.quoted.stickerMessage = undefined;
        serializedMessage.quoted.audioMessage = undefined;
        serializedMessage.quoted.message = { stickerMessage: { mimetype: 'image/webp', isAnimated: true } };

        await wmCmd.execute({
            sock,
            m: serializedMessage,
            text: 'Mi Pack | Mi Autor'
        });
    } finally {
        serializeUtils.downloadMediaMessage = originalDownload;
        audioStickerUtils.sendAudioSticker = originalSendAudioSticker;
    }

    assert(audioStickerSend, 'Debe reenviar los stickers con audio usando el flujo existente de audio sticker');
    assert.strictEqual(audioDownloadInput?.audioMessage?.url, 'https://media.test/sound.ogg', 'Debe descargar el audio anidado del sticker citado');
    assert.strictEqual(audioStickerSend.options.audioBuffer, originalOpusAudio, 'Debe conservar el audio original');
    assert.strictEqual(audioStickerSend.options.isAnimated, true, 'Debe conservar la animación del sticker');
    assert(audioStickerSend.options.stickerBuffer.toString('utf-8').includes('Mi Pack'), 'Debe aplicar el pack solicitado al sticker con audio');
    assert(audioStickerSend.options.stickerBuffer.toString('utf-8').includes('Mi Autor'), 'Debe aplicar el autor solicitado al sticker con audio');
    assert.strictEqual(sentAsPlainSticker, false, 'No debe perder el audio enviándolo como sticker normal');
    assert.strictEqual(sentAudioWarning, false, 'No debe avisar fallo si el envío con audio sí funcionó');
    console.log('  ✅ Prueba 6 superada: .wm conserva el audio y actualiza pack/autor en stickers con sonido.');

    // 7. Si la cita solo trae stickerMessage, recuperar audio por fileSha256 del original
    const cachedRefs = createAudioStickerReferenceStore();
    const cachedStickerHash = Buffer.alloc(32, 42);
    const cachedAudio = {
        url: 'https://media.test/cached-sound.ogg',
        mediaKey: Buffer.alloc(32, 43),
        fileSha256: Buffer.alloc(32, 44),
        fileEncSha256: Buffer.alloc(32, 45),
        fileLength: 4321,
        seconds: 4,
        mimetype: 'audio/ogg; codecs=opus',
        mediaKeyTimestamp: 3000
    };
    cachedRefs.captureMessage({
        key: { id: 'cached-source' },
        message: {
            audioStickerMessage: {
                message: {
                    stickerMessage: {
                        fileSha256: cachedStickerHash,
                        mimetype: 'image/webp',
                        isAnimated: true,
                        audioMessage: cachedAudio
                    }
                }
            }
        }
    });

    const originalDownloadForHash = serializeUtils.downloadMediaMessage;
    const originalSendForHash = audioStickerUtils.sendAudioSticker;
    let sentCachedAudio = null;
    let cachedDownloadInput = null;
    serializeUtils.downloadMediaMessage = async ({ audioMessage }) => {
        cachedDownloadInput = audioMessage;
        return originalOpusAudio;
    };
    audioStickerUtils.sendAudioSticker = async (sock, chat, options) => {
        sentCachedAudio = options;
        return null;
    };
    try {
        await wmCmd.execute({
            sock: { sendMessage: async () => ({ key: { id: 'wm_cached' } }) },
            m: {
                chat: '12345@s.whatsapp.net',
                pushName: 'Alexander',
                type: 'extendedTextMessage',
                quoted: {
                    id: 'cached-source',
                    type: 'stickerMessage',
                    message: { stickerMessage: { fileSha256: cachedStickerHash, mimetype: 'image/webp' } },
                    download: async () => realWebp
                },
                react: async () => {}
            },
            text: 'Mi Pack | Mi Autor',
            audioStickerReferenceStore: cachedRefs
        });
    } finally {
        serializeUtils.downloadMediaMessage = originalDownloadForHash;
        audioStickerUtils.sendAudioSticker = originalSendForHash;
    }
    assert.strictEqual(sentCachedAudio?.audioBuffer, originalOpusAudio, 'Debe usar el almacén cuando la cita solo contiene la parte visual');
    assert.deepStrictEqual(cachedDownloadInput.mediaKey, cachedAudio.mediaKey, 'Debe reconstruir las claves binarias al recuperar la referencia');
    assert.strictEqual(sentCachedAudio.isAnimated, true, 'Debe conservar el estado animado del sticker registrado');
    console.log('  ✅ Prueba 7 superada: Recuperación del audio por huella cuando quotedMessage solo trae stickerMessage.');

    // 8. Si el índice por huella no existe, recuperar el original conservado por stanzaId
    const recentSoundId = 'wm_recent_original_sound';
    const recentAudio = { url: 'https://media.test/recent.ogg', mimetype: 'audio/ogg; codecs=opus', seconds: 3 };
    recentMessagesManager.add({
        key: { id: recentSoundId, remoteJid: '12345@s.whatsapp.net' },
        message: { audioStickerMessage: { message: { stickerMessage: { audioMessage: recentAudio } } } }
    });
    recentMessagesManager.add({
        key: { id: recentSoundId, remoteJid: '12345@s.whatsapp.net' },
        message: { stickerMessage: { mimetype: 'image/webp' } }
    });

    const originalRecentDownload = serializeUtils.downloadMediaMessage;
    const originalRecentSend = audioStickerUtils.sendAudioSticker;
    let recentAudioSent = false;
    serializeUtils.downloadMediaMessage = async () => originalOpusAudio;
    audioStickerUtils.sendAudioSticker = async () => { recentAudioSent = true; };
    try {
        await wmCmd.execute({
            sock: { sendMessage: async () => ({ key: { id: 'wm_recent_fallback' } }) },
            m: {
                chat: '12345@s.whatsapp.net',
                type: 'extendedTextMessage',
                quoted: {
                    id: recentSoundId,
                    type: 'stickerMessage',
                    message: { stickerMessage: { mimetype: 'image/webp' } },
                    download: async () => realWebp
                },
                react: async () => {}
            },
            text: '',
            audioStickerReferenceStore: createAudioStickerReferenceStore()
        });
    } finally {
        serializeUtils.downloadMediaMessage = originalRecentDownload;
        audioStickerUtils.sendAudioSticker = originalRecentSend;
    }
    assert.strictEqual(recentAudioSent, true, 'Debe recuperar el wrapper 134 del mensaje original guardado antes de normalizar');
    console.log('  ✅ Prueba 8 superada: Recuperación del mensaje original por stanzaId tras normalización.');

    // 9. Una referencia vencida conserva el camino antiguo y avisa sin intentar audio viejo
    let clockNow = 1000;
    const expiredRefs = createAudioStickerReferenceStore({ now: () => clockNow });
    const expiredHash = Buffer.alloc(32, 46);
    expiredRefs.rememberSticker({ fileSha256: expiredHash }, cachedAudio, false, 'expired-source');
    clockNow += AUDIO_STICKER_REF_TTL_MS + 1;
    let fallbackStickerSent = false;
    let expirationNotice = '';
    await wmCmd.execute({
        sock: {
            sendMessage: async (jid, content) => {
                if (content.sticker) fallbackStickerSent = true;
                expirationNotice = content.text || expirationNotice;
                return { key: { id: 'wm_expired' } };
            }
        },
        m: {
            chat: '12345@s.whatsapp.net',
            type: 'extendedTextMessage',
            quoted: {
                id: 'expired-source',
                type: 'stickerMessage',
                message: { stickerMessage: { fileSha256: expiredHash, mimetype: 'image/webp' } },
                download: async () => realWebp
            },
            react: async () => {}
        },
        text: '',
        audioStickerReferenceStore: expiredRefs
    });
    assert.strictEqual(fallbackStickerSent, true, 'Si la referencia expiró, debe enviar el sticker por la ruta antigua');
    assert(expirationNotice.includes('Reenvíalo') && expirationNotice.includes('20 minutos'), 'Debe avisar que la referencia venció');
    cachedRefs.dispose();
    expiredRefs.dispose();
    console.log('  ✅ Prueba 9 superada: Referencia expirada no se reutiliza y se informa al usuario.');
}

runAsyncTests().then(() => {
    console.log('🎉 [TEST] ¡Todas las pruebas de .wm pasaron exitosamente!');
}).catch(err => {
    console.error('❌ [TEST FAIL]:', err);
    process.exit(1);
});
