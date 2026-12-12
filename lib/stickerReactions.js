'use strict';

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const config = require('../config');
const logger = require('./logger');
const userNames = require('./userNames');
const recentMessagesManager = require('./recentMessages');

const STORE_FILE = path.join(config.databaseDir, 'stickerReactions.json');
const MEDIA_DIR = path.join(config.databaseDir, 'sticker-reactions');
const MAX_STICKER_BYTES = 1024 * 1024;
const DEDUPE_TTL_MS = 15000;
const recentReactions = new Map();

let store = { version: 1, users: {} };

const normalizeUserId = (jid) => {
    if (!jid || typeof jid !== 'string') return '';
    return jid.trim().toLowerCase().replace(/:\d+@/, '@');
};

const normalizeEmoji = (value) => {
    if (typeof value !== 'string') return '';
    const emoji = value.normalize('NFC').replace(/[\uFE0E\uFE0F]/g, '').trim();
    if (!emoji) return '';

    try {
        const segments = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(emoji)];
        if (segments.length !== 1 || !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(emoji)) return '';
    } catch (_) {
        if ([...emoji].length > 8 || !/[\u{1F000}-\u{1FAFF}\u2600-\u27BF]/u.test(emoji)) return '';
    }

    return emoji;
};

const normalizeStickerKey = (value) => {
    if (typeof value !== 'string') return '';
    const input = value.normalize('NFC').trim();
    if (!input || input.length > 80 || /[\r\n]/.test(input) ||
        ['__proto__', 'prototype', 'constructor'].includes(input.toLowerCase())) return '';
    return normalizeEmoji(input) || input.toLowerCase();
};

const loadStore = () => {
    try {
        fs.ensureDirSync(config.databaseDir);
        if (fs.existsSync(STORE_FILE)) {
            const loaded = fs.readJsonSync(STORE_FILE);
            if (loaded && loaded.users && typeof loaded.users === 'object' && !Array.isArray(loaded.users)) {
                store = { version: 1, users: loaded.users };
            }
        }
    } catch (err) {
        logger.warn('[SREACT] No se pudo cargar el almacenamiento:', err.message);
    }
};

const persist = () => {
    fs.ensureDirSync(config.databaseDir);
    const tempFile = `${STORE_FILE}.${process.pid}.tmp`;
    fs.writeJsonSync(tempFile, store, { spaces: 2 });
    fs.renameSync(tempFile, STORE_FILE);
};

const cleanIds = (ids) => {
    const expanded = new Set((Array.isArray(ids) ? ids : [ids]).map(normalizeUserId).filter(Boolean));
    for (const id of [...expanded]) {
        if (id.endsWith('@lid')) {
            const phone = userNames.getPhoneByLid(id);
            if (phone) expanded.add(`${String(phone).replace(/\D/g, '')}@s.whatsapp.net`);
        } else if (id.endsWith('@s.whatsapp.net')) {
            const lid = userNames.getLidByPhone(id.split('@')[0]);
            if (lid) expanded.add(`${String(lid).replace(/@lid$/i, '')}@lid`);
        }
    }
    return [...expanded];
};

const getUser = (jid) => store.users[normalizeUserId(jid)];

const ensureUser = (jid) => {
    const id = normalizeUserId(jid);
    if (!store.users[id]) store.users[id] = { enabled: false, stickers: {} };
    if (!store.users[id].stickers || typeof store.users[id].stickers !== 'object') {
        store.users[id].stickers = {};
    }
    return store.users[id];
};

const mediaPath = (hash) => /^[a-f0-9]{64}$/.test(String(hash || ''))
    ? path.join(MEDIA_DIR, `${hash}.webp`)
    : null;

const removeMediaIfUnused = (hash) => {
    const file = mediaPath(hash);
    if (!file) return;
    const stillUsed = Object.values(store.users).some((user) =>
        Object.values(user?.stickers || {}).some((item) => item?.hash === hash));
    if (!stillUsed) fs.removeSync(file);
};

