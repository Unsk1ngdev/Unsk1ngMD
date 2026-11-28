'use strict';

const fs = require('fs-extra');
const { spawn } = require('child_process');
const {
    proto,
    prepareWAMessageMedia,
    generateWAMessageFromContent
} = require('@whiskeysockets/baileys');
const { createTempPath, safeUnlink } = require('./cleaner');
const { runFfmpeg, getFfmpegPath, isFfmpegAvailable } = require('./ffmpeg');
const { writeExif } = require('./media');
const config = require('../config');
const logger = require('./logger');

const SESSION_TTL_MS = 2 * 60 * 1000; // 2 minutos
const MAX_STICKER_BYTES = 1024 * 1024; // < 1 MB estricto
const TARGET_STICKER_BYTES = 950 * 1024; // Margen seguro para EXIF

// Sesiones aisladas por chat + usuario
const savedAudioCache = new Map();     // key -> { audioBuffer, timer }
const pendingStickerCache = new Map(); // key -> { stickerBuffer, isAnimated, expiration, timer }

/**
 * Construye la clave de sesión aislada por chat + remitente
 */
function getSessionKey(chat, sender) {
    return `${chat || 'unknown'}:${sender || 'unknown'}`;
}

/**
 * Guarda un audio ya convertido a Opus OGG en caché por 2 minutos
 */
function saveAudioSession(chat, sender, audioBuffer) {
    const key = getSessionKey(chat, sender);
    if (savedAudioCache.has(key)) {
        clearTimeout(savedAudioCache.get(key).timer);
    }
    const timer = setTimeout(() => {
        savedAudioCache.delete(key);
        logger.info(`[AUDIOSTICKER] Audio guardado expiró para ${key}`);
    }, SESSION_TTL_MS);

    savedAudioCache.set(key, { audioBuffer, timer });
}

function getAudioSession(chat, sender) {
    const key = getSessionKey(chat, sender);
    return savedAudioCache.get(key) || null;
}

function clearAudioSession(chat, sender) {
    const key = getSessionKey(chat, sender);
    if (savedAudioCache.has(key)) {
        clearTimeout(savedAudioCache.get(key).timer);
        savedAudioCache.delete(key);
    }
}

/**
 * Guarda un sticker pendiente de audio por 2 minutos
 */
function savePendingStickerSession(chat, sender, stickerBuffer, isAnimated, expiration = 0) {
    const key = getSessionKey(chat, sender);
    if (pendingStickerCache.has(key)) {
        clearTimeout(pendingStickerCache.get(key).timer);
    }
    const timer = setTimeout(() => {
        pendingStickerCache.delete(key);
        logger.info(`[AUDIOSTICKER] Sesión pendiente de sticker expiró para ${key}`);
    }, SESSION_TTL_MS);

    pendingStickerCache.set(key, {
        stickerBuffer,
        isAnimated: Boolean(isAnimated),
        expiration: expiration || 0,
        timer
    });
}

function getPendingStickerSession(chat, sender) {
    const key = getSessionKey(chat, sender);
    return pendingStickerCache.get(key) || null;
}

function clearPendingStickerSession(chat, sender) {
    const key = getSessionKey(chat, sender);
    if (pendingStickerCache.has(key)) {
        clearTimeout(pendingStickerCache.get(key).timer);
        pendingStickerCache.delete(key);
    }
}

/**
 * Extrae la expiración efímera del mensaje actual o citado
 */
function getEphemeralExpiration(m) {
    if (!m) return 0;
    const directExp = m.expiration || m.message?.[m.type]?.contextInfo?.expiration || 0;
    const quotedExp = m.quoted?.expiration || 0;
    return directExp || quotedExp || 0;
}

/**
 * Convierte cualquier audio (o pista de audio de video) a Opus en OGG mono
 * con las opciones obligatorias de WhatsApp AudioSticker.
 */
