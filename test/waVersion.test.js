'use strict';

const assert = require('assert');
const { resolveWaVersion, selectWaVersion } = require('../lib/waVersion');

const cachedBaileysVersion = [2, 3000, 1043857760];
const staleResult = {
    version: cachedBaileysVersion,
    isLatest: false,
    error: new Error('network unavailable')
};

const fallback = selectWaVersion(staleResult, staleResult);
assert.deepStrictEqual(fallback, {
    version: cachedBaileysVersion,
    source: 'baileys-fallback'
}, 'Debe usar la versión integrada de Baileys si falla la consulta remota');

const liveResult = { version: [2, 3000, 1234567890], isLatest: true };
assert.deepStrictEqual(
    selectWaVersion(liveResult, staleResult),
    { version: liveResult.version, source: 'whatsapp-web' },
    'Debe preferir la versión viva de WhatsApp cuando está disponible'
);

const baileysResult = { version: [2, 3000, 987654321], isLatest: true };
assert.deepStrictEqual(
    selectWaVersion(staleResult, baileysResult),
    { version: baileysResult.version, source: 'baileys-master' },
    'Debe usar la revisión publicada de Baileys antes del fallback local'
);

(async () => {
    const previousWaVersion = process.env.WA_WEB_VERSION;
    const previousBaileysVersion = process.env.WA_BAILEYS_VERSION;
    delete process.env.WA_WEB_VERSION;
    delete process.env.WA_BAILEYS_VERSION;
    try {
        const resolved = await resolveWaVersion({
            fetchLatestWaWebVersion: async () => { throw new Error('network unavailable'); },
            fetchLatestBaileysVersion: async () => staleResult
        });
        assert.deepStrictEqual(resolved, {
            version: cachedBaileysVersion,
            source: 'baileys-fallback'
        }, 'El arranque debe continuar con la versión incluida aunque ambas consultas remotas fallen');
        console.log('✅ Pruebas de resolución de versión y respaldo de Baileys superadas.');
    } finally {
        if (previousWaVersion === undefined) delete process.env.WA_WEB_VERSION;
        else process.env.WA_WEB_VERSION = previousWaVersion;
        if (previousBaileysVersion === undefined) delete process.env.WA_BAILEYS_VERSION;
        else process.env.WA_BAILEYS_VERSION = previousBaileysVersion;
    }
})().catch((error) => {
    console.error('❌ Error en test de versión:', error);
    process.exitCode = 1;
});
