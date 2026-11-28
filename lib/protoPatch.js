'use strict';

const { proto } = require('@whiskeysockets/baileys');
const $protobuf = require('protobufjs/minimal');
const logger = require('./logger');

let patchedInMemory = false;
let writingAudioStickerEnvelope = false;

/**
 * WhatsApp incluye StickerMessage field 24 con valor 0 en stickers con sonido.
 * WAProto 6.7.24 aún no lo conoce, así que se añade al codificar esos stickers.
 */
function ensureAudioStickerField24() {
    const StickerMessage = proto.Message?.StickerMessage;
    if (!StickerMessage || StickerMessage.__audioField24Patched) return;

    const originalEncode = StickerMessage.encode.bind(StickerMessage);
    StickerMessage.encode = function (message, writer) {
        const encoded = originalEncode(message, writer);
        if (message?.audioMessage != null) {
            encoded.uint32(192).uint32(0); // campo 24, wire type 0, valor 0
        }
        return encoded;
    };
    StickerMessage.__audioField24Patched = true;
}

/**
 * Deja el mensaje como sticker normal para que Baileys calcule mediatype=sticker,
 * pero en el wire lo envuelve en Message.audioStickerMessage (campo 134).
 */
function ensureAudioStickerEnvelope() {
    const Message = proto.Message;
    const FutureProofMessage = Message?.FutureProofMessage;
    if (!Message || !FutureProofMessage || Message.__audioStickerEnvelopePatched) return;

    const originalEncode = Message.encode.bind(Message);
    Message.encode = function (message, writer) {
        if (writingAudioStickerEnvelope) {
            return originalEncode(message, writer);
        }

        const sticker = message?.stickerMessage;
        if (!sticker || sticker.audioMessage == null) {
            return originalEncode(message, writer);
        }

        const withoutSticker = { ...message };
        delete withoutSticker.stickerMessage;
        const encoded = originalEncode(withoutSticker, writer);
        const envelope = FutureProofMessage.fromObject({ message: { stickerMessage: sticker } });
        writingAudioStickerEnvelope = true;
        try {
            FutureProofMessage.encode(envelope, encoded.uint32(1074).fork()).ldelim();
        } finally {
            writingAudioStickerEnvelope = false;
        }
        return encoded;
    };
    Message.__audioStickerEnvelopePatched = true;
}

/**
 * Verifica en memoria si proto.Message ya soporta:
 * - campo 134 (audioStickerMessage, wire tag B2 08)
 * - campo 26 dentro de StickerMessage (audioMessage, wire tag D2 01)
 */
function testProtoRoundTrip() {
    try {
        const sample = {
            stickerMessage: {
                url: 'https://example.com/s.webp',
                mimetype: 'image/webp',
                height: 512,
                width: 512,
                isAnimated: true,
                audioMessage: {
                    url: 'https://example.com/a.ogg',
                    mimetype: 'audio/ogg; codecs=opus',
                    seconds: 5,
                    ptt: false
                }
            }
        };

        const msg = proto.Message.fromObject(sample);
        const bytes = Buffer.from(proto.Message.encode(msg).finish());
        const has134 = bytes.includes(Buffer.from([0xB2, 0x08]));
        const has26 = bytes.includes(Buffer.from([0xD2, 0x01]));
        if (!has134 || !has26) return false;

        const decoded = proto.Message.decode(bytes);
        const audio = decoded?.audioStickerMessage?.message?.stickerMessage?.audioMessage;
        return Boolean(
            audio &&
            audio.url === 'https://example.com/a.ogg' &&
            audio.mimetype === 'audio/ogg; codecs=opus' &&
            Number(audio.seconds) === 5
        );
    } catch (_) {
        return false;
    }
}

/**
 * Aplica parche en memoria (runtime) sobre proto.Message y proto.Message.StickerMessage
 * si la copia cargada de WAProto no incluye los campos 134 y 26.
 */
