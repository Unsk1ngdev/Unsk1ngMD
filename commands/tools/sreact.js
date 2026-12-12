'use strict';

const stickerReactions = require('../../lib/stickerReactions');

const userIdsFor = (m) => [m.sender, m.key?.participant].filter(Boolean);

const usage = (prefix) => [
    '*SReact · stickers asociados a reacciones*',
    `• Responde a un sticker: *${prefix}sreact save <emoji o nombre>*`,
    `• Activar/desactivar: *${prefix}sreact on* / *${prefix}sreact off*`,
    `• Ver o borrar: *${prefix}sreact list* / *${prefix}sreact del <emoji o nombre>*`,
    `• Asociar uno manualmente: responde a un mensaje con *${prefix}sreact <emoji o nombre>*`,
    '',
    'Al reaccionar con un emoji guardado, SReact envía el sticker asociado al mensaje.'
].join('\n');

const makeSummary = (userIds, prefix) => {
    const stickers = stickerReactions.listStickers(userIds);
    const mode = stickerReactions.isEnabled(userIds) ? 'ACTIVADO' : 'DESACTIVADO';
    const rows = stickers.length
        ? stickers.map((item) => `• ${item.key}${item.isAnimated ? ' (animado)' : ''}`).join('\n')
        : 'Todavía no hay stickers guardados.';
    return [
        `*SReact: ${mode}*`,
        rows,
        '',
        usage(prefix)
    ].join('\n');
};

module.exports = {
    name: 'sreact',
    alias: ['sreaccion', 'stickerreact', 'sreacts'],
    category: 'multimedia',
    desc: 'Asocia stickers a reacciones de WhatsApp.',
    usage: '.sreact save <emoji o nombre> (respondiendo a un sticker)',

    execute: async ({ sock, m, args, prefix }) => {
        const firstArg = String(args[0] || '');
        const compactAction = firstArg.match(/^(save|del|delete|remove)(.+)$/iu);
        const action = (compactAction?.[1] || firstArg).toLowerCase();
        const actionArgs = compactAction ? [compactAction[2], ...args.slice(1)] : args.slice(1);
        const userIds = userIdsFor(m);

        if (!firstArg) return m.reply(makeSummary(userIds, prefix));

        if (action === 'save' || action === 'add') {
            const stickerKey = actionArgs.join(' ').trim();
            if (!stickerKey) {
                return m.reply(`Indica un emoji o nombre. Responde a un sticker con *${prefix}sreact save 🥲*.`);
            }
            if (!m.quoted || m.quoted.type !== 'stickerMessage') {
                return m.reply('Responde directamente a un sticker para guardarlo.');
            }

            try {
                const buffer = await m.quoted.download();
                const savedKey = stickerReactions.saveSticker(
                    userIds,
                    stickerKey,
                    buffer,
                    Boolean(m.quoted.stickerMessage?.isAnimated)
                );
                const mode = stickerReactions.isEnabled(userIds) ? 'ACTIVO' : 'DESACTIVADO';
                const next = mode === 'ACTIVO'
                    ? `Reacciona con *${savedKey}* para asociar el sticker.`
                    : `Activa SReact con *${prefix}sreact on* para responder automáticamente.`;
                return m.reply(`✅ Sticker guardado para *${savedKey}*.\nModo SReact: *${mode}*.\n${next}`);
            } catch (err) {
                return m.reply(`❌ No pude guardar el sticker: ${err.message || 'falló la descarga.'}`);
            }
        }

        if (action === 'on' || action === 'off') {
            const enabled = action === 'on';
            stickerReactions.setEnabled(userIds, enabled);
            return m.reply(`SReact ${enabled ? 'ACTIVADO' : 'DESACTIVADO'} para tu usuario.`);
        }

        if (action === 'list' || action === 'lista' || action === 'status') {
            return m.reply(makeSummary(userIds, prefix));
        }

        if (action === 'del' || action === 'delete' || action === 'remove') {
            const key = actionArgs.join(' ').trim();
            if (!key) return m.reply(`Indica el emoji o nombre: *${prefix}sreact del <emoji o nombre>*.`);
            const removed = stickerReactions.deleteSticker(userIds, key);
            return m.reply(removed
                ? `🗑️ Sticker *${key}* eliminado.`
                : `No tienes un sticker guardado para *${key}*.`);
        }

        const stickerKey = [firstArg, ...args.slice(1)].join(' ').trim();
        const saved = stickerReactions.findSticker(userIds, stickerKey, { requireEnabled: false });
        if (!saved) {
            return m.reply(`No tienes un sticker llamado *${stickerKey}*.\n${usage(prefix)}`);
        }
        if (!m.quoted) return m.reply('Responde al mensaje al que quieres asociar el sticker.');

        try {
            await stickerReactions.sendSavedStickerToQuoted(sock, m.chat, m.quoted, saved);
            return m.reply(`✅ Sticker *${stickerKey}* asociado al mensaje.`);
        } catch (err) {
            return m.reply(`❌ No pude asociar el sticker: ${err.message || 'falló el envío.'}`);
        }
    }
};