const isWebP = (buffer) => Buffer.isBuffer(buffer) && buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';

const saveSticker = (userIds, keyInput, buffer, isAnimated = false) => {
    const ids = cleanIds(userIds);
    const key = normalizeStickerKey(keyInput);
    if (!ids.length) throw new Error('No pude identificar al usuario que guarda el sticker.');
    if (!key) throw new Error('Indica un emoji o nombre válido para el sticker.');
    if (!isWebP(buffer)) throw new Error('El archivo citado no parece un sticker WebP válido.');
    if (buffer.length > MAX_STICKER_BYTES) throw new Error('El sticker supera el límite de 1 MB.');

    fs.ensureDirSync(MEDIA_DIR);
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const target = mediaPath(hash);
    if (!fs.existsSync(target)) {
        const temp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(temp, buffer);
        fs.renameSync(temp, target);
    }

    const replacedHashes = new Set();
    for (const id of ids) {
        const user = ensureUser(id);
        const previous = user.stickers[key]?.hash;
        if (previous && previous !== hash) replacedHashes.add(previous);
        user.stickers[key] = {
            key,
            emoji: normalizeEmoji(key) || null,
            hash,
            isAnimated: Boolean(isAnimated)
        };
    }
    persist();
    for (const previousHash of replacedHashes) removeMediaIfUnused(previousHash);
    return key;
};

const setEnabled = (userIds, enabled) => {
    const ids = cleanIds(userIds);
    if (!ids.length) throw new Error('No pude identificar al usuario.');
    for (const id of ids) ensureUser(id).enabled = Boolean(enabled);
    persist();
    return Boolean(enabled);
};

const listStickers = (userIds) => {
    const byKey = new Map();
    for (const id of cleanIds(userIds)) {
        const user = getUser(id);
        for (const [key, item] of Object.entries(user?.stickers || {})) {
            if (!byKey.has(key)) byKey.set(key, { ...item, key: item?.key || key });
        }
    }
    return [...byKey.values()];
};

const isEnabled = (userIds) => cleanIds(userIds).some((id) => Boolean(getUser(id)?.enabled));

const deleteSticker = (userIds, keyInput) => {
    const ids = cleanIds(userIds);
    const key = normalizeStickerKey(keyInput);
    if (!key) throw new Error('Indica el nombre o emoji del sticker que quieres borrar.');

    let removed = false;
    const removedHashes = new Set();
    for (const id of ids) {
        const user = getUser(id);
        if (user?.stickers?.[key]) {
            if (user.stickers[key].hash) removedHashes.add(user.stickers[key].hash);
            delete user.stickers[key];
            removed = true;
        }
    }
    if (removed) {
        persist();
        for (const hash of removedHashes) removeMediaIfUnused(hash);
    }
    return removed;
};

const findSticker = (userIds, keyInput, { requireEnabled = true } = {}) => {
    const key = normalizeStickerKey(keyInput);
    if (!key) return null;

    for (const id of cleanIds(userIds)) {
        const user = getUser(id);
        const item = user?.stickers?.[key] || Object.values(user?.stickers || {}).find((saved) =>
            normalizeStickerKey(saved?.key || saved?.emoji || '') === key);
        if ((requireEnabled && !user?.enabled) || !item) continue;
        const file = mediaPath(item.hash);
        if (!file || !fs.existsSync(file)) continue;
        return { ...item, key, buffer: fs.readFileSync(file) };
    }
    return null;
};

const targetKeyFromQuoted = (chatJid, quoted) => {
    const key = quoted?.key || {};
    const id = key.id || quoted?.id;
    if (!chatJid || !id) return null;
    return {
        remoteJid: key.remoteJid || chatJid,
        id,
        participant: key.participant || quoted?.participant || quoted?.sender || chatJid,
        fromMe: Boolean(key.fromMe ?? quoted?.fromMe)
    };
};

