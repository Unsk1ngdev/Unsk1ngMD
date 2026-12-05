'use strict';

/**
 * Comando: .stcaudio
 * Respondiendo a una nota de voz o audio:
 * - Descarga el audio, lo convierte a Opus en OGG mono (máx 10s) con los flags obligatorios de FFmpeg
 * - Lo guarda en caché por chat + usuario (expira en 2 minutos)
 * - Si existe una sesión de sticker pendiente para ese chat + usuario, completa y envía el sticker con sonido de inmediato
 * - Si no hay sesión pendiente, confirma: "Audio guardado. Ahora responde a una imagen, video o sticker con .stickeraudio"
 */

const {
    saveAudioSession,
    getPendingStickerSession,
    clearPendingStickerSession,
    getEphemeralExpiration,
    convertAudioToOpus,
    sendAudioSticker
} = require('../../lib/audioSticker');
const { isFfmpegAvailable } = require('../../lib/ffmpeg');
const logger = require('../../lib/logger');

/**
 * Completa una sesión pendiente de sticker usando un mensaje de audio/nota de voz
 */
async function completePendingWithAudio(sock, m, pending) {
    const chat = m.chat;
    const sender = m.sender || m.key?.participant || m.chat;

    if (!isFfmpegAvailable()) {
        console.error('[STCAUDIO] FFmpeg no está instalado.');
        return await m.reply('❌ FFmpeg no está instalado en el servidor. No se puede procesar el audio.');
    }

    await m.react('⏳');
    try {
        const isQuotedAudio = Boolean(
            m.quoted && (
                m.quoted.type === 'audioMessage' ||
                Boolean(m.quoted.message?.audioMessage) ||
                (m.quoted.mimetype && m.quoted.mimetype.startsWith('audio/'))
            )
        );
        const rawAudio = isQuotedAudio ? await m.quoted.download() : await m.download();
        if (!rawAudio || rawAudio.length === 0) {
            await m.react('❌');
            return await m.reply('❌ No se pudo descargar el audio o nota de voz.');
        }

        const pendingDuration = Number(pending.duration);
        const maxAudioSeconds = pendingDuration > 0 ? Math.min(10, pendingDuration) : 10;
        const opusAudio = await convertAudioToOpus(rawAudio, maxAudioSeconds);
        const expiration = pending.expiration || getEphemeralExpiration(m);

        await sendAudioSticker(sock, chat, {
            stickerBuffer: pending.stickerBuffer,
            audioBuffer: opusAudio,
            isAnimated: pending.isAnimated,
            expiration
            // Sin quotedMsg: evita crash en generateWAMessageFromContent
        });

        clearPendingStickerSession(chat, sender);
        await m.react('✅');
    } catch (err) {
        console.error('[STCAUDIO] Error completando sticker pendiente con audio:', err);
        logger.error(`[STCAUDIO] Error completando pendiente: ${err.message}`);
        await m.react('❌');
        return await m.reply(`❌ Error al crear el sticker con audio: ${err.message}`);
    }
}

module.exports = {
    name: 'stcaudio',
    alias: [],
    category: 'multimedia',
    desc: 'Guarda un audio (máx 10s) por 2 min para usarlo con .stickeraudio o completar un sticker pendiente',
    usage: '.stcaudio (respondiendo a una nota de voz o audio)',

    completePendingWithAudio,

    execute: async ({ sock, m }) => {
        const chat = m.chat;
        const sender = m.sender || m.key?.participant || m.chat;

        const isQuotedAudio = Boolean(
            m.quoted && (
                m.quoted.type === 'audioMessage' ||
                Boolean(m.quoted.message?.audioMessage) ||
                (m.quoted.mimetype && m.quoted.mimetype.startsWith('audio/'))
            )
        );
        const isDirectAudio = Boolean(
            m.type === 'audioMessage' ||
            Boolean(m.message?.audioMessage) ||
            (m.mimetype && m.mimetype.startsWith('audio/'))
        );

        if (!isQuotedAudio && !isDirectAudio) {
            return await m.reply(
                '🎙️ Responde a una nota de voz o audio con *.stcaudio* para guardarlo (máx. 10 segundos, válido por 2 minutos).'
            );
        }

        if (!isFfmpegAvailable()) {
            console.error('[STCAUDIO] FFmpeg no está instalado.');
            return await m.reply('❌ FFmpeg no está instalado en el servidor. No se puede procesar el audio.');
        }

        // Si hay una sesión de sticker pendiente para este chat + usuario, completarla de inmediato
        const pending = getPendingStickerSession(chat, sender);
        if (pending) {
            return await completePendingWithAudio(sock, m, pending);
        }

        await m.react('⏳');
        try {
            const rawAudio = isQuotedAudio ? await m.quoted.download() : await m.download();
            if (!rawAudio || rawAudio.length === 0) {
                await m.react('❌');
                return await m.reply('❌ No se pudo descargar el audio.');
            }

            const opusAudio = await convertAudioToOpus(rawAudio, 10);
            saveAudioSession(chat, sender, opusAudio);

            await m.react('✅');
            return await m.reply('Audio guardado. Ahora responde a una imagen, video o sticker con .stickeraudio');
        } catch (err) {
            console.error('[STCAUDIO] Error procesando audio:', err);
            logger.error(`[STCAUDIO] Error: ${err.message}`);
            await m.react('❌');
            return await m.reply(`❌ Error procesando el audio con FFmpeg: ${err.message}`);
        }
    }
};