async function convertAudioToOpus(inputBuffer, maxSeconds = 10) {
    if (!isFfmpegAvailable()) {
        throw new Error('FFmpeg no está instalado o disponible en el sistema.');
    }

    const inputPath = createTempPath('aud_in');
    const outputPath = createTempPath('ogg');

    await fs.writeFile(inputPath, inputBuffer);

    try {
        await runFfmpeg([
            '-y',
            '-ss', '00:00:00',
            '-t', String(maxSeconds),
            '-i', inputPath,
            '-map', '0:a:0',
            '-c:a', 'libopus',
            '-ac', '1',
            '-vbr', 'on',
            '-compression_level', '10',
            '-frame_duration', '20',
            '-avoid_negative_ts', 'make_zero',
            outputPath
        ], { timeout: 25000 });

        const outBuffer = await fs.readFile(outputPath);
        if (!outBuffer || outBuffer.length === 0) {
            throw new Error('FFmpeg generó un archivo de audio vacío.');
        }
        return outBuffer;
    } finally {
        await safeUnlink(inputPath);
        await safeUnlink(outputPath);
    }
}

/**
 * Genera el waveform de 64 muestras que llevan los AudioMessage de WhatsApp.
 * Se calcula desde el Opus ya convertido y no cambia el audio ni ptt.
 */
async function generateAudioWaveform(audioBuffer) {
    const inputPath = createTempPath('wave_in.ogg');
    const pcmPath = createTempPath('wave_out.pcm');
    await fs.writeFile(inputPath, audioBuffer);

    try {
        await runFfmpeg([
            '-y',
            '-i', inputPath,
            '-vn',
            '-map', '0:a:0',
            '-ac', '1',
            '-ar', '8000',
            '-f', 's16le',
            pcmPath
        ], { timeout: 15000 });

        const pcm = await fs.readFile(pcmPath);
        const sampleCount = Math.floor(pcm.length / 2);
        if (sampleCount === 0) throw new Error('No hay muestras PCM para calcular el waveform.');

        const levels = new Float64Array(64);
        let peak = 0;
        for (let bar = 0; bar < levels.length; bar++) {
            const start = Math.floor(sampleCount * bar / levels.length);
            const end = Math.max(start + 1, Math.floor(sampleCount * (bar + 1) / levels.length));
            let total = 0;
            let count = 0;
            for (let i = start; i < Math.min(end, sampleCount); i++) {
                const value = Math.abs(pcm.readInt16LE(i * 2));
                total += value;
                count++;
            }
            levels[bar] = count ? total / count : 0;
            peak = Math.max(peak, levels[bar]);
        }

        const waveform = Buffer.alloc(64);
        for (let i = 0; i < waveform.length; i++) {
            waveform[i] = peak ? Math.round(levels[i] / peak * 100) : 0;
        }
        return waveform;
    } finally {
        await safeUnlink(inputPath);
        await safeUnlink(pcmPath);
    }
}

/**
 * Detecta con FFmpeg volumedetect si un video tiene pista de audio audible.
 * Si falla o es silencio, retorna { hasAudibleAudio: false }.
 */
async function detectVideoAudio(videoBuffer) {
    if (!isFfmpegAvailable()) return { hasAudibleAudio: false };

    const ffmpegBin = getFfmpegPath();
    const inputPath = createTempPath('vid_probe');
    await fs.writeFile(inputPath, videoBuffer);

    try {
        const stderr = await new Promise((resolve) => {
            const proc = spawn(ffmpegBin, [
                '-t', '5',
                '-i', inputPath,
                '-vn',
                '-af', 'volumedetect',
                '-f', 'null',
                '-'
            ], { windowsHide: true });

            let errData = '';
            const timer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch (_) {}
                resolve('');
            }, 12000);

            proc.stderr.on('data', (chunk) => {
                errData += chunk.toString();
            });

            proc.on('close', () => {
                clearTimeout(timer);
                resolve(errData);
            });

            proc.on('error', () => {
                clearTimeout(timer);
                resolve('');
            });
        });

        if (!stderr || !/Audio:/i.test(stderr)) {
            return { hasAudibleAudio: false };
        }

        const maxMatch = stderr.match(/max_volume:\s*([-\d.]+|inf|-inf)\s*dB/i);
        const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+|inf|-inf)\s*dB/i);

        if (!maxMatch && !meanMatch) {
            return { hasAudibleAudio: false };
        }

        const maxVol = maxMatch ? parseFloat(maxMatch[1]) : -100;
        const meanVol = meanMatch ? parseFloat(meanMatch[1]) : -100;

        // Considerar silencio si max_volume <= -65 dB o no numérico (-inf)
        if (Number.isNaN(maxVol) || maxVol <= -65 || Number.isNaN(meanVol) || meanVol <= -75) {
            return { hasAudibleAudio: false };
        }

        return { hasAudibleAudio: true, maxVol, meanVol };
    } catch (_) {
        return { hasAudibleAudio: false };
    } finally {
        await safeUnlink(inputPath);
    }
}

