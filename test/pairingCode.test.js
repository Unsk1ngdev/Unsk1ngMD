'use strict';

const assert = require('assert');
const { createPairingCodeRequester } = require('../lib/pairingCode');

async function runTests() {
    let attempts = 0;
    let socketWaits = 0;
    const requester = createPairingCodeRequester({
        waitForSocketOpen: async () => { socketWaits++; },
        requestPairingCode: async () => {
            attempts++;
            if (attempts === 1) throw new Error('temporary request failure');
            return 'AB12CD34';
        }
    }, '18495551234', { delayMs: 0 });

    await assert.rejects(requester.request(), /temporary request failure/);
    assert.strictEqual(await requester.request(), 'AB12-CD34', 'El segundo evento QR debe reintentar y formatear el código');
    assert.strictEqual(await requester.request(), null, 'No debe pedir códigos repetidamente después de obtener uno');
    assert.strictEqual(attempts, 2, 'Debe hacer una solicitud inicial y un reintento');
    assert.strictEqual(socketWaits, 2, 'Debe esperar el socket antes de cada intento');

    let concurrentCalls = 0;
    let releaseRequest;
    const concurrentRequester = createPairingCodeRequester({
        waitForSocketOpen: async () => {},
        requestPairingCode: async () => {
            concurrentCalls++;
            await new Promise((resolve) => { releaseRequest = resolve; });
            return 'ZX98YU76';
        }
    }, '18495551234', { delayMs: 0 });
    const first = concurrentRequester.request();
    await Promise.resolve();
    assert.strictEqual(await concurrentRequester.request(), null, 'Debe bloquear solicitudes simultáneas');
    releaseRequest();
    assert.strictEqual(await first, 'ZX98-YU76');
    assert.strictEqual(concurrentCalls, 1);

    console.log('✅ Pruebas de solicitud, reintento y concurrencia del pairing code superadas.');
}

runTests().catch((error) => {
    console.error('❌ Error en test de pairing code:', error);
    process.exitCode = 1;
});
