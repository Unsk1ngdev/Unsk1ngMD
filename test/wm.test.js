'use strict';

const assert = require('assert');
const wmCmd = require('../commands/media/wm');
const config = require('../config');
const mediaUtils = require('../lib/media');
const serializeUtils = require('../lib/serialize');
const audioStickerUtils = require('../lib/audioSticker');
const audioStickerReferenceStore = require('../lib/audioStickerRefs');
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

    const offsetBacking = Buffer.concat([Buffer.from([1, 2, 3]), realWebp, Buffer.from([4, 5])]);
    const offsetWebp = offsetBacking.subarray(3, 3 + realWebp.length);
    const exifOffsetResult = await mediaUtils.writeExif(offsetWebp, { packname: 'Offset check', strict: true });
    assert.strictEqual(exifOffsetResult.toString('ascii', 0, 4), 'RIFF', 'writeExif debe leer un WebP con byteOffset distinto de cero');
    assert.strictEqual(exifOffsetResult.toString('ascii', 8, 12), 'WEBP', 'writeExif debe preservar el formato WebP al normalizar el buffer');
    console.log('  ✅ Prueba adicional: writeExif admite buffers WebP con byteOffset distinto de cero.');
    await assert.rejects(
        mediaUtils.writeExif(Buffer.from('not-a-webp'), { strict: true }),
        /header/i,
        'writeExif debe propagar el error cuando se solicita modo estricto'
    );
    console.log('  ✅ Prueba adicional: writeExif estricto no oculta una cabecera inválida.');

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

    // 9. Una referencia que superó el TTL sigue disponible para intentar descargar su audio
    let clockNow = 1000;
    const expiredRefs = createAudioStickerReferenceStore({ now: () => clockNow });
    const expiredHash = Buffer.alloc(32, 46);
    expiredRefs.rememberSticker({ fileSha256: expiredHash }, cachedAudio, false, 'expired-source');
    clockNow += AUDIO_STICKER_REF_TTL_MS + 1;
    let fallbackStickerSent = false;
    let expirationNotice = '';
    let staleAudioSent = false;
    const originalStaleDownload = serializeUtils.downloadMediaMessage;
    const originalStaleSend = audioStickerUtils.sendAudioSticker;
    serializeUtils.downloadMediaMessage = async () => originalOpusAudio;
    audioStickerUtils.sendAudioSticker = async () => {
        staleAudioSent = true;
        return { key: { id: 'wm_stale_reference' }, message: {} };
    };
    try {
        await wmCmd.execute({
            sock: {
                sendMessage: async (jid, content) => {
                    if (content.sticker) fallbackStickerSent = true;
                    expirationNotice = content.text || expirationNotice;
                    return { key: { id: 'wm_stale_reference' } };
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
    } finally {
        serializeUtils.downloadMediaMessage = originalStaleDownload;
        audioStickerUtils.sendAudioSticker = originalStaleSend;
    }
    const staleReference = expiredRefs.getBySticker({ fileSha256: expiredHash });
    assert.strictEqual(staleReference.status, 'found', 'El almacén debe conservar la referencia aunque supere el TTL');
    assert.strictEqual(staleReference.stale, true, 'Debe marcar la referencia antigua para diagnóstico');
    assert.strictEqual(staleAudioSent, true, 'wm debe intentar reenviar el audio de una referencia antigua');
    assert.strictEqual(fallbackStickerSent, false, 'No debe degradar a sticker normal solo por superar el TTL local');
    assert.strictEqual(expirationNotice, '', 'No debe avisar que la referencia venció si aún se pudo usar');
    console.log('  ✅ Prueba 9 superada: Referencia antigua conservada y reenviada con audio.');

    // 10. Una referencia borrada por una versión antigua aún puede recuperarse del mensaje original en RAM
    const legacyMessageId = 'wm_legacy_expired_reference';
    const legacyHash = Buffer.alloc(32, 47);
    recentMessagesManager.add({
        key: { id: legacyMessageId, remoteJid: '12345@s.whatsapp.net', fromMe: true },
        message: {
            audioStickerMessage: {
                message: {
                    stickerMessage: {
                        fileSha256: legacyHash,
                        mimetype: 'image/webp',
                        isAnimated: false,
                        audioMessage: cachedAudio
                    }
                }
            }
        }
    });
    let legacyAudioSent = false;
    const originalLegacyDownload = serializeUtils.downloadMediaMessage;
    const originalLegacySend = audioStickerUtils.sendAudioSticker;
    serializeUtils.downloadMediaMessage = async () => originalOpusAudio;
    audioStickerUtils.sendAudioSticker = async () => {
        legacyAudioSent = true;
        return { key: { id: 'wm_legacy_recovered' }, message: {} };
    };
    try {
        await wmCmd.execute({
            sock: { sendMessage: async () => ({ key: { id: 'wm_legacy_recovered' } }) },
            m: {
                chat: '12345@s.whatsapp.net',
                type: 'extendedTextMessage',
                quoted: {
                    id: legacyMessageId,
                    type: 'stickerMessage',
                    message: { stickerMessage: { fileSha256: legacyHash, mimetype: 'image/webp' } },
                    download: async () => realWebp
                },
                react: async () => {}
            },
            text: '',
            audioStickerReferenceStore: {
                extractStickerMessage: audioStickerReferenceStore.extractStickerMessage,
                extractAudioStickerParts: audioStickerReferenceStore.extractAudioStickerParts,
                getBySticker: () => ({ status: 'expired' }),
                getByMessageId: () => ({ status: 'expired' }),
                normalizeStickerHash: audioStickerReferenceStore.normalizeStickerHash,
                captureMessage: () => false
            }
        });
    } finally {
        serializeUtils.downloadMediaMessage = originalLegacyDownload;
        audioStickerUtils.sendAudioSticker = originalLegacySend;
    }
    assert.strictEqual(legacyAudioSent, true, 'Aunque falte la referencia persistente, debe intentar recuperarla del mensaje original reciente');
    console.log('  ✅ Prueba 10 superada: Recuperación de referencia antigua desde el mensaje original en RAM.');

    // 11. Una descarga que no es WebP se convierte antes de adjuntar el audio
    const originalImageConversion = audioStickerUtils.imageToSquareSticker;
    const originalSendForInvalidWebP = audioStickerUtils.sendAudioSticker;
    const originalDownloadForInvalidWebP = serializeUtils.downloadMediaMessage;
    const invalidStickerBytes = Buffer.from('payload-no-es-webp');
    const invalidStickerMessage = {
        mimetype: 'image/webp',
        fileSha256: Buffer.alloc(32, 51),
        isAnimated: false
    };
    const invalidAudioMessage = {
        url: 'https://media.test/invalid-source.ogg',
        seconds: 3,
        mimetype: 'audio/ogg; codecs=opus'
    };
    let conversionInput = null;
    let invalidWebpAudioSend = null;
    audioStickerUtils.imageToSquareSticker = async buffer => {
        conversionInput = buffer;
        return realWebp;
    };
    audioStickerUtils.sendAudioSticker = async (sock, chat, options) => {
        invalidWebpAudioSend = options;
        return { key: { id: 'wm_converted_source' }, message: {} };
    };
    serializeUtils.downloadMediaMessage = async () => originalOpusAudio;
    try {
        await wmCmd.execute({
            sock: { sendMessage: async () => ({ key: { id: 'wm_invalid_source' } }) },
            m: {
                chat: '12345@s.whatsapp.net',
                type: 'extendedTextMessage',
                quoted: {
                    id: 'invalid-webp-source',
                    type: 'stickerMessage',
                    message: { stickerMessage: invalidStickerMessage },
                    download: async () => invalidStickerBytes
                },
                react: async () => {}
            },
            text: '',
            audioStickerReferenceStore: {
                extractStickerMessage: () => invalidStickerMessage,
                extractAudioStickerParts: () => ({
                    stickerMessage: invalidStickerMessage,
                    audioMessage: invalidAudioMessage,
                    isAnimated: false
                }),
                normalizeStickerHash: () => 'test-hash',
                captureMessage: () => true
            }
        });
    } finally {
        audioStickerUtils.imageToSquareSticker = originalImageConversion;
        audioStickerUtils.sendAudioSticker = originalSendForInvalidWebP;
        serializeUtils.downloadMediaMessage = originalDownloadForInvalidWebP;
    }
    assert.strictEqual(conversionInput, invalidStickerBytes, 'Un buffer sin cabecera RIFF debe entrar por conversión y no por writeExif');
    assert.strictEqual(invalidWebpAudioSend?.stickerBuffer, realWebp, 'AudioSticker debe recibir el WebP válido convertido');

    // 12. Si node-webpmux rechaza un WebP que pasó la firma, .wm debe convertirlo en lugar de enviar el original
    const originalWriteExif = mediaUtils.writeExif;
    const originalImageConversionStrict = audioStickerUtils.imageToSquareSticker;
    const originalSendStrict = audioStickerUtils.sendAudioSticker;
    const originalDownloadStrict = serializeUtils.downloadMediaMessage;
    let strictConversionInput = null;
    let strictAudioStickerSend = null;
    mediaUtils.writeExif = async () => { throw new Error('Bad header (not RIFF)'); };
    audioStickerUtils.imageToSquareSticker = async buffer => {
        strictConversionInput = buffer;
        return realWebp;
    };
    audioStickerUtils.sendAudioSticker = async (sock, chat, options) => {
        strictAudioStickerSend = options;
        return { key: { id: 'wm_strict_exif_recovery' }, message: {} };
    };
    serializeUtils.downloadMediaMessage = async () => originalOpusAudio;
    try {
        await wmCmd.execute({
            sock: { sendMessage: async () => ({ key: { id: 'wm_strict_exif_recovery' } }) },
            m: {
                chat: '12345@s.whatsapp.net',
                type: 'extendedTextMessage',
                quoted: {
                    id: 'strict-exif-source',
                    type: 'stickerMessage',
                    message: { stickerMessage: { ...invalidStickerMessage, fileSha256: Buffer.alloc(32, 52) } },
                    download: async () => realWebp
                },
                react: async () => {}
            },
            text: '',
            audioStickerReferenceStore: {
                extractStickerMessage: () => ({ ...invalidStickerMessage, fileSha256: Buffer.alloc(32, 52) }),
                extractAudioStickerParts: () => ({
                    stickerMessage: { ...invalidStickerMessage, fileSha256: Buffer.alloc(32, 52) },
                    audioMessage: invalidAudioMessage,
                    isAnimated: false
                }),
                normalizeStickerHash: () => 'strict-test-hash',
                captureMessage: () => true
            }
        });
    } finally {
        mediaUtils.writeExif = originalWriteExif;
        audioStickerUtils.imageToSquareSticker = originalImageConversionStrict;
        audioStickerUtils.sendAudioSticker = originalSendStrict;
        serializeUtils.downloadMediaMessage = originalDownloadStrict;
    }
    assert.strictEqual(strictConversionInput, realWebp, 'Si writeExif falla, debe pasar el WebP al conversor');
    assert.strictEqual(strictAudioStickerSend?.stickerBuffer, realWebp, 'No debe adjuntar audio al buffer original que writeExif rechazó');

    // 13. Si falla la optimización, aún se intenta AudioSticker con el original válido menor de 1 MB
    const originalWriteExifFallback = mediaUtils.writeExif;
    const originalVideoConversionFallback = audioStickerUtils.videoToSquareSticker;
    const originalAudioSendFallback = audioStickerUtils.sendAudioSticker;
    const originalAudioDownloadFallback = serializeUtils.downloadMediaMessage;
    const largeOriginalWebp = Buffer.concat([realWebp, Buffer.alloc(950 * 1024 - realWebp.length)]);
    let fallbackAudioStickerSend = null;
    let normalizationOptions = null;
    let fallbackPlainStickerSent = false;
    let fallbackText = '';
    mediaUtils.writeExif = async () => largeOriginalWebp;
    audioStickerUtils.videoToSquareSticker = async (_buffer, _seconds, _metadata, options) => {
        normalizationOptions = options;
        throw new Error('límite de tiempo agotado');
    };
    audioStickerUtils.sendAudioSticker = async (sock, chat, options) => {
        fallbackAudioStickerSend = options;
        return { key: { id: 'wm_audio_original_fallback' }, message: {} };
    };
    serializeUtils.downloadMediaMessage = async () => originalOpusAudio;
    try {
        await wmCmd.execute({
            sock: {
                sendMessage: async (jid, content) => {
                    if (content.sticker) fallbackPlainStickerSent = true;
                    fallbackText = content.text || fallbackText;
                    return { key: { id: 'wm_audio_original_fallback' } };
                }
            },
            m: {
                chat: '12345@s.whatsapp.net',
                type: 'extendedTextMessage',
                quoted: {
                    id: 'wm_original_audio_fallback',
                    type: 'stickerMessage',
                    message: { stickerMessage: { mimetype: 'image/webp', isAnimated: true } },
                    download: async () => realWebp
                },
                react: async () => {}
            },
            text: '',
            audioStickerReferenceStore: {
                extractStickerMessage: () => ({ mimetype: 'image/webp', isAnimated: true, fileSha256: Buffer.alloc(32, 53) }),
                extractAudioStickerParts: () => ({
                    stickerMessage: { mimetype: 'image/webp', isAnimated: true, fileSha256: Buffer.alloc(32, 53) },
                    audioMessage: { ...invalidAudioMessage, seconds: 5 },
                    isAnimated: true
                }),
                normalizeStickerHash: () => 'audio-fallback-hash',
                captureMessage: () => true
            }
        });
    } finally {
        mediaUtils.writeExif = originalWriteExifFallback;
        audioStickerUtils.videoToSquareSticker = originalVideoConversionFallback;
        audioStickerUtils.sendAudioSticker = originalAudioSendFallback;
        serializeUtils.downloadMediaMessage = originalAudioDownloadFallback;
    }
    assert(fallbackAudioStickerSend, 'Debe intentar el envío con audio tras fallar la optimización');
    assert.strictEqual(normalizationOptions?.maxProcessingMs, audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS, 'La normalización de .wm debe usar el límite ampliado de procesamiento');
    assert.strictEqual(fallbackAudioStickerSend.stickerBuffer, largeOriginalWebp, 'Debe usar el original válido bajo 1 MB');
    assert.strictEqual(fallbackPlainStickerSent, false, 'No debe degradar a sticker normal si el AudioSticker pudo enviarse');
    assert.strictEqual(fallbackText, '', 'No debe mostrar el aviso de pérdida de audio si el envío con audio funcionó');

    cachedRefs.dispose();
    expiredRefs.dispose();
    console.log('  ✅ Prueba 11 superada: La descarga sin cabecera WebP se convierte antes de enviarse con audio.');
    console.log('  ✅ Prueba 12 superada: Un rechazo de node-webpmux fuerza la conversión antes del envío con audio.');
    console.log('  ✅ Prueba 13 superada: Si falla la optimización, usa el original válido para intentar enviar el audio.');
}

runAsyncTests().then(() => {
    console.log('🎉 [TEST] ¡Todas las pruebas de .wm pasaron exitosamente!');
}).catch(err => {
    console.error('❌ [TEST FAIL]:', err);
    process.exit(1);
});
