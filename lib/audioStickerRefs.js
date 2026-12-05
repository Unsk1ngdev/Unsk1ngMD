'use strict';

const fs = require('fs-extra');
const path = require('path');

const AUDIO_STICKER_REF_TTL_MS = 20 * 60 * 1000;
const MAX_AUDIO_STICKER_REFS = 200;
const REFERENCE_FIELDS = [
    'url',
    'directPath',
    'mediaKey',
    'fileSha256',
    'fileEncSha256',
    'fileLength',
    'seconds',
    'mimetype',
    'mediaKeyTimestamp'
];
const BINARY_FIELDS = new Set(['mediaKey', 'fileSha256', 'fileEncSha256']);

function toBuffer(value) {
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
    if (typeof value === 'string') return Buffer.from(value, 'base64');
    return null;
}

function hashKey(value) {
    if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value.trim())) {
        return Buffer.from(value.trim(), 'hex').toString('base64');
    }
    const bytes = toBuffer(value);
    if (bytes?.length) return bytes.toString('base64');
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function toStoredAudioReference(audioMessage) {
    if (!audioMessage || typeof audioMessage !== 'object') return null;
    const reference = {};
    for (const field of REFERENCE_FIELDS) {
        const value = audioMessage[field];
        if (value === undefined || value === null) continue;
        if (BINARY_FIELDS.has(field)) {
            const bytes = toBuffer(value);
            if (bytes?.length) reference[field] = bytes.toString('base64');
        } else if (typeof value === 'object' && typeof value.toString === 'function') {
            reference[field] = value.toString();
        } else {
            reference[field] = value;
        }
    }
    return Object.keys(reference).length ? reference : null;
}

function fromStoredAudioReference(reference) {
    if (!reference) return undefined;
    const audioMessage = { ...reference };
    for (const field of BINARY_FIELDS) {
        if (typeof audioMessage[field] === 'string') {
            audioMessage[field] = Buffer.from(audioMessage[field], 'base64');
        }
    }
    return audioMessage;
}

function extractAudioStickerParts(message) {
    const seen = new Set();
    const stack = [message];
    while (stack.length) {
        const value = stack.pop();
        if (!value || typeof value !== 'object' || seen.has(value)) continue;
        seen.add(value);

        if (value.stickerMessage?.audioMessage) {
            return {
                stickerMessage: value.stickerMessage,
                audioMessage: value.stickerMessage.audioMessage
            };
        }
        if (value.audioMessage && (value.mimetype === 'image/webp' || value.fileSha256)) {
            return { stickerMessage: value, audioMessage: value.audioMessage };
        }

        for (const [key, child] of Object.entries(value)) {
            if (key === 'stickerMessage' && child?.audioMessage) {
                return { stickerMessage: child, audioMessage: child.audioMessage };
            }
            if (child && typeof child === 'object') stack.push(child);
        }
    }
    return null;
}

function extractStickerMessage(message) {
    const seen = new Set();
    const stack = [message];
    while (stack.length) {
        const value = stack.pop();
        if (!value || typeof value !== 'object' || seen.has(value)) continue;
        seen.add(value);
        if (value.stickerMessage && typeof value.stickerMessage === 'object') return value.stickerMessage;
        if (value.mimetype === 'image/webp' || (value.fileSha256 && value.audioMessage)) return value;
        for (const child of Object.values(value)) {
            if (child && typeof child === 'object') stack.push(child);
        }
    }
    return null;
}

