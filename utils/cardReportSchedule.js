'use strict';

const { EmbedBuilder } = require('discord.js');
const { STATUS_LABEL, CARD_REPORTS_COLLECTION, normalizeTimestamps, addHistory } = require('../commands/cardReport');

const SCHEDULER_STATE_DOC = 'scheduler_state/card_report';
const JST_TZ = 'Asia/Tokyo';

const REMINDER_HOUR_JST = 9; // 期限当日のこの時刻以降にリマインドする
const DEADLINE_BUSINESS_DAYS = 3; // 転送日を0日目として、この営業日目が期限当日
const DONE_REACTION = '📨'; // 外務局が連絡済みの印として付けるリアクション

/** 祝日（YYYY-MM-DD）。環境変数 HOLIDAYS にカンマ区切りで入れると営業日から除外される。未設定なら土日のみ除外 */
const HOLIDAYS = new Set(
    (process.env.HOLIDAYS ?? '').split(',').map(v => v.trim()).filter(Boolean)
);

/** 日本時間での今日の日付を YYYY-MM-DD で返す */
function todayJst() {
    return new Date().toLocaleDateString('en-CA', { timeZone: JST_TZ });
}

/** 日本時間での曜日を返す（'Monday' など） */
function weekdayJst() {
    return new Date().toLocaleDateString('en-US', { timeZone: JST_TZ, weekday: 'long' });
}

/** 指定日時からの経過分数（土日・祝日を考慮しない、テスト用の単純計測） */
function minutesSince(from) {
    return (Date.now() - new Date(from).getTime()) / 60000;
}

/** 日時を日本時間の YYYY-MM-DD にする */
function jstDateString(date) {
    return new Date(date).toLocaleDateString('en-CA', { timeZone: JST_TZ });
}

/** 日本時間の現在の「時」(0-23) */
function hourJst() {
    return Number(new Date().toLocaleString('en-US', { timeZone: JST_TZ, hour: 'numeric', hour12: false })) % 24;
}

/** YYYY-MM-DD が営業日か（土日・HOLIDAYS に含まれる日は営業日ではない） */
function isBusinessDay(dateStr) {
    const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay(); // 0=日, 6=土
    return day !== 0 && day !== 6 && !HOLIDAYS.has(dateStr);
}

/**
 * 基準日から n 営業日後の日付を返す。基準日自体は0日目（休日でも可）で、翌日以降の営業日だけを数える。
 * 例: 月曜が基準日・n=3 → 木曜。金曜が基準日・n=3 → 翌週水曜。
 * @param {string} baseDateStr YYYY-MM-DD
 * @param {number} n
 * @returns {string} YYYY-MM-DD
 */
function addBusinessDays(baseDateStr, n) {
    const cursor = new Date(`${baseDateStr}T00:00:00Z`);
    let count = 0;
    while (count < n) {
        cursor.setUTCDate(cursor.getUTCDate() + 1);
        if (isBusinessDay(cursor.toISOString().slice(0, 10))) count++;
    }
    return cursor.toISOString().slice(0, 10);
}

/** 外務局チャンネルへ転送した日（0日目）から数えた期限当日（YYYY-MM-DD） */
function deadlineDate(createdAt) {
    return addBusinessDays(jstDateString(createdAt), DEADLINE_BUSINESS_DAYS);
}

/** 外務局チャンネルの案件メッセージに 📨 が付いているか。取得に失敗した場合は「付いていない」扱い（リマインド側に倒す） */
async function hasDoneReaction(client, data) {
    if (!data.bureauChannelId || !data.bureauMessageId) return false;
    try {
        const channel = await client.channels.fetch(data.bureauChannelId);
        const message = await channel.messages.fetch(data.bureauMessageId);
        return message.reactions.cache.some(r => r.emoji.name === DONE_REACTION && r.count > 0);
    } catch (err) {
        console.error('[card-report] リアクション確認に失敗:', err.message);
        return false;
    }
}

/**
 * 期限当日（転送日を0日目として3営業日目）の朝9時以降に、まだ📨が付いていない案件をリマインド専用チャンネルへ投稿する。
 * 「連絡」「着地」へ進んでいる案件は対応済みとして対象外。リマインドは1案件につき1回だけ。
 * 期限当日に動けなかった場合も、次に動いたときに未送信ならまとめて送る（取りこぼし防止）。
 */
