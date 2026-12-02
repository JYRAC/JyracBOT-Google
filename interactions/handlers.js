'use strict';

// JyracBOT の interactions/handlers.js から、名刺取次（cr_ / card_report_modal / card_fix_modal_）の分だけ取り出したもの
const { MessageFlags } = require('discord.js');
const { handleCardReportModal, handleCardReportButton, handleCardFixModal } = require('../commands/cardReport');

async function handleButton(interaction, db) {
    if (interaction.customId.startsWith('cr_')) {
        if (await handleCardReportButton(interaction, db)) return;
    }
}

async function handleModal(interaction, client, db, cardAttachmentMap) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (interaction.customId === 'card_report_modal') {
        await handleCardReportModal(interaction, client, db, cardAttachmentMap);
        return;
    }

    if (interaction.customId.startsWith('card_fix_modal_')) {
        await handleCardFixModal(interaction, db);
        return;
    }
}

module.exports = { handleButton, handleModal };