/**
 * Convierte imagen a sticker WebP 512x512 con recorte cuadrado al centro y < 1 MB
 */
async function imageToSquareSticker(imageBuffer, metadata = {}) {
    if (!isFfmpegAvailable()) {
        throw new Error('FFmpeg no está instalado o disponible en el sistema.');
    }

    const inputPath = createTempPath('img_in');
    const outputPath = createTempPath('webp');
    await fs.writeFile(inputPath, imageBuffer);

    try {
        const qualities = [80, 60, 40, 25];
        let finalBuffer = null;

        for (const q of qualities) {
            await runFfmpeg([
                '-y',
                '-i', inputPath,
                '-vf', 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512',
                '-vcodec', 'libwebp',
                '-lossless', '0',
                '-compression_level', '6',
                '-q:v', String(q),
                outputPath
            ], { timeout: 25000 });

            const raw = await fs.readFile(outputPath);
            const withExif = await writeExif(raw, {
                packname: metadata.packname || config.packName || 'Unsk1ngMD',
                author: metadata.author || config.authorName || 'Dev'
            });

            if (withExif.length < MAX_STICKER_BYTES) {
                finalBuffer = withExif;
                break;
            }
        }

        if (!finalBuffer) {
            throw new Error('La imagen convertida excede el límite máximo de 1 MB para stickers de WhatsApp.');
        }

        return finalBuffer;
    } finally {
        await safeUnlink(inputPath);
        await safeUnlink(outputPath);
    }
}

/**
 * Convierte video (máx 5s o duration) a sticker animado WebP 512x512 recorte cuadrado al centro < 1 MB
 */
async function videoToSquareSticker(videoBuffer, maxSeconds = 5, metadata = {}) {
    if (!isFfmpegAvailable()) {
        throw new Error('FFmpeg no está instalado o disponible en el sistema.');
    }

    const inputPath = createTempPath('vid_in');
    const outputPath = createTempPath('webp');
    await fs.writeFile(inputPath, videoBuffer);

    try {
        // Intentar bajando fps/calidad progresivamente hasta pesar menos de 1 MB
        const presets = [
            { fps: 15, q: 60, dur: maxSeconds },
            { fps: 12, q: 45, dur: maxSeconds },
            { fps: 10, q: 35, dur: maxSeconds },
            { fps: 8,  q: 25, dur: Math.min(maxSeconds, 5) },
            { fps: 7,  q: 15, dur: Math.min(maxSeconds, 4) }
        ];

        let finalBuffer = null;

        for (const p of presets) {
            await runFfmpeg([
                '-y',
                '-ss', '00:00:00',
                '-t', String(p.dur),
                '-i', inputPath,
                '-an',
                '-vcodec', 'libwebp',
                '-vf', `scale=512:512:force_original_aspect_ratio=increase,crop=512:512,fps=${p.fps}`,
                '-loop', '0',
                '-preset', 'picture',
                '-compression_level', '6',
                '-q:v', String(p.q),
                outputPath
            ], { timeout: 35000 });

            const stat = await fs.stat(outputPath);
            if (stat.size <= TARGET_STICKER_BYTES) {
                const raw = await fs.readFile(outputPath);
                const withExif = await writeExif(raw, {
                    packname: metadata.packname || config.packName || 'Unsk1ngMD',
                    author: metadata.author || config.authorName || 'Dev'
                });
                if (withExif.length < MAX_STICKER_BYTES) {
                    finalBuffer = withExif;
                    break;
                }
            }
        }

        if (!finalBuffer) {
            throw new Error('No se pudo comprimir el sticker animado por debajo de 1 MB. Intenta con un video más corto.');
        }

        return finalBuffer;
    } finally {
        await safeUnlink(inputPath);
        await safeUnlink(outputPath);
    }
}

