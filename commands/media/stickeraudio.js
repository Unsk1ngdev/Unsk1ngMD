'use strict';

/**
 * Comando: .stickeraudio
 * Respondiendo a imagen, video o sticker (o enviando imagen/video con caption .stickeraudio):
 * Prioridad de origen del audio:
 * 1. Si hay un audio guardado con .stcaudio para chat + usuario (vigente 2 min), lo usa y lo borra tras usarlo.
 * 2. Si es un VIDEO con audio audible (volumedetect): intenta hasta 10s y sincroniza sticker/audio.
 * 3. Si el video no tiene audio o está en silencio: prepara el sticker, lo guarda en sesión pendiente (2 min)
 *    y pide al usuario que responda con una nota de voz.
 * 4. Si es IMAGEN o STICKER existente sin audio guardado: prepara/conserva el sticker, guarda sesión pendiente
 *    (2 min) y pide nota de voz.
 */

const {
    getAudioSession,
    clearAudioSession,
    savePendingStickerSession,
    getEphemeralExpiration,
    convertAudioToOpus,
    detectVideoAudio,
    imageToSquareSticker,
    videoToSquareSticker,
    sendAudioSticker,
    DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS
} = require('../../lib/audioSticker');
const { isFfmpegAvailable } = require('../../lib/ffmpeg');
const logger = require('../../lib/logger');

