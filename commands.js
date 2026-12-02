'use strict';

// 元の JyracBOT の index.js から、この Bot のぶんだけ取り出したもの
const { SlashCommandBuilder, ChannelType, InteractionContextType } = require('discord.js');

const commands = [
    new SlashCommandBuilder()
        .setName('card-report')
        .setDescription('名刺取次を報告します（DM限定・画像1枚以外はすべて任意）')
        .setContexts(InteractionContextType.BotDM)
        .addAttachmentOption(o => o.setName('image').setDescription('名刺の写真').setRequired(true)),
].map(c => c.toJSON());

module.exports = { commands };
