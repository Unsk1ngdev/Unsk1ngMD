'use strict';

const PAIRING_CODE_LENGTH = 8;
const DEFAULT_MAX_PAIRING_CODE_ATTEMPTS = 2;
const DEFAULT_PAIRING_CODE_DELAY_MS = 1500;

const formatPairingCode = (code) => {
    if (typeof code !== 'string' || code.length !== PAIRING_CODE_LENGTH) {
        throw new Error('WhatsApp no devolvió un código de vinculación válido de 8 caracteres.');
    }
    return `${code.slice(0, 4)}-${code.slice(4)}`;
};

const createPairingCodeRequester = (sock, phoneNumber, options = {}) => {
    const cleanNumber = String(phoneNumber || '').replace(/\D/g, '');
    if (cleanNumber.length < 8 || cleanNumber.length > 16) {
        throw new Error('El número debe tener entre 8 y 16 dígitos con código de país.');
    }

    const maxAttempts = Math.max(1, Number(options.maxAttempts) || DEFAULT_MAX_PAIRING_CODE_ATTEMPTS);
    const delayMs = Math.max(0, Number(options.delayMs ?? DEFAULT_PAIRING_CODE_DELAY_MS) || 0);
    let attempts = 0;
    let inFlight = false;
    let completed = false;

    return {
        get attempts() { return attempts; },
        get maxAttempts() { return maxAttempts; },
        get canRequest() { return !completed && !inFlight && attempts < maxAttempts; },
        get inFlight() { return inFlight; },
        get completed() { return completed; },
        async request() {
            if (completed || inFlight || attempts >= maxAttempts) return null;
            inFlight = true;
            attempts++;
            try {
                if (sock.authState?.creds?.registered) {
                    completed = true;
                    return null;
                }
                if (typeof sock.waitForSocketOpen === 'function') {
                    await sock.waitForSocketOpen();
                } else if (sock.ws && !sock.ws.isOpen) {
                    throw new Error('El WebSocket de WhatsApp todavía no está abierto.');
                }
                if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
                if (sock.authState?.creds?.registered) {
                    completed = true;
                    return null;
                }

                const code = await sock.requestPairingCode(cleanNumber);
                const formatted = formatPairingCode(code);
                completed = true;
                return formatted;
            } finally {
                inFlight = false;
            }
        }
    };
};

module.exports = {
    PAIRING_CODE_LENGTH,
    DEFAULT_MAX_PAIRING_CODE_ATTEMPTS,
    DEFAULT_PAIRING_CODE_DELAY_MS,
    formatPairingCode,
    createPairingCodeRequester
};