/**
 * Sube el sticker y el audio por separado con prepareWAMessageMedia,
 * los ensambla en audioStickerMessage (campo 134 -> stickerMessage -> audioMessage campo 26),
 * verifica la serialización protobuf con logs y envía mediante sock.relayMessage con type="text".
 *
 * @param {object} opts
 * @param {Buffer} opts.stickerBuffer  - WebP 512×512
 * @param {Buffer} opts.audioBuffer    - Opus OGG (ya convertido por convertAudioToOpus)
 * @param {boolean} [opts.isAnimated]  - true si el sticker es animado
 * @param {number}  [opts.expiration]  - segundos de mensaje efímero (0 = sin expiración)
 * @param {object|null} [opts.quotedMsg] - mensaje serializado para contextInfo (key + message)
 */
async function sendAudioSticker(sock, chatJid, {
    stickerBuffer,
    audioBuffer,
    isAnimated = false,
    audioSeconds = 0,
    expiration = 0,
    quotedMsg = null
}) {
    if (!sock.waUploadToServer) {
        throw new Error('sock.waUploadToServer no está disponible en esta instancia de Baileys.');
    }

    // 0. Garantizar parche proto activo antes de cualquier operación protobuf
    require('./protoPatch').ensureAudioStickerProto();

    // 1. Subida paralela de sticker y audio como media oficial de WhatsApp
    //    - isAnimated se pasa explícitamente para que Baileys marque el sticker correctamente
    //    - ptt: false asegura que WhatsApp NO trate el audio como nota de voz
    //    - seconds se pasa para evitar que Baileys llame a music-metadata innecesariamente
    const [stickerMedia, audioMedia] = await Promise.all([
        prepareWAMessageMedia(
            { sticker: stickerBuffer, isAnimated: Boolean(isAnimated) },
            { upload: sock.waUploadToServer }
        ),
        prepareWAMessageMedia(
            {
                audio: audioBuffer,
                mimetype: 'audio/ogg; codecs=opus',
                ...(Number(audioSeconds) > 0 ? { seconds: Number(audioSeconds) } : {}),
                ptt: false
            },
            { upload: sock.waUploadToServer }
        )
    ]);

    if (!stickerMedia?.stickerMessage) {
        throw new Error('prepareWAMessageMedia no devolvió stickerMessage.');
    }
    if (!audioMedia?.audioMessage) {
        throw new Error('prepareWAMessageMedia no devolvió audioMessage.');
    }

    // 2. Forzar ptt=false en audioMessage (Baileys a veces lo sobreescribe)
    audioMedia.audioMessage.ptt = false;
    if (!audioMedia.audioMessage.waveform?.length) {
        try {
            audioMedia.audioMessage.waveform = await generateAudioWaveform(audioBuffer);
        } catch (err) {
            logger.warn(`[AUDIOSTICKER] No se pudo calcular waveform del audio: ${err.message}`);
        }
    }

    // 3. Asignar audioMessage (campo 26) dentro de stickerMessage
    const stickerMessage = stickerMedia.stickerMessage;
    stickerMessage.audioMessage = audioMedia.audioMessage;
    if (isAnimated) stickerMessage.isAnimated = true;

    // 4. contextInfo: expiración efímera SOLO (NO cita, para evitar crash en normalizeMessageContent)
    if (expiration && expiration > 0) {
        stickerMessage.contextInfo = {
            ...(stickerMessage.contextInfo || {}),
            expiration
        };
    }

    // 5. Mantener stickerMessage en el objeto lógico para que Baileys calcule
    // mediatype=sticker. protoPatch lo envuelve en el campo 134 al codificar.
    const rawContent = { stickerMessage };

    // 6. Verificación estricta de protobuf: encode → buscar bytes wire esperados → decode → toObject
    const protoInstance = proto.Message.fromObject(rawContent);
    const encodedBuf = Buffer.from(proto.Message.encode(protoInstance).finish());

    const hasB208 = encodedBuf.includes(Buffer.from([0xB2, 0x08])); // campo 134, wire tag 1074
    const hasD201 = encodedBuf.includes(Buffer.from([0xD2, 0x01])); // campo 26,  wire tag 210
    const hasC00100 = encodedBuf.includes(Buffer.from([0xC0, 0x01, 0x00])); // campo 24, valor 0

    const decodedProto = proto.Message.decode(encodedBuf);
    const verifiedObj = proto.Message.toObject(decodedProto, {
        longs: String,
        enums: String,
        bytes: String
    });

    const audioOk = Boolean(verifiedObj.audioStickerMessage?.message?.stickerMessage?.audioMessage);

    logger.info('[AUDIOSTICKER] Pre-send verify:', JSON.stringify({
        hasB208,            // campo 134 en el stream
        hasD201,            // campo 26 en el stream
        hasC00100,          // campo 24 del sticker de sonido
        audioOk,            // campo audioMessage sobrevivió encode+decode
        ptt: verifiedObj.audioStickerMessage?.message?.stickerMessage?.audioMessage?.ptt,
        mimetype: verifiedObj.audioStickerMessage?.message?.stickerMessage?.audioMessage?.mimetype,
        audioFileLength: verifiedObj.audioStickerMessage?.message?.stickerMessage?.audioMessage?.fileLength,
        audioSeconds: verifiedObj.audioStickerMessage?.message?.stickerMessage?.audioMessage?.seconds,
        waveformBytes: Buffer.from(
            verifiedObj.audioStickerMessage?.message?.stickerMessage?.audioMessage?.waveform || '',
            'base64'
        ).length,
        isAnimated: Boolean(verifiedObj.audioStickerMessage?.message?.stickerMessage?.isAnimated),
        expiration: verifiedObj.audioStickerMessage?.message?.stickerMessage?.contextInfo?.expiration || 0,
        encodedBytes: encodedBuf.length
    }));

    if (!hasB208 || !hasD201 || !hasC00100 || !audioOk) {
        throw new Error(
            `Fallo de verificación protobuf antes de enviar: hasB208=${hasB208} hasD201=${hasD201} hasC00100=${hasC00100} audioOk=${audioOk}. ` +
            'El parche proto no está activo o falló la serialización.'
        );
    }

    // 7. Generar mensaje normal de sticker; el wire se transforma al campo 134
    const waMsg = generateWAMessageFromContent(chatJid, rawContent, {
        userJid: sock.user?.id
    });

    // 8. No forzar additionalAttributes: Baileys genera enc type="skmsg" y
    // mediatype="sticker" a partir del stickerMessage normal.
    logger.info(`[AUDIOSTICKER] Llamando relayMessage, messageId=${waMsg.key.id}`);
    const msgId = await sock.relayMessage(chatJid, waMsg.message, {
        messageId: waMsg.key.id
    });

    // Indexar la referencia recién subida para permitir otro .wm sobre este resultado.
    require('./audioStickerRefs').captureMessage({ key: waMsg.key, message: waMsg.message });

    logger.info(`[AUDIOSTICKER] Enviado OK (id=${msgId || waMsg.key.id})`);
    return waMsg;
}

module.exports = {
    SESSION_TTL_MS,
    getSessionKey,
    saveAudioSession,
    getAudioSession,
    clearAudioSession,
    savePendingStickerSession,
    getPendingStickerSession,
    clearPendingStickerSession,
    getEphemeralExpiration,
    convertAudioToOpus,
    generateAudioWaveform,
    detectVideoAudio,
    imageToSquareSticker,
    videoToSquareSticker,
    sendAudioSticker,
    _savedAudioCache: savedAudioCache,
    _pendingStickerCache: pendingStickerCache
};
