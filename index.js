'use strict';

require('dotenv').config();

const { Client, GatewayIntentBits, Partials, REST, Routes, Events } = require('discord.js');
const express = require('express');
const admin   = require('firebase-admin');

const { commands } = require('./commands');
const { handleCardReportCommand } = require('./commands/cardReport');
const { runDailyJobsIfNeeded } = require('./utils/cardReportSchedule');
const { startLinkClient } = require('./utils/googleLink');
const { handleButton, handleModal } = require('./interactions/handlers');

console.log(`[起動診断] jyrac-google / Node.js: ${process.version} / platform: ${process.platform} / arch: ${process.arch}`);

// ─── Firebase 初期化 ───────────────────────────────────────────
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

const cardAttachmentMap = new Map(); // userId → {nickname, attachments, expiresAt}（/card-report 用）

// ─── Discord への接続先 ────────────────────────────────────────
// ブローカー経由にする場合だけ DISCORD_API_BASE を設定する（例: https://discord-broker.netbird.cloud/api）。
// 未設定なら従来どおり Discord へ直接つなぐ。Gateway の URL は /gateway/bot の応答で決まるので、ここでは指定しない。
const restOptions = process.env.DISCORD_API_BASE ? { api: process.env.DISCORD_API_BASE } : {};

// ─── Discord Client ────────────────────────────────────────────
// intents は、deploy/broker/bots.json の allowed_intents と、必ず一致させること（漏れると、ブローカーが IDENTIFY を拒否する）
const client = new Client({
    rest: restOptions,
    intents: [
        GatewayIntentBits.Guilds,
    ],
    partials: [],
});

// ─── Bot 起動イベント ──────────────────────────────────────────
client.once(Events.ClientReady, async () => {
    const rest = new REST({ version: '10', ...restOptions }).setToken(process.env.DISCORD_TOKEN);
    try {
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('--- All Commands Registered ---');
    } catch (error) {
        console.error(error);
    }


    console.log(`Logged in as ${client.user.tag}`);
});

// ─── Keep Alive & Web Endpoints (Render用) ─────────────────────
// 外に開けているのは、この 2 つ（/ と /health）だけ。Render の Web サービスは、ポートを開ける必要があり、
// /health は、外部の watchdog（GitHub Actions）と、Render の死活確認が使う。
// 本文は読まない（JSON パーサーは付けない）。返す内容も最小限にする。
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    next();
});

app.get('/', (req, res) => res.send('Bot is online!'));
app.get('/health', (req, res) => {
    const ready = client.isReady();
    res.status(ready ? 200 : 503).json({ ready });
    if (ready) {
        runDailyJobsIfNeeded(client, db).catch(err => console.error('[card-report] 定期ジョブ確認に失敗:', err));
    }
});

// それ以外は、すべて 404（中身を返さない）
app.use((req, res) => res.status(404).type('text/plain').send('not found'));

app.listen(process.env.PORT || 3000);


// Google Workspace 連携: Cloudflare Worker に WebSocket で外向きに接続し、頼まれたロール付与などを行う
// （連携リンクの発行と Discord の OAuth は、Worker 側。Bot は、外から受けるエンドポイントを持たない）
startLinkClient(client, db);

// ─── インタラクション受信 ──────────────────────────────────────

/**
 * Discordのインタラクショントークンが既に失効している場合のエラーかどうかを判定する。
 * 10062 = Unknown interaction（3秒の応答期限切れ）
 * 10008 = Unknown Message（編集対象のメッセージが既に消えている等）
 * 40060 = already acknowledged（二重に応答しようとした）
 * これらはBot側の不具合ではなく「間に合わなかった／既に終わった」状態なので、
 * スタックトレースを撒き散らさず静かにあきらめるのが正しい。
 */
function isStaleInteractionError(e) {
    return e && typeof e.code !== 'undefined' && [10062, 10008, 40060].includes(e.code);
}


const PUBLIC_COMMANDS = ['card-report'];

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
        const { commandName } = interaction;

        // 誰でも使えるコマンド（権限チェックなし）
        if (PUBLIC_COMMANDS.includes(commandName)) {
            if (await handleCardReportCommand(interaction, db, cardAttachmentMap)) return;
            return;
        }
    }

    if (interaction.isModalSubmit()) {
        await handleModal(interaction, client, db, cardAttachmentMap);
        return;
    }

    if (interaction.isButton()) {
        await handleButton(interaction, db);
        return;
    }
  } catch (e) {
    // 応答期限切れ(トークン失効)はここでも拾う。それ以外の予期しないエラーはログに残す。
    if (isStaleInteractionError(e)) {
        console.warn(`[interaction] 応答期限切れのため中断しました（code ${e.code}）`);
        return;
    }
    console.error('[interaction] 処理中にエラーが発生しました:', e.stack || e.message || e);
    // 可能ならユーザーにも一言返す（既に何か返信済み／トークン失効なら黙って諦める）
    try {
        const payload = { content: '❌ 処理中にエラーが発生しました。しばらくしてからもう一度お試しください。' };
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply(payload).catch(() => {});
        } else if (interaction.isRepliable?.()) {
            await interaction.reply({ ...payload, flags: 64 }).catch(() => {});
        }
    } catch { /* ここで失敗しても無視 */ }
  }
});

// ─── Bot ログイン ──────────────────────────────────────────────
async function loginWithRetry() {
    for (let attempt = 1; ; attempt++) {
        try {
            await client.login(process.env.DISCORD_TOKEN);
            console.log('[LOGIN OK]');
            return;
        } catch (err) {
            console.error(`[LOGIN REJECTED] ${attempt}回目`, err);
            if (err.code === 'TokenInvalid') {
                console.error('Botトークンが無効です。DISCORD_TOKEN を確認してください。');
                process.exit(1);
            }
            await new Promise(r => setTimeout(r, Math.min(60000, 5000 * attempt)));
        }
    }
}
loginWithRetry();

// ─── 落ちないための監視（Gatewayゾンビ化対策強化版）──────────
let notReadySince = null;
setInterval(() => {
    const isHealthy = client.isReady() && Number.isFinite(client.ws.ping) && client.ws.ping > 0;
    if (isHealthy) {
        notReadySince = null;
        return;
    }
    if (notReadySince === null) notReadySince = Date.now();
    if (Date.now() - notReadySince >= 5 * 60 * 1000) {
        console.error('[watchdog] 5分以上Discord Gatewayと正常通信できていないため再起動します');
        process.exit(1);
    }
}, 60 * 1000);

const selfUrl = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
if (selfUrl) {
    setInterval(() => {
        fetch(`${selfUrl}/health`, { signal: AbortSignal.timeout(10000) })
            .catch(e => console.error('[self-ping] 失敗:', e.message));
    }, 4 * 60 * 1000);
}

process.on('SIGTERM', async () => {
    console.log('[SIGTERM] 終了します');
    try { await client.destroy(); } catch { /* 無視 */ }
    process.exit(0);
});

process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
});