function createAudioStickerReferenceStore({
    filePath = null,
    now = Date.now,
    ttlMs = AUDIO_STICKER_REF_TTL_MS,
    maxEntries = MAX_AUDIO_STICKER_REFS
} = {}) {
    const entries = new Map();
    let saveTimer = null;
    let expiryTimer = null;
    let pendingSave = Promise.resolve();

    if (filePath && fs.existsSync(filePath)) {
        try {
            const persisted = fs.readJsonSync(filePath);
            for (const [key, value] of Object.entries(persisted)) {
                if (value && typeof value === 'object') entries.set(key, value);
            }
        } catch (err) {
            console.error('[AUDIO-STICKER-REFS] No se pudo leer el almacén:', err.message);
        }
    }

    const trimEntries = () => {
        while (entries.size > maxEntries) {
            entries.delete(entries.keys().next().value);
        }
    };

    const expireOldReferences = () => {
        let changed = false;
        for (const entry of entries.values()) {
            if (!entry.expired && Number(entry.expiresAt) <= now()) {
                entry.expired = true;
                changed = true;
            }
        }
        if (changed) scheduleSave();
    };

    const scheduleExpiry = () => {
        if (expiryTimer) clearTimeout(expiryTimer);
        expireOldReferences();
        const expirations = [...entries.values()]
            .filter(entry => !entry.expired && Number.isFinite(Number(entry.expiresAt)))
            .map(entry => Number(entry.expiresAt));
        if (!expirations.length) return;
        expiryTimer = setTimeout(() => {
            expiryTimer = null;
            scheduleExpiry();
        }, Math.max(1, Math.min(...expirations) - now()));
        expiryTimer.unref?.();
    };

    const save = () => {
        if (!filePath) return Promise.resolve();
        const snapshot = Object.fromEntries(entries);
        pendingSave = pendingSave
            .catch(() => {})
            .then(async () => {
                await fs.outputJson(filePath, snapshot, { spaces: 2 });
            })
            .catch(err => {
                console.error('[AUDIO-STICKER-REFS] No se pudo guardar el almacén:', err.message);
            });
        return pendingSave;
    };

    const scheduleSave = () => {
        if (!filePath || saveTimer) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            void save();
        }, 100);
        saveTimer.unref?.();
    };

    const rememberSticker = (stickerMessage, audioMessage, isAnimated = false, messageId = null) => {
        const stickerHash = hashKey(stickerMessage?.fileSha256);
        const key = stickerHash || (messageId ? `message:${messageId}` : null);
        const storedAudio = toStoredAudioReference(audioMessage);
        if (!key || !storedAudio) return false;

        entries.delete(key);
        entries.set(key, {
            audioMessage: storedAudio,
            stickerHash: stickerHash || undefined,
            isAnimated: Boolean(isAnimated ?? stickerMessage?.isAnimated),
            messageId: messageId || undefined,
            storedAt: now(),
            expiresAt: now() + ttlMs,
            expired: false
        });
        trimEntries();
        scheduleSave();
        scheduleExpiry();
        return true;
    };

    const captureMessage = rawMessage => {
        const parts = extractAudioStickerParts(rawMessage?.message || rawMessage);
        if (!parts) return false;
        return rememberSticker(
            parts.stickerMessage,
            parts.audioMessage,
            parts.stickerMessage.isAnimated,
            rawMessage?.key?.id
        );
    };

    const resultForEntry = entry => {
        if (!entry) return { status: 'missing' };
        const stale = Boolean(entry.expired || Number(entry.expiresAt) <= now());
        if (stale) {
            if (!entry.expired) {
                entry.expired = true;
                scheduleSave();
            }
        }
        // TTL marks older media references as stale, but does not discard the
        // media key/directPath. Try the download; the server decides whether it
        // is still available. Entries remain bounded by MAX_AUDIO_STICKER_REFS.
        if (!entry.audioMessage) return { status: stale ? 'expired' : 'missing', stale };
        return {
            status: 'found',
            stale,
            audioMessage: fromStoredAudioReference(entry.audioMessage),
            isAnimated: Boolean(entry.isAnimated),
            messageId: entry.messageId
        };
    };

    const getBySticker = stickerMessage => {
        const key = hashKey(stickerMessage?.fileSha256);
        return key ? resultForEntry(entries.get(key)) : { status: 'missing' };
    };

    const getByMessageId = messageId => {
        if (!messageId) return { status: 'missing' };
        for (const entry of [...entries.values()].reverse()) {
            if (entry.messageId === messageId) return resultForEntry(entry);
        }
        return { status: 'missing' };
    };

    trimEntries();
    scheduleExpiry();

    return {
        normalizeStickerHash: hashKey,
        captureMessage,
        rememberSticker,
        getBySticker,
        getByMessageId,
        extractAudioStickerParts,
        extractStickerMessage,
        flush: async () => {
            if (saveTimer) {
                clearTimeout(saveTimer);
                saveTimer = null;
                await save();
            }
            await pendingSave;
        },
        dispose: () => {
            if (saveTimer) clearTimeout(saveTimer);
            if (expiryTimer) clearTimeout(expiryTimer);
            saveTimer = null;
            expiryTimer = null;
        },
        get size() {
            return entries.size;
        }
    };
}

const defaultStore = createAudioStickerReferenceStore({
    filePath: path.join(__dirname, '../database/audioStickerRefs.json')
});

module.exports = {
    AUDIO_STICKER_REF_TTL_MS,
    MAX_AUDIO_STICKER_REFS,
    normalizeStickerHash: hashKey,
    createAudioStickerReferenceStore,
    extractAudioStickerParts,
    extractStickerMessage,
    ...defaultStore
};