module.exports = {
    name: 'stickeraudio',
    alias: ['sa'],
    category: 'multimedia',
    desc: 'Crea un sticker con sonido de WhatsApp (campo 134 + audioMessage 26)',
    usage: '.stickeraudio (respondiendo a imagen, video o sticker)',

    execute: async ({ sock, m, text }) => {
        const chat = m.chat;
        const sender = m.sender || m.key?.participant || m.chat;

        // Detectar tipo de medio citado o directo
        const isQuotedImage = Boolean(m.quoted && (m.quoted.type === 'imageMessage' || Boolean(m.quoted.message?.imageMessage)));
        const isDirectImage = Boolean(m.type === 'imageMessage' || Boolean(m.message?.imageMessage));
        const isImage = isQuotedImage || isDirectImage;

        const isQuotedVideo = Boolean(m.quoted && (m.quoted.type === 'videoMessage' || m.quoted.type === 'ptvMessage' || Boolean(m.quoted.message?.videoMessage) || Boolean(m.quoted.message?.ptvMessage)));
        const isDirectVideo = Boolean(m.type === 'videoMessage' || m.type === 'ptvMessage' || Boolean(m.message?.videoMessage) || Boolean(m.message?.ptvMessage));
        const isVideo = isQuotedVideo || isDirectVideo;

        const isQuotedSticker = Boolean(m.quoted && (m.quoted.type === 'stickerMessage' || Boolean(m.quoted.message?.stickerMessage)));
        const isSticker = isQuotedSticker;

        if (!isImage && !isVideo && !isSticker) {
            const savedAudio = getAudioSession(chat, sender);
            if (savedAudio) {
                return await m.reply(
                    '🎙️ Ya tienes un audio guardado. Ahora responde a una *imagen*, *video* o *sticker* con *.stickeraudio*.'
                );
            }
            return await m.reply(
                '🔊 *STICKER CON AUDIO*\n\n' +
                '• Responde a una *imagen*, *video* o *sticker* con *.stickeraudio*\n' +
                '• O guarda primero un audio respondiendo a una nota de voz con *.stcaudio* y luego usa *.stickeraudio*.'
            );
        }

        if (!isFfmpegAvailable() && !isSticker) {
            console.error('[STICKERAUDIO] FFmpeg no está instalado.');
            return await m.reply('❌ FFmpeg no está instalado en el servidor. No se puede convertir la multimedia.');
        }

        await m.react('⏳');

        try {
            // Descargar medio visual (directo o citado)
            const mediaBuffer = (isQuotedImage || isQuotedVideo || isQuotedSticker)
                ? await m.quoted.download()
                : await m.download();

            if (!mediaBuffer || mediaBuffer.length === 0) {
                await m.react('❌');
                return await m.reply('❌ No se pudo descargar la imagen, video o sticker.');
            }

            // Metadatos EXIF opcionales (pack|autor)
            const metadata = {};
            if (text && text.includes('|')) {
                const parts = text.split('|').map(s => s.trim());
                if (parts[0]) metadata.packname = parts[0];
                if (parts[1]) metadata.author = parts[1];
            }

            const expiration = getEphemeralExpiration(m);
            const savedAudio = getAudioSession(chat, sender);

            // ── PRIORIDAD 1: Hay audio guardado vigente con .stcaudio ──
            if (savedAudio && savedAudio.audioBuffer) {
                let stickerBuffer;
                let audioBuffer = savedAudio.audioBuffer;
                let isAnimated = false;

                if (isSticker) {
                    // Conservar sticker existente sin modificar imagen/animación
                    if (mediaBuffer.length >= 1024 * 1024) {
                        throw new Error('El sticker existente pesa 1 MB o más y WhatsApp lo rechazaría.');
                    }
                    stickerBuffer = mediaBuffer;
                    isAnimated = Boolean(m.quoted?.message?.stickerMessage?.isAnimated);
                } else if (isImage) {
                    stickerBuffer = await imageToSquareSticker(mediaBuffer, metadata);
                    isAnimated = false;
                } else {
                    // Video con audio guardado manual -> adaptar duración hasta 10s.
                    const converted = await videoToSquareSticker(mediaBuffer, 10, metadata, {
                        adaptive: true,
                        returnDetails: true,
                        maxProcessingMs: DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS
                    });
                    stickerBuffer = converted.stickerBuffer;
                    if (converted.duration < 10) {
                        audioBuffer = await convertAudioToOpus(audioBuffer, converted.duration);
                    }
                    isAnimated = true;
                }

                await sendAudioSticker(sock, chat, {
                    stickerBuffer,
                    audioBuffer,
                    isAnimated,
                    expiration
                    // Sin quotedMsg: causa crash en normalizeMessageContent con audioStickerMessage
                });

                // Borrar el audio guardado tras usarlo
                clearAudioSession(chat, sender);
                await m.react('✅');
                return;
            }

            // ── PRIORIDAD 2 y 3: El citado/enviado es un VIDEO y NO hay audio guardado ──
            if (isVideo) {
                const { hasAudibleAudio } = await detectVideoAudio(mediaBuffer);

                if (hasAudibleAudio) {
                    // Prioridad 2: intenta hasta 10s; si la compresión recorta el sticker,
                    // usa exactamente ese mismo límite para extraer el audio.
                    const converted = await videoToSquareSticker(mediaBuffer, 10, metadata, {
                        adaptive: true,
                        returnDetails: true,
                        maxProcessingMs: DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS
                    });
                    const opusAudio = await convertAudioToOpus(mediaBuffer, converted.duration);

                    await sendAudioSticker(sock, chat, {
                        stickerBuffer: converted.stickerBuffer,
                        audioBuffer: opusAudio,
                        isAnimated: true,
                        expiration
                        // Sin quotedMsg
                    });

                    await m.react('✅');
                    return;
                }

                // Prioridad 3: Video sin pista de audio o en silencio -> sesión pendiente
                const converted = await videoToSquareSticker(mediaBuffer, 10, metadata, {
                    adaptive: true,
                    returnDetails: true,
                    maxProcessingMs: DEFAULT_MEDIA_PROCESSING_TIMEOUT_MS
                });
                savePendingStickerSession(chat, sender, converted.stickerBuffer, true, expiration, converted.duration);

                await m.react('🎙️');
                return await m.reply(
                    `🔇 Este video no tiene audio audible. Tu sticker animado de hasta ${converted.duration}s ya está listo.\n` +
                    '👉 Ahora envía una *nota de voz* (o responde a un audio con *.stcaudio*) en los próximos 2 minutos para agregarle sonido.'
                );
            }

            // ── PRIORIDAD 4: IMAGEN o STICKER existente sin audio guardado -> sesión pendiente ──
            let stickerBuffer;
            let isAnimated = false;

            if (isSticker) {
                if (mediaBuffer.length >= 1024 * 1024) {
                    throw new Error('El sticker existente pesa 1 MB o más y WhatsApp lo rechazaría.');
                }
                stickerBuffer = mediaBuffer;
                isAnimated = Boolean(m.quoted?.message?.stickerMessage?.isAnimated);
            } else {
                stickerBuffer = await imageToSquareSticker(mediaBuffer, metadata);
                isAnimated = false;
            }

            savePendingStickerSession(chat, sender, stickerBuffer, isAnimated, expiration);

            await m.react('🎙️');
            return await m.reply(
                '✅ Sticker preparado. Ahora envía una *nota de voz* directamente (o responde a un audio con *.stcaudio*) en los próximos 2 minutos para ponerle sonido.'
            );
        } catch (err) {
            console.error('[STICKERAUDIO] Error:', err);
            logger.error(`[STICKERAUDIO] Error: ${err.message}`);
            await m.react('❌');
            return await m.reply(`❌ Error procesando el sticker con audio: ${err.message}`);
        }
    }
};