function applyRuntimeProtoPatch() {
    const Message = proto.Message;
    const StickerMessage = proto.Message.StickerMessage;
    const FutureProofMessage = proto.Message.FutureProofMessage;
    const AudioMessage = proto.Message.AudioMessage;

    if (!Message || !StickerMessage || !FutureProofMessage || !AudioMessage) {
        throw new Error('Estructuras base de WAProto no encontradas en @whiskeysockets/baileys.');
    }

    // 1. Hook StickerMessage (campo 26: audioMessage, tag 210 = (26 << 3) | 2 = 0xD2 0x01)
    if (!StickerMessage.__audioPatched) {
        const origStkCreate = StickerMessage.create.bind(StickerMessage);
        const origStkFromObj = StickerMessage.fromObject.bind(StickerMessage);
        const origStkToObj = StickerMessage.toObject.bind(StickerMessage);
        const origStkEncode = StickerMessage.encode.bind(StickerMessage);
        const origStkDecode = StickerMessage.decode.bind(StickerMessage);

        StickerMessage.create = function (props) {
            const m = origStkCreate(props);
            if (props && props.audioMessage != null) {
                m.audioMessage = props.audioMessage instanceof AudioMessage
                    ? props.audioMessage
                    : AudioMessage.create(props.audioMessage);
            }
            return m;
        };

        StickerMessage.fromObject = function (obj) {
            const m = origStkFromObj(obj);
            if (obj && obj.audioMessage != null) {
                m.audioMessage = AudioMessage.fromObject(obj.audioMessage);
            }
            return m;
        };

        StickerMessage.toObject = function (m, opts) {
            const o = origStkToObj(m, opts);
            if (m && m.audioMessage != null) {
                o.audioMessage = AudioMessage.toObject(m.audioMessage, opts);
            }
            return o;
        };

        StickerMessage.encode = function (m, w) {
            const writer = origStkEncode(m, w);
            if (m && m.audioMessage != null) {
                AudioMessage.encode(m.audioMessage, writer.uint32(210).fork()).ldelim();
            }
            return writer;
        };

        StickerMessage.decode = function (r, l) {
            const reader = r instanceof $protobuf.Reader ? r : $protobuf.Reader.create(r);
            const start = reader.pos;
            const end = l === undefined ? reader.len : reader.pos + l;
            const m = origStkDecode(reader, l);

            // Re-escanear si el decoder original saltó el campo 26
            if (!m.audioMessage) {
                const scan = $protobuf.Reader.create(reader.buf.subarray(start, end));
                while (scan.pos < scan.len) {
                    const tag = scan.uint32();
                    if ((tag >>> 3) === 26) {
                        m.audioMessage = AudioMessage.decode(scan, scan.uint32());
                        break;
                    } else {
                        scan.skipType(tag & 7);
                    }
                }
            }
            return m;
        };

        StickerMessage.__audioPatched = true;
    }

    // 2. Hook Message (campo 134: audioStickerMessage, tag 1074 = (134 << 3) | 2 = 0xB2 0x08)
    if (!Message.__audioStickerPatched) {
        const origMsgCreate = Message.create.bind(Message);
        const origMsgFromObj = Message.fromObject.bind(Message);
        const origMsgToObj = Message.toObject.bind(Message);
        const origMsgEncode = Message.encode.bind(Message);
        const origMsgDecode = Message.decode.bind(Message);

        Message.create = function (props) {
            const m = origMsgCreate(props);
            if (props && props.audioStickerMessage != null) {
                m.audioStickerMessage = props.audioStickerMessage instanceof FutureProofMessage
                    ? props.audioStickerMessage
                    : FutureProofMessage.create(props.audioStickerMessage);
            }
            return m;
        };

        Message.fromObject = function (obj) {
            const m = origMsgFromObj(obj);
            if (obj && obj.audioStickerMessage != null) {
                m.audioStickerMessage = FutureProofMessage.fromObject(obj.audioStickerMessage);
            }
            return m;
        };

        Message.toObject = function (m, opts) {
            const o = origMsgToObj(m, opts);
            if (m && m.audioStickerMessage != null) {
                o.audioStickerMessage = FutureProofMessage.toObject(m.audioStickerMessage, opts);
            }
            return o;
        };

        Message.encode = function (m, w) {
            const writer = origMsgEncode(m, w);
            if (m && m.audioStickerMessage != null) {
                FutureProofMessage.encode(m.audioStickerMessage, writer.uint32(1074).fork()).ldelim();
            }
            return writer;
        };

        Message.decode = function (r, l) {
            const reader = r instanceof $protobuf.Reader ? r : $protobuf.Reader.create(r);
            const start = reader.pos;
            const end = l === undefined ? reader.len : reader.pos + l;
            const m = origMsgDecode(reader, l);

            if (!m.audioStickerMessage) {
                const scan = $protobuf.Reader.create(reader.buf.subarray(start, end));
                while (scan.pos < scan.len) {
                    const tag = scan.uint32();
                    if ((tag >>> 3) === 134) {
                        m.audioStickerMessage = FutureProofMessage.decode(scan, scan.uint32());
                        break;
                    } else {
                        scan.skipType(tag & 7);
                    }
                }
            }
            return m;
        };

        Message.__audioStickerPatched = true;
    }
}

/**
 * Asegura que el proto esté activo en memoria antes de enviar mensajes.
 */
function ensureAudioStickerProto() {
    ensureAudioStickerField24();
    ensureAudioStickerEnvelope();
    if (patchedInMemory) return true;

    if (testProtoRoundTrip()) {
        patchedInMemory = true;
        logger.info('[PROTO-PATCH] WAProto compilado activo en memoria (campos 134=B208 y 26=D201 verificados).');
        return true;
    }

    logger.warn('[PROTO-PATCH] WAProto en disco no tenía campos 134/26. Aplicando parche runtime en memoria...');
    applyRuntimeProtoPatch();

    if (!testProtoRoundTrip()) {
        throw new Error('Falló la verificación de ida y vuelta del parche runtime de WAProto.');
    }

    patchedInMemory = true;
    logger.info('[PROTO-PATCH] Parche runtime aplicado y verificado en memoria (B2 08 y D2 01 OK).');
    return true;
}

module.exports = {
    ensureAudioStickerProto,
    ensureAudioStickerField24,
    ensureAudioStickerEnvelope,
    applyRuntimeProtoPatch,
    testProtoRoundTrip
};
