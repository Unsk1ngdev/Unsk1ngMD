'use strict';

const assert = require('assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const config = require('../config');
const recentMessagesManager = require('../lib/recentMessages');
const originalDatabaseDir = config.databaseDir;
const temporaryDatabaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unsk1ng-sreact-'));
config.databaseDir = temporaryDatabaseDir;

const sreact = require('../lib/stickerReactions');
const command = require('../commands/tools/sreact');

const makeWebp = () => {
    const buffer = Buffer.alloc(16);
    buffer.write('RIFF', 0, 'ascii');
    buffer.write('WEBP', 8, 'ascii');
    return buffer;
};

async function run() {
    const userId = 'sreact-test-user@s.whatsapp.net';
    const chatJid = 'sreact-test-chat@g.us';
    const targetId = 'target-message-id';
    const relayed = [];
    const targetMessage = { conversation: 'Mensaje original' };
    recentMessagesManager.add({ key: { remoteJid: chatJid, id: targetId, participant: userId }, message: targetMessage });
    const sock = {
        user: { id: 'sreact-test-bot@s.whatsapp.net' },
        sendMessage: async (jid, content, options) => {
            relayed.push({ jid, content, options });
            return { key: { id: `sent-${relayed.length}` } };
        }
    };

    const emoji = '🥲';
    assert.strictEqual(sreact.saveSticker([userId], emoji, makeWebp()), emoji);
    assert.deepStrictEqual(sreact.listStickers([userId]).map((item) => item.key), [emoji]);
    assert.strictEqual(sreact.isEnabled([userId]), false);

    sreact.setEnabled([userId], true);
    const event = {
        key: { remoteJid: chatJid, id: targetId, participant: userId, fromMe: false },
        reaction: {
            key: { remoteJid: chatJid, participant: userId, fromMe: false },
            text: emoji
        }
    };

    const first = await sreact.handleReaction(sock, event);
    assert.strictEqual(first.status, 'sent');
    assert.strictEqual(relayed.length, 1, 'Una reacción debe producir una sola anotación.');
    assert.strictEqual(relayed[0].jid, chatJid);
    assert.ok(Buffer.isBuffer(relayed[0].content.sticker));
    assert.strictEqual(relayed[0].options.quoted.key.id, targetId);
    assert.strictEqual(relayed[0].options.quoted.message.conversation, 'Mensaje original');

    const duplicate = await sreact.handleReaction(sock, event);
    assert.strictEqual(duplicate.status, 'duplicate');
    assert.strictEqual(relayed.length, 1, 'El mismo evento no debe retransmitirse.');

    const botReaction = {
        ...event,
        reaction: {
            key: { remoteJid: chatJid, participant: sock.user.id, fromMe: true },
            text: emoji
        }
    };
    const ignoredBotReaction = await sreact.handleReaction(sock, botReaction);
    assert.strictEqual(ignoredBotReaction.status, 'ignored', 'Las reacciones de progreso del bot no deben activar el envío de stickers.');
    assert.strictEqual(relayed.length, 1, 'Una reacción del propio bot no debe retransmitir stickers.');

    const manual = sreact.findSticker([userId], emoji, { requireEnabled: false });
    sreact.setEnabled([userId], false);
    assert.strictEqual(sreact.isEnabled([userId]), false);
    await sreact.sendSavedStickerToQuoted(sock, chatJid, {
        id: 'quoted-message-id',
        sender: userId,
        fromMe: false,
        message: { conversation: 'Mensaje para asociar' }
    }, manual);
    assert.strictEqual(relayed.length, 2, 'La asociación manual debe funcionar con el modo automático apagado.');
    assert.strictEqual(relayed[1].options.quoted.key.id, 'quoted-message-id');

    assert.ok(command.alias.includes('sreaccion'));

    delete require.cache[require.resolve('../lib/stickerReactions')];
    const reloadedSreact = require('../lib/stickerReactions');
    assert.strictEqual(reloadedSreact.listStickers([userId]).length, 1);
    assert.strictEqual(reloadedSreact.isEnabled([userId]), false);
    console.log('SReact: guardado, activación, asociación automática/manual y deduplicación verificadas.');
}

run()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => {
        config.databaseDir = originalDatabaseDir;
        fs.removeSync(temporaryDatabaseDir);
    });