async function sendReminders(client, db) {
    const channelId = process.env.REMINDER_CHANNEL_ID;
    if (!channelId) {
        console.warn('[card-report] REMINDER_CHANNEL_ID 未設定のためリマインドをスキップしました');
        return;
    }

    const snap = await db.collection(CARD_REPORTS_COLLECTION)
        .where('status', '==', 'received')
        .get();

    // REMINDER_THRESHOLD_MINUTES を設定するとテストモード：営業日・時刻を無視した単純な経過分数で判定する。
    // 未設定時は本番仕様（期限当日9時以降）のまま。
    const testMinutes = process.env.REMINDER_THRESHOLD_MINUTES ? Number(process.env.REMINDER_THRESHOLD_MINUTES) : null;
    const today = todayJst();
    const isDue = data => testMinutes !== null
        ? minutesSince(data.createdAt) >= testMinutes
        : hourJst() >= REMINDER_HOUR_JST && today >= deadlineDate(data.createdAt);

    const candidates = snap.docs
        .map(d => ({ id: d.id, data: normalizeTimestamps(d.data()) }))
        .filter(({ data }) => data.createdAt && !data.lastReminderSentAt && isDue(data));

    const stale = [];
    for (const item of candidates) {
        if (!(await hasDoneReaction(client, item.data))) stale.push(item);
    }

    if (stale.length === 0) return;

    const channel = await client.channels.fetch(channelId);
    const lines = stale.map(({ data }) => {
        const link = data.bureauChannelId && data.bureauMessageId
            ? `https://discord.com/channels/${process.env.BUREAU_GUILD_ID}/${data.bureauChannelId}/${data.bureauMessageId}`
            : '(リンクなし)';
        const forwarded = jstDateString(data.createdAt).slice(5).replace('-', '/');
        return `・${data.companyName ?? '(会社名不明)'} / 転送: ${forwarded} / ${link}`;
    });

    const embed = new EmbedBuilder()
        .setTitle(testMinutes !== null ? `⏰ [テスト]${testMinutes}分経過しても${DONE_REACTION}がない案件` : `⏰ 本日が期限です：${DONE_REACTION}がまだ付いていない案件`)
        .setDescription(`転送から3営業日目（本日）の朝です。連絡したら ${DONE_REACTION} を付けてください。\n\n${lines.join('\n')}`)
        .setColor(0xed4245);

    await channel.send({ embeds: [embed] });

    const now = new Date();
    await Promise.all(stale.map(async ({ id }) => {
        await db.collection(CARD_REPORTS_COLLECTION).doc(id).update({ lastReminderSentAt: now });
        await addHistory(db, id, { actorId: 'system', action: 'reminder_sent' });
    }));
}

/** その週に追加された案件をまとめて外務局チャンネルへ投稿する */
async function sendWeeklySummary(client, db) {
    const channelId = process.env.BUREAU_CHANNEL_ID;
    if (!channelId) {
        console.warn('[card-report] BUREAU_CHANNEL_ID 未設定のため週次まとめをスキップしました');
        return;
    }

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const snap = await db.collection(CARD_REPORTS_COLLECTION)
        .where('createdAt', '>=', sevenDaysAgo)
        .get();

    const channel = await client.channels.fetch(channelId);

    if (snap.empty) {
        await channel.send('📊 今週の名刺取次報告はありませんでした。');
        return;
    }

    const items = snap.docs.map(d => normalizeTimestamps(d.data()));
    const byStatus = { received: 0, contacted: 0, landed: 0 };
    for (const item of items) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;

    const lines = items.map(d => `・${d.companyName ?? '(会社名不明)'}（${STATUS_LABEL[d.status]}） 投稿: ${d.reporterDisplayName}`);

    const embed = new EmbedBuilder()
        .setTitle('📊 今週の名刺取次まとめ')
        .setDescription(
            `合計 ${items.length} 件（受取: ${byStatus.received} / 連絡: ${byStatus.contacted} / 着地: ${byStatus.landed}）\n\n` +
            lines.join('\n')
        )
        .setColor(0x5865f2);

    await channel.send({ embeds: [embed] });
}

/**
 * /health へのping受信時に呼び出す。1日1回だけ、各ジョブを実行する（重い処理のためawaitせず呼び出し元で後追いさせる想定）。
 * @param {import('discord.js').Client} client
 * @param {import('firebase-admin').firestore.Firestore} db
 */
async function runDailyJobsIfNeeded(client, db) {
    const [collection, docId] = SCHEDULER_STATE_DOC.split('/');
    const stateRef = db.collection(collection).doc(docId);
    const stateSnap = await stateRef.get();
    const state = stateSnap.exists ? stateSnap.data() : {};

    const today = todayJst();

    // REMINDER_CHECK_INTERVAL_MINUTES を設定すると、「1日1回」の代わりに指定した分数ごとに再チェックする（テスト用）。
    // 未設定時は本番仕様（1日1回、日付の変わり目で判定）のまま。
    const checkIntervalMinutes = process.env.REMINDER_CHECK_INTERVAL_MINUTES
        ? Number(process.env.REMINDER_CHECK_INTERVAL_MINUTES)
        : null;

    const reminderDue = checkIntervalMinutes !== null
        ? !state.lastReminderCheckAt || minutesSince(state.lastReminderCheckAt.toDate?.() ?? state.lastReminderCheckAt) >= checkIntervalMinutes
        : state.lastReminderDate !== today && hourJst() >= REMINDER_HOUR_JST; // 朝9時前のpingでは実行済みにしない

    if (reminderDue) {
        await stateRef.set(
            checkIntervalMinutes !== null ? { lastReminderCheckAt: new Date() } : { lastReminderDate: today },
            { merge: true }
        );
        try {
            await sendReminders(client, db);
        } catch (err) {
            console.error('[card-report] リマインド送信に失敗:', err);
        }
    }

    if (weekdayJst() === 'Monday' && state.lastWeeklySummaryDate !== today) {
        await stateRef.set({ lastWeeklySummaryDate: today }, { merge: true });
        try {
            await sendWeeklySummary(client, db);
        } catch (err) {
            console.error('[card-report] 週次まとめ送信に失敗:', err);
        }
    }
}

module.exports = { runDailyJobsIfNeeded };
