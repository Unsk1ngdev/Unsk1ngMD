'use strict';

const {
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion
} = require('@whiskeysockets/baileys');

const isValidVersion = (version) => Array.isArray(version) && version.length === 3 &&
    version.every((part) => Number.isInteger(Number(part)) && Number(part) > 0);

const parseOverride = () => {
    const value = process.env.WA_WEB_VERSION || process.env.WA_BAILEYS_VERSION;
    if (!value) return null;
    const version = value.split(',').map((part) => Number(part.trim()));
    return isValidVersion(version) ? version : null;
};

const selectWaVersion = (live, baileys) => {
    if (live?.isLatest && isValidVersion(live.version)) {
        return { version: live.version.map(Number), source: 'whatsapp-web' };
    }
    if (baileys?.isLatest && isValidVersion(baileys.version)) {
        return { version: baileys.version.map(Number), source: 'baileys-master' };
    }

    // Baileys returns its bundled version with isLatest=false when network lookup fails.
    // It is still usable to open the socket and let the QR flow proceed.
    if (isValidVersion(baileys?.version)) {
        return { version: baileys.version.map(Number), source: 'baileys-fallback' };
    }
    if (isValidVersion(live?.version)) {
        return { version: live.version.map(Number), source: 'whatsapp-web-fallback' };
    }

    const liveReason = live?.error?.message || live?.error || 'sin revisión válida';
    const baileysReason = baileys?.error?.message || baileys?.error || 'sin versión válida';
    throw new Error(`No se pudo resolver una versión para WhatsApp Web. WhatsApp Web: ${liveReason}. Baileys: ${baileysReason}.`);
};

const resolveWaVersion = async (fetchers = {}) => {
    const override = parseOverride();
    if (override) return { version: override, source: 'env' };

    const fetchLive = fetchers.fetchLatestWaWebVersion || fetchLatestWaWebVersion;
    const fetchBaileys = fetchers.fetchLatestBaileysVersion || fetchLatestBaileysVersion;
    const safeFetch = async (fetchVersion) => {
        try {
            return await fetchVersion({ timeout: 6000 });
        } catch (error) {
            return { error };
        }
    };

    const live = await safeFetch(fetchLive);
    if (live?.isLatest && isValidVersion(live.version)) {
        return selectWaVersion(live, null);
    }
    const baileys = await safeFetch(fetchBaileys);
    return selectWaVersion(live, baileys);
};

module.exports = { resolveWaVersion, isValidVersion, selectWaVersion };