const sendStickerReply = async (sock, chatJid, targetKey, stickerBuffer, quotedMessage) => {
    if (!chatJid || !targetKey?.id || !Buffer.isBuffer(stickerBuffer)) {
        throw new Error('Falta el chat, el mensaje o el archivo del sticker.');
    }
    if (typeof sock.sendMessage !== 'function') {
        throw new Error('La conexión actual no permite enviar stickers.');
    }

    const parentMessageKey = {
        remoteJid: targetKey.remoteJid || chatJid,
        id: targetKey.id,
        participant: targetKey.participant || chatJid,
        fromMe: Boolean(targetKey.fromMe)
    };
    const quoted = quotedMessage ? { key: parentMessageKey, message: quotedMessage } : undefined;
    const result = await sock.sendMessage(chatJid, { sticker: stickerBuffer }, quoted ? { quoted } : {});
    return result?.key?.id || result?.messageId || null;
};

const sendSavedStickerToQuoted = async (sock, chatJid, quoted, saved) => {
    const targetKey = targetKeyFromQuoted(chatJid, quoted);
    if (!targetKey) throw new Error('Cita el mensaje al que quieres asociar el sticker.');
    return sendStickerReply(sock, chatJid, targetKey, saved.buffer, quoted.message);
};

const handleReaction = async (sock, event) => {
    let dedupeId = '';
    try {
        const targetKey = event?.key;
        const reaction = event?.reaction;
        const reactionKey = reaction?.key;
        const emoji = normalizeEmoji(reaction?.text || '');
        const chatJid = targetKey?.remoteJid || reactionKey?.remoteJid;
        if (!chatJid || !targetKey?.id || !reactionKey || !emoji) return { status: 'ignored' };
        // Commands use m.react() for progress/status; those self-reactions must
        // not be treated as a user's sticker-reaction shortcut.
        if (reactionKey.fromMe) return { status: 'ignored', reason: 'self-reaction' };

        const actorCandidates = [reactionKey.participant, reactionKey.remoteJid]
            .filter((id) => id && !id.endsWith('@g.us') && id !== 'status@broadcast');
        const actorIds = cleanIds(actorCandidates);
        if (!actorIds.length) return { status: 'actor-unresolved' };

        dedupeId = `${chatJid}:${targetKey.id}:${actorIds[0]}:${emoji}`;
        const now = Date.now();
        for (const [id, expiresAt] of recentReactions) {
            if (expiresAt <= now) recentReactions.delete(id);
        }
        if (recentReactions.has(dedupeId)) return { status: 'duplicate' };
        recentReactions.set(dedupeId, now + DEDUPE_TTL_MS);

        const saved = findSticker(actorIds, emoji);
        if (!saved) {
            const available = listStickers(actorIds).map((item) => item.key);
            const result = { status: 'unmatched', emoji, available };
            console.log(`[SREACT] Reacción ${emoji}; stickers guardados para esa cuenta: ${available.join(', ') || 'ninguno'}.`);
            return result;
        }

        const quotedMessage = recentMessagesManager.getMessage(targetKey);
        const messageId = await sendStickerReply(sock, chatJid, targetKey, saved.buffer, quotedMessage);
        console.log(`[SREACT] Sticker de respuesta enviado${messageId ? ` (${messageId})` : ''}${quotedMessage ? ' con cita' : ' sin cita: mensaje original fuera de caché'}.`);
        return { status: 'sent', messageId };
    } catch (err) {
        if (dedupeId) recentReactions.delete(dedupeId);
        console.error('[SREACT] No se pudo enviar la anotación de sticker:', err.message);
        logger.warn('[SREACT] No se pudo procesar la reacción:', err.message);
        return { status: 'error', error: err.message };
    }
};

loadStore();

module.exports = {
    normalizeEmoji,
    normalizeStickerKey,
    saveSticker,
    setEnabled,
    listStickers,
    isEnabled,
    deleteSticker,
    findSticker,
    sendStickerReply,
    sendSavedStickerToQuoted,
    handleReaction
};
