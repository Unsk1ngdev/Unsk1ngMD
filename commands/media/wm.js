'use strict';

const mediaUtils = require('../../lib/media');
const serializeUtils = require('../../lib/serialize');
const audioStickerUtils = require('../../lib/audioSticker');
const audioStickerRefs = require('../../lib/audioStickerRefs');
const recentMessagesManager = require('../../lib/recentMessages');
const config = require('../../config');
const logger = require('../../lib/logger');
const AUDIO_STICKER_TARGET_BYTES = 950 * 1024;

function containsAudioStickerEnvelope(value, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    if (Object.prototype.hasOwnProperty.call(value, 'audioStickerMessage')) return true;
    return Object.values(value).some(child => containsAudioStickerEnvelope(child, seen));
}

function isAnimatedStickerBuffer(buffer) {
    return Buffer.isBuffer(buffer) && (
        buffer.includes(Buffer.from('ANIM')) ||
        buffer.includes(Buffer.from('ANMF'))
    );
}

function isWebPBuffer(buffer) {
    return Buffer.isBuffer(buffer) && buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP';
}

module.exports = {
    name: 'wm',
    alias: ['take', 'watermark', 'stickerwm', 'marcadeagua', 'sautor'],
    category: 'multimedia',
    desc: 'Cambia o crea la marca de agua de un sticker con tu nombre de usuario y frase personalizada',
    usage: '.wm [frase] o .wm [pack | autor] (respondiendo a sticker, imagen o video corto)',

    execute: async ({ sock, m, text, audioStickerReferenceStore = audioStickerRefs }) => {
        const jid = m.chat;

        // 1. Determinar tipo de multimedia
        const quoted = m.quoted;
        let isSticker = false;
        let isImage = false;
        let isVideo = false;
        let targetDuration = 0;

        if (quoted) {
            if (quoted.type === 'stickerMessage') {
                isSticker = true;
            } else if (quoted.type === 'imageMessage') {
                isImage = true;
            } else if (quoted.type === 'videoMessage' || quoted.type === 'ptvMessage') {
                isVideo = true;
                targetDuration = quoted.message?.videoMessage?.seconds || quoted.message?.ptvMessage?.seconds || 0;
            }
        } else if (m.type === 'imageMessage') {
            isImage = true;
        } else if (m.type === 'videoMessage' || m.type === 'ptvMessage') {
            isVideo = true;
            targetDuration = m.message?.videoMessage?.seconds || m.message?.ptvMessage?.seconds || 0;
        }

        if (!isSticker && !isImage && !isVideo) {
            const prefix = config.defaultPrefix || '.';
            return await sock.sendMessage(jid, {
                text: [
                    '🏷️ *MARCA DE AGUA PERSONALIZADA (.wm)*',
                    '',
                    '❌ *Debes responder a un sticker, imagen o video corto.*',
                    '',
                    '📌 *Ejemplos de uso:*',
                    `• *${prefix}wm hola* (Pone tu nombre arriba y "hola" abajo)`,
                    `• *${prefix}wm MiPack | MiFrase* (Personaliza ambos lados)`,
                    `• *${prefix}wm* (Usa tu nombre de usuario automáticamente)`,
                    '',
                    '_Unknown Codexツ</>_'
                ].join('\n')
            }, { quoted: m });
        }

        if (isVideo && targetDuration > 10) {
            return await sock.sendMessage(jid, {
                text: '❌ El video es demasiado largo (máximo 10 segundos para stickers animados).'
            }, { quoted: m });
        }

        // 2. Determinar Packname (Arriba) y Author (Abajo)
        const userNames = require('../../lib/userNames');
        const rawUser = (m.pushName || '').trim() || userNames.get(m.sender) || userNames.get(m.key?.participant) || '';
        const fallbackNum = (m.sender || m.key?.participant || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        const userName = rawUser || (fallbackNum ? `+${fallbackNum}` : 'Usuario');

        let packname = userName;
        let author = ''; // A secas: autor vacío para que WhatsApp solo muestre el nombre de usuario y nada más

        if (text && text.trim()) {
            const rawText = text.trim();
            if (rawText.includes('|')) {
                const parts = rawText.split('|').map(s => s.trim());
                packname = parts[0] || userName;
                author = parts.slice(1).join('|').trim() || userName;
            } else {
                // Si el usuario escribe una frase (ej: .wm hola),
                // arriba va su nombre de usuario y abajo la frase que escribió
                packname = userName;
                author = rawText;
            }
        }

        await m.react?.('⏳');

        let warnAudioUnavailable = false;
        try {
            const rawQuotedMessage = m.message?.[m.type]?.contextInfo?.quotedMessage;
            const quotedContent = {
                quotedSticker: quoted?.stickerMessage,
                quotedMessage: quoted?.message,
                rawQuotedMessage
            };
            const quotedStickerMessage = isSticker
                ? audioStickerReferenceStore.extractStickerMessage(quotedContent)
                : null;
            let audioStickerParts = isSticker
                ? audioStickerReferenceStore.extractAudioStickerParts(quotedContent)
                : null;
            let referenceStatus = { status: 'missing' };

            if (isSticker && !audioStickerParts && quotedStickerMessage) {
                referenceStatus = audioStickerReferenceStore.getBySticker(quotedStickerMessage);
                if (referenceStatus.status === 'found') {
                    audioStickerParts = {
                        stickerMessage: quotedStickerMessage,
                        audioMessage: referenceStatus.audioMessage,
                        isAnimated: referenceStatus.isAnimated
                    };
                }
            }

            if (isSticker && !audioStickerParts && quoted?.id) {
                const byMessageId = audioStickerReferenceStore.getByMessageId(quoted.id);
                if (byMessageId.status === 'found') {
                    referenceStatus = byMessageId;
                    audioStickerParts = {
                        stickerMessage: quotedStickerMessage,
                        audioMessage: byMessageId.audioMessage,
                        isAnimated: byMessageId.isAnimated
                    };
                } else if (byMessageId.status === 'expired') {
                    referenceStatus = byMessageId;
                }
            }

            if (isSticker && !audioStickerParts && quoted?.id) {
                const originalMessage = recentMessagesManager.getMessage({ id: quoted.id });
                const originalParts = audioStickerReferenceStore.extractAudioStickerParts(originalMessage);
                if (originalParts) {
                    audioStickerParts = {
                        ...originalParts,
                        isAnimated: Boolean(originalParts.stickerMessage.isAnimated)
                    };
                }
            }

            const hasAudioStickerEnvelope = Boolean(
                quoted?.isAudioSticker ||
                quoted?.type === 'audioStickerMessage' ||
                containsAudioStickerEnvelope(quoted?.message) ||
                containsAudioStickerEnvelope(rawQuotedMessage)
            );
            console.log('[WM] Diagnóstico de sticker citado:', JSON.stringify({
                handlerFile: __filename,
                webpValidation: true,
                quotedType: quoted?.type || null,
                stanzaId: quoted?.id || null,
                isAudioSticker: Boolean(quoted?.isAudioSticker),
                hasAudioStickerEnvelope,
                audioFound: Boolean(audioStickerParts),
                referenceStatus: referenceStatus.status,
                referenceStale: Boolean(referenceStatus.stale),
                stickerHashFound: Boolean(quotedStickerMessage?.fileSha256),
                stickerHashPrefix: quotedStickerMessage?.fileSha256
                    ? audioStickerReferenceStore.normalizeStickerHash(quotedStickerMessage.fileSha256)?.slice(0, 10)
                    : null,
                quotedKeys: Object.keys(quoted?.message || {}),
                rawQuotedKeys: Object.keys(rawQuotedMessage || {})
            }));

            warnAudioUnavailable = (!audioStickerParts && hasAudioStickerEnvelope) || referenceStatus.status === 'expired';

            // 3. Descargar el buffer multimedia
            const mediaBuffer = quoted ? await quoted.download() : await m.download();
            if (!mediaBuffer || mediaBuffer.length === 0) {
                await m.react?.('❌');
                return await sock.sendMessage(jid, {
                    text: '❌ No se pudo descargar el archivo multimedia.'
                }, { quoted: m });
            }

            let stickerBuffer;
            let normalizedStickerDuration = 0;
            let stickerWasConverted = false;
            let stickerNormalizationFailed = false;
            let stickerIsAnimated = Boolean(
                audioStickerParts?.isAnimated ?? audioStickerParts?.stickerMessage?.isAnimated
            ) || isAnimatedStickerBuffer(mediaBuffer);

            // 4. Procesar según el tipo
            if (isSticker) {
                if (isWebPBuffer(mediaBuffer)) {
                    try {
                        // En .wm, no aceptar el fallback silencioso de writeExif:
                        // el sticker debe quedar validado antes de adjuntarle audio.
                        stickerBuffer = await mediaUtils.writeExif(mediaBuffer, { packname, author, strict: true });
                    } catch (exifError) {
                        if (!audioStickerParts) throw exifError;
                        logger.warn(`[WM] node-webpmux no pudo leer el WebP citado; convertiré el sticker antes de enviarlo: ${exifError.message}`);
                        if (stickerIsAnimated) {
                            const converted = await audioStickerUtils.videoToSquareSticker(
                                mediaBuffer,
                                10,
                                { packname, author },
                                {
                                    adaptive: true,
                                    returnDetails: true,
                                    maxProcessingMs: audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS,
                                    strictExif: true
                                }
                            );
                            stickerBuffer = converted?.stickerBuffer;
                            normalizedStickerDuration = Number(converted?.duration) || 0;
                        } else {
                            stickerBuffer = await audioStickerUtils.imageToSquareSticker(
                                mediaBuffer,
                                { packname, author },
                                {
                                    maxProcessingMs: audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS,
                                    strictExif: true
                                }
                            );
                        }
                        stickerWasConverted = true;
                    }
                } else if (audioStickerParts) {
                    const signature = mediaBuffer.subarray(0, 12).toString('hex');
                    logger.warn(`[WM] La descarga no es WebP (mimetype=${audioStickerParts.stickerMessage?.mimetype || 'desconocido'}, firma=${signature}); intentaré convertirla.`);
                    if (stickerIsAnimated) {
                        const converted = await audioStickerUtils.videoToSquareSticker(
                            mediaBuffer,
                            10,
                            { packname, author },
                            {
                                adaptive: true,
                                returnDetails: true,
                                maxProcessingMs: audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS,
                                strictExif: true
                            }
                        );
                        stickerBuffer = converted?.stickerBuffer;
                        normalizedStickerDuration = Number(converted?.duration) || 0;
                        stickerWasConverted = true;
                    } else {
                        stickerBuffer = await audioStickerUtils.imageToSquareSticker(
                            mediaBuffer,
                            { packname, author },
                            {
                                maxProcessingMs: audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS,
                                strictExif: true
                            }
                        );
                        stickerWasConverted = true;
                    }
                } else {
                    throw new Error(`La descarga citada no es un WebP válido (firma ${mediaBuffer.subarray(0, 12).toString('hex')}).`);
                }
            } else if (isImage) {
                stickerBuffer = await mediaUtils.imageToSticker(mediaBuffer, { packname, author });
            } else if (isVideo) {
                stickerBuffer = await mediaUtils.videoToSticker(mediaBuffer, { packname, author });
            }

            if (!stickerBuffer) {
                throw new Error('No se pudo generar el buffer final del sticker.');
            }
            if (!isWebPBuffer(stickerBuffer)) {
                throw new Error(`El sticker procesado no produjo un WebP válido (firma ${stickerBuffer.subarray(0, 12).toString('hex')}).`);
            }

            // Los WebP pesados pueden salir por relay, pero el cliente no siempre
            // activa el audioSticker. Reconvertir solo los casos largos/pesados.
            if (isSticker && audioStickerParts) {
                const sourceAudioSeconds = Number(audioStickerParts.audioMessage.seconds || 0);
                const shouldNormalizeSticker =
                    !stickerWasConverted &&
                    (stickerBuffer.length >= AUDIO_STICKER_TARGET_BYTES || sourceAudioSeconds > 10);
                if (shouldNormalizeSticker) {
                    try {
                        if (stickerIsAnimated) {
                            const normalized = await audioStickerUtils.videoToSquareSticker(
                                mediaBuffer,
                                10,
                                { packname, author },
                                {
                                    adaptive: true,
                                    returnDetails: true,
                                    maxProcessingMs: audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS,
                                    strictExif: true
                                }
                            );
                            if (!normalized?.stickerBuffer || normalized.stickerBuffer.length >= 1024 * 1024) {
                                throw new Error('La conversión no produjo un sticker menor de 1 MB.');
                            }
                            stickerBuffer = normalized.stickerBuffer;
                            normalizedStickerDuration = Number(normalized.duration) || 0;
                        } else {
                            const normalized = await audioStickerUtils.imageToSquareSticker(
                                mediaBuffer,
                                { packname, author },
                                {
                                    maxProcessingMs: audioStickerUtils.DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS,
                                    strictExif: true
                                }
                            );
                            if (!normalized || normalized.length >= 1024 * 1024) {
                                throw new Error('La conversión no produjo un sticker menor de 1 MB.');
                            }
                            stickerBuffer = normalized;
                        }
                        logger.info(`[WM] Sticker con audio normalizado; animado=${stickerIsAnimated}, sticker=${stickerBuffer.length} bytes.`);
                    } catch (normalizationError) {
                        stickerNormalizationFailed = true;
                        logger.warn(`[WM] No pude normalizar el sticker; conservaré el original: ${normalizationError.message}`);
                    }
                }
            }

            // Si la optimización falla, todavía se puede intentar el audio con
            // el WebP original válido si respeta el límite estricto de WhatsApp.
            const originalAudioStickerIsUsable = stickerNormalizationFailed &&
                isWebPBuffer(stickerBuffer) && stickerBuffer.length < 1024 * 1024;
            if (audioStickerParts && (!stickerNormalizationFailed || originalAudioStickerIsUsable)) {
                try {
                    if (originalAudioStickerIsUsable) {
                        logger.warn('[WM] La optimización no terminó; intentaré conservar el audio con el WebP original válido.');
                    }
                    console.log('[WM] Audio recuperado; descargando y reenviando como sticker con sonido.');
                    let audioBuffer = await serializeUtils.downloadMediaMessage({
                        audioMessage: audioStickerParts.audioMessage
                    });
                    if (!audioBuffer || audioBuffer.length === 0) {
                        throw new Error('La referencia del audio no devolvió datos.');
                    }

                    const sourceAudioSeconds = Number(audioStickerParts.audioMessage.seconds || 0);
                    const audioLimitSeconds = normalizedStickerDuration > 0
                        ? Math.min(10, normalizedStickerDuration)
                        : 10;
                    const needsAudioConversion = audioBuffer.length >= 1024 * 1024 || sourceAudioSeconds > audioLimitSeconds;
                    let outputAudioSeconds = sourceAudioSeconds;
                    if (needsAudioConversion) {
                        audioBuffer = await audioStickerUtils.convertAudioToOpus(audioBuffer, audioLimitSeconds);
                        if (!audioBuffer || audioBuffer.length === 0 || audioBuffer.length >= 1024 * 1024) {
                            throw new Error('No se pudo comprimir el audio dentro del límite compatible.');
                        }
                        // Deja que Baileys calcule la duración real del audio ya recortado.
                        outputAudioSeconds = 0;
                        logger.info(`[WM] Audio largo o pesado convertido para reenviarlo (${audioBuffer.length} bytes).`);
                    }

                    const sentMessage = await audioStickerUtils.sendAudioSticker(sock, jid, {
                        stickerBuffer,
                        audioBuffer,
                        audioSeconds: outputAudioSeconds,
                        isAnimated: stickerIsAnimated,
                        expiration: audioStickerUtils.getEphemeralExpiration(m)
                    });
                    audioStickerReferenceStore.captureMessage({
                        key: sentMessage?.key,
                        message: sentMessage?.message
                    });
                    warnAudioUnavailable = false;
                    console.log(`[WM] Sticker con sonido enviado; audio=${audioBuffer.length} bytes.`);
                } catch (audioError) {
                    warnAudioUnavailable = true;
                    console.error('[WM] No pude recuperar/enviar el audio; usaré el envío normal de sticker:', audioError);
                    await sock.sendMessage(jid, { sticker: stickerBuffer }, { quoted: m });
                }
            } else {
                await sock.sendMessage(jid, {
                    sticker: stickerBuffer
                }, { quoted: m });
                if (stickerNormalizationFailed) {
                    warnAudioUnavailable = true;
                    logger.warn('[WM] Envié el sticker sin la envoltura de audio porque no se pudo normalizar de forma segura.');
                }
            }

            if (warnAudioUnavailable) {
                await sock.sendMessage(jid, {
                    text: stickerNormalizationFailed
                        ? 'Te envié el sticker, pero sin audio porque no se pudo optimizar dentro del tiempo permitido.'
                        : 'No pude recuperar el audio de este sticker. Reenvía el sticker con sonido original y vuelve a probar .wm.'
                }, { quoted: m });
            }

            await m.react?.('✅');

        } catch (err) {
            console.error('[WM ERROR] Falló el procesamiento del sticker:', err);
            logger.error('[WM ERROR]:', err.message);
            await m.react?.('❌');
            await sock.sendMessage(jid, {
                text: `❌ Ocurrió un error al procesar el sticker: ${err.message}`
            }, { quoted: m });
        }
    }
};

