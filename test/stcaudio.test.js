'use strict';

const assert = require('assert');
const fs = require('fs-extra');
const { proto } = require('@whiskeysockets/baileys');
const { getCommand, loadCommands } = require('../handlers/commandLoader');
const { serialize } = require('../lib/serialize');
const { runFfmpeg } = require('../lib/ffmpeg');
const audioSticker = require('../lib/audioSticker');
const protoPatch = require('../lib/protoPatch');
const stcAudioCmd = require('../commands/media/stcaudio');
const stickerAudioCmd = require('../commands/media/stickeraudio');

// Evita que los mensajes simulados de este test escriban referencias al almacén real del bot.
require('../lib/audioStickerRefs').captureMessage = () => false;

async function runTests() {
    console.log('🧪 [TEST] Iniciando pruebas completas de Stickers con Audio (campos 134, 24 y 26)...');

    // 1. Verificar transformación del sticker lógico al wrapper de wire
    protoPatch.ensureAudioStickerProto();
    const protoSample = {
        stickerMessage: {
            url: 'https://mmg.whatsapp.net/test.webp',
            mimetype: 'image/webp',
            width: 512,
            height: 512,
            isAnimated: true,
            contextInfo: { expiration: 86400 },
            audioMessage: {
                url: 'https://mmg.whatsapp.net/test.ogg',
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
                seconds: 5
                }
        }
    };
    const encoded = proto.Message.encode(proto.Message.fromObject(protoSample)).finish();
    const decoded = proto.Message.decode(encoded);
    const obj = proto.Message.toObject(decoded, { longs: String, enums: String, bytes: String });
    assert.ok(obj.audioStickerMessage, 'Campo 134 (audioStickerMessage) debe sobrevivir codificación');
    assert.ok(obj.audioStickerMessage.message?.stickerMessage?.audioMessage, 'Campo 26 (audioMessage) debe sobrevivir codificación');
    assert.ok(Buffer.from(encoded).includes(Buffer.from([0xC0, 0x01, 0x00])), 'Campo 24 del sticker con audio debe codificarse como 0');
    assert.strictEqual(obj.audioStickerMessage.message.stickerMessage.contextInfo.expiration, 86400);

    const plainStickerBytes = proto.Message.encode(proto.Message.fromObject({
        stickerMessage: { mimetype: 'image/webp', width: 512, height: 512 }
    })).finish();
    const plainSticker = proto.Message.decode(plainStickerBytes);
    assert.ok(plainSticker.stickerMessage, 'Un sticker normal debe seguir codificándose como stickerMessage');
    assert.ok(!plainSticker.audioStickerMessage, 'Un sticker sin audio no debe transformarse en audioStickerMessage');
    const plainText = proto.Message.decode(proto.Message.encode(proto.Message.fromObject({ conversation: 'normal message' })).finish());
    assert.strictEqual(plainText.conversation, 'normal message', 'Los mensajes de texto normales no deben cambiar');
    console.log('  ✅ Prueba 1 superada: WAProto conserva campos 134, 24 y 26; encode/decode/toObject verificados.');

    // 2. Verificar serializador seguro ante audioStickerMessage y mensajes desconocidos
    const mockSockMinimal = { user: { id: '1000000@s.whatsapp.net' } };
    const serializedDirect = serialize(mockSockMinimal, {
        key: { remoteJid: '12345@s.whatsapp.net', id: 'MSG1', fromMe: false },
        message: obj
    });
    assert.strictEqual(serializedDirect.isAudioSticker, true);
    assert.strictEqual(serializedDirect.type, 'stickerMessage');
    assert.ok(serializedDirect.message.stickerMessage.audioMessage, 'El audio del campo 26 debe seguir disponible tras decodificar el wrapper 134 recibido');

    const serializedQuoted = serialize(mockSockMinimal, {
        key: { remoteJid: '12345@s.whatsapp.net', id: 'MSG2', fromMe: false },
        message: {
            extendedTextMessage: {
                text: 'test',
                contextInfo: {
                    stanzaId: 'MSG1',
                    participant: '9999@s.whatsapp.net',
                    quotedMessage: obj
                }
            }
        }
    });
    assert.strictEqual(serializedQuoted.quoted.type, 'stickerMessage');

    const serializedUnknown = serialize(mockSockMinimal, {
        key: { remoteJid: '12345@s.whatsapp.net', id: 'MSG3', fromMe: false },
        message: { unknownFutureMessageXYZ: { foo: 'bar' } }
    });
    assert.ok(serializedUnknown);
    console.log('  ✅ Prueba 2 superada: Serializador seguro con audioStickerMessage y tipos desconocidos.');

    // 3. Cargar comandos .stcaudio, .stickeraudio y alias .sa
    loadCommands();
    assert.ok(getCommand('stcaudio'), '.stcaudio debe cargarse');
    assert.ok(getCommand('stickeraudio'), '.stickeraudio debe cargarse');
    assert.strictEqual(getCommand('sa'), getCommand('stickeraudio'), '.sa debe ser alias exacto de .stickeraudio');
    console.log('  ✅ Prueba 3 superada: Comandos .stcaudio, .stickeraudio y alias .sa registrados.');

    // Preparar archivos dummy con FFmpeg
    const audPath = 'test_sa_aud.ogg';
    const imgPath = 'test_sa_img.png';
    const vidSoundPath = 'test_sa_vid_sound.mp4';
    const vidSilentPath = 'test_sa_vid_silent.mp4';

    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-c:a', 'libopus', audPath]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=800x600:d=1', '-vframes', '1', imgPath]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=size=400x300:rate=15', '-f', 'lavfi', '-i', 'sine=f=500:d=6', '-t', '6', '-c:v', 'libx264', '-c:a', 'aac', vidSoundPath]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=size=400x300:rate=15', '-t', '3', '-c:v', 'libx264', vidSilentPath]);

    const audBuf = await fs.readFile(audPath);
    const imgBuf = await fs.readFile(imgPath);
    const vidSoundBuf = await fs.readFile(vidSoundPath);
    const vidSilentBuf = await fs.readFile(vidSilentPath);

    // Comprobar el audio de video real del flujo (contenedor, tamaño y señal audible)
    const extractedVideoAudio = await audioSticker.convertAudioToOpus(vidSoundBuf, 5);
    assert.strictEqual(extractedVideoAudio.subarray(0, 4).toString(), 'OggS', 'El audio extraído debe ser OGG');
    assert.ok(extractedVideoAudio.length < 1000000, 'El audio del sticker debe quedar por debajo de 1 MB');
    assert.strictEqual((await audioSticker.detectVideoAudio(extractedVideoAudio)).hasAudibleAudio, true, 'El OGG convertido debe conservar audio audible');

    await Promise.all([fs.unlink(audPath), fs.unlink(imgPath), fs.unlink(vidSoundPath), fs.unlink(vidSilentPath)]);

    // Mock sock con waUploadToServer y relayMessage
    const relayedMessages = [];
    const mockSock = {
        user: { id: '18490000000@s.whatsapp.net' },
        waUploadToServer: async () => ({
            mediaUrl: 'https://mmg.whatsapp.net/v/t62/uploaded',
            directPath: '/v/t62/uploaded'
        }),
        relayMessage: async (jid, message, opts) => {
            relayedMessages.push({ jid, message, opts });
            return opts.messageId || 'RELAYED_ID';
        }
    };

    const chat = '120363999@g.us';
    const sender = '18494509905@s.whatsapp.net';
    audioSticker.clearAudioSession(chat, sender);
    audioSticker.clearPendingStickerSession(chat, sender);

    // 4. .stcaudio guarda el audio por chat + usuario
    let lastReply = '';
    await stcAudioCmd.execute({
        sock: mockSock,
        m: {
            chat, sender,
            key: { remoteJid: chat, participant: sender, id: 'M1' },
            type: 'extendedTextMessage',
            quoted: { type: 'audioMessage', message: { audioMessage: { seconds: 3 } }, download: async () => audBuf },
            reply: async (t) => { lastReply = t; },
            react: async () => {}
        }
    });
    assert.strictEqual(lastReply, 'Audio guardado. Ahora responde a una imagen, video o sticker con .stickeraudio');
    assert.ok(audioSticker.getAudioSession(chat, sender), 'Debe haber sesión de audio guardada');
    console.log('  ✅ Prueba 4 superada: .stcaudio guarda audio aislado por chat + usuario.');

    // 5. .stickeraudio Prioridad 1 (imagen + audio guardado + expiración temporal) -> relayMessage type="text" y borra sesión
    relayedMessages.length = 0;
    await stickerAudioCmd.execute({
        sock: mockSock,
        text: '',
        m: {
            chat, sender,
            expiration: 604800,
            key: { remoteJid: chat, participant: sender, id: 'M2' },
            type: 'extendedTextMessage',
            quoted: { type: 'imageMessage', message: { imageMessage: {} }, download: async () => imgBuf },
            reply: async (t) => { lastReply = t; },
            react: async () => {}
        }
    });
    assert.strictEqual(relayedMessages.length, 1, 'Debe enviar 1 mensaje vía relayMessage');
    assert.strictEqual(relayedMessages[0].opts.additionalAttributes, undefined, 'No debe sobrescribir atributos externos del mensaje');
    assert.ok(relayedMessages[0].message.stickerMessage?.audioMessage, 'Baileys debe recibir un sticker normal con el audio adjunto');
    const sentBytes = proto.Message.encode(proto.Message.fromObject(relayedMessages[0].message)).finish();
    assert.ok(Buffer.from(sentBytes).includes(Buffer.from([0xB2, 0x08])), 'Al codificar el mensaje enviado debe aparecer el wrapper 134');
    const decodedSent = proto.Message.decode(sentBytes);
    const sentAudio = decodedSent.audioStickerMessage?.message?.stickerMessage?.audioMessage;
    assert.ok(sentAudio, 'El wrapper transmitido debe conservar el audio');
    assert.strictEqual(sentAudio.ptt, false, 'El audio adjunto debe conservar ptt=false');
    assert.strictEqual(Buffer.from(sentAudio.waveform || []).length, 64, 'El audio sticker debe incluir waveform de 64 muestras');
    assert.ok(Number(sentAudio.seconds) >= 2 && Number(sentAudio.seconds) <= 4, 'La duración debe corresponder al audio guardado de 3 segundos');
    assert.strictEqual(decodedSent.audioStickerMessage.message.stickerMessage.contextInfo.expiration, 604800, 'Debe copiar expiration');
    assert.strictEqual(audioSticker.getAudioSession(chat, sender), null, 'Debe borrar el audio guardado tras usarlo');
    console.log('  ✅ Prueba 5 superada: Prioridad 1 (audio guardado + atributos de sticker + expiration).');

    // 6. .stickeraudio Prioridad 2 (video con audio audible) -> extrae 5s y envía sin guardar sesión
    relayedMessages.length = 0;
    await stickerAudioCmd.execute({
        sock: mockSock,
        text: '',
        m: {
            chat, sender,
            key: { remoteJid: chat, participant: sender, id: 'M3' },
            type: 'extendedTextMessage',
            quoted: { type: 'videoMessage', message: { videoMessage: { seconds: 6 } }, download: async () => vidSoundBuf },
            reply: async (t) => { lastReply = t; },
            react: async () => {}
        }
    });
    assert.strictEqual(relayedMessages.length, 1, 'Video con audio debe enviarse de inmediato');
    assert.strictEqual(relayedMessages[0].message.stickerMessage.isAnimated, true);
    console.log('  ✅ Prueba 6 superada: Prioridad 2 (video con audio audible -> sticker animado con sonido).');

    // 7. .stickeraudio Prioridad 3 (video sin audio) -> guarda sesión pendiente y pide nota de voz
    relayedMessages.length = 0;
    lastReply = '';
    await stickerAudioCmd.execute({
        sock: mockSock,
        text: '',
        m: {
            chat, sender,
            key: { remoteJid: chat, participant: sender, id: 'M4' },
            type: 'extendedTextMessage',
            quoted: { type: 'videoMessage', message: { videoMessage: { seconds: 3 } }, download: async () => vidSilentBuf },
            reply: async (t) => { lastReply = t; },
            react: async () => {}
        }
    });
    assert.strictEqual(relayedMessages.length, 0, 'Video mudo NO debe enviarse mudo');
    assert.ok(audioSticker.getPendingStickerSession(chat, sender), 'Debe crear sesión pendiente');
    assert.ok(lastReply.includes('nota de voz'), 'Debe pedir nota de voz');

    // Completar con .stcaudio (o nota de voz directa)
    await stcAudioCmd.completePendingWithAudio(mockSock, {
        chat, sender,
        key: { remoteJid: chat, participant: sender, id: 'M5' },
        type: 'audioMessage',
        download: async () => audBuf,
        reply: async (t) => { lastReply = t; },
        react: async () => {}
    }, audioSticker.getPendingStickerSession(chat, sender));
    assert.strictEqual(relayedMessages.length, 1, 'Nota de voz debe completar y enviar el sticker pendiente');
    assert.strictEqual(audioSticker.getPendingStickerSession(chat, sender), null, 'Sesión pendiente debe limpiarse');
    console.log('  ✅ Prueba 7 superada: Prioridad 3 (video mudo -> sesión pendiente -> completado con audio).');

    // 8. .stickeraudio Prioridad 4 (sticker existente) -> conserva buffer original sin re-codificar
    const fakeExistingSticker = Buffer.from('RIFF_EXISTING_WEBP_STICKER_BYTES');
    await stickerAudioCmd.execute({
        sock: mockSock,
        text: '',
        m: {
            chat, sender,
            key: { remoteJid: chat, participant: sender, id: 'M6' },
            type: 'extendedTextMessage',
            quoted: { type: 'stickerMessage', message: { stickerMessage: { isAnimated: true } }, download: async () => fakeExistingSticker },
            reply: async (t) => { lastReply = t; },
            react: async () => {}
        }
    });
    const pendingStk = audioSticker.getPendingStickerSession(chat, sender);
    assert.ok(pendingStk, 'Sticker existente debe crear sesión pendiente');
    assert.strictEqual(pendingStk.stickerBuffer.equals(fakeExistingSticker), true, 'Sticker existente debe conservarse intacto');
    audioSticker.clearPendingStickerSession(chat, sender);
    console.log('  ✅ Prueba 8 superada: Prioridad 4 (sticker existente conservado sin modificar).');

    console.log('\n🎉 ¡TODAS LAS PRUEBAS DE STICKERS CON AUDIO PASARON AL 100%!');
}

runTests().catch(err => {
    console.error('❌ Error en pruebas:', err);
    process.exit(1);
});
