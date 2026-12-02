'use strict';

const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    AttachmentBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
} = require('discord.js');
const { uploadImagesToDrive, appendSheetRow, updateSheetRow } = require('../utils/cardReportSync');
const { extractCardInfo, checkDuplicates, draftIntroEmail, NG_WORDS } = require('../utils/gemini');

const CARD_REPORTS_COLLECTION = 'card_reports';
const ATTACHMENT_CACHE_TTL_MS = 15 * 60 * 1000; // 15分（モーダル送信までの猶予）

const STATUS_LABEL = {
    received: '受取',
    contacted: '連絡',
    landed: '着地',
};

const DISCORD_MESSAGE_LIMIT = 2000;

// 起動ログ：このログが出ていなければ、新しいコードがデプロイされていない
const BUILD_ID = 'fix-v4-2026-10-07';
console.log(`[card-report] module loaded (build: ${BUILD_ID})`);
const log = (...args) => console.log('[card-report]', ...args);

/**
 * Discordの添付画像を1回だけダウンロードし、buffer付きで返す。
 * Drive保存・Gemini OCR・Discord再添付で同じbufferを使い回す（Discord CDN URLへの再アクセスを避ける）。
 * @param {{url: string, name: string, contentType: string|null}[]} attachments
 */
async function downloadAttachments(attachments) {
    return Promise.all(attachments.map(async a => {
        const res = await fetch(a.url);
        if (!res.ok) throw new Error(`添付画像の取得に失敗しました: ${a.name}`);
        return { ...a, buffer: Buffer.from(await res.arrayBuffer()) };
    }));
}

/** 名刺画像をDiscord添付用のAttachmentBuilder配列にする（同名ファイル対策で連番を付与） */
function buildImageFiles(attachments) {
    return attachments
        .filter(a => a.buffer)
        .map((a, i) => new AttachmentBuilder(a.buffer, { name: `card_${i + 1}_${a.name}` }));
}

/**
 * 名刺画像を実ファイルとして添付して送信する。
 * 添付に失敗した場合（サイズ上限など）は画像なしで再送し、報告自体は失わない。
 * @param {{send: Function}} target チャンネル or User
 * @param {object} payload send に渡す内容（files 以外）
 * @param {object[]} attachments buffer付きの添付情報
 */
async function sendWithCardImages(target, payload, attachments) {
    const files = buildImageFiles(attachments);
    if (files.length === 0) return target.send(payload);
    try {
        return await target.send({ ...payload, files });
    } catch (err) {
        console.error('[card-report] 画像添付付きの送信に失敗。画像なしで再送します:', err.message);
        return target.send(payload);
    }
}

/** 2000文字制限に収まるよう、改行位置を優先して本文を分割する */
function splitForDiscord(text, limit = DISCORD_MESSAGE_LIMIT) {
    const chunks = [];
    let rest = text;
    while (rest.length > limit) {
        let cut = rest.lastIndexOf('\n', limit);
        if (cut < limit / 2) cut = limit;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, '');
    }
    if (rest) chunks.push(rest);
    return chunks;
}

/**
 * Firestoreから読み直したドキュメントのTimestampを、素のJS Dateに変換する。
 * （作成直後のreportDataはJS Dateのままだが、再取得すると Firestore Timestamp になるため必要）
 */
function normalizeTimestamps(data) {
    const toDate = v => (v && typeof v.toDate === 'function') ? v.toDate() : v;
    return { ...data, createdAt: toDate(data.createdAt), statusUpdatedAt: toDate(data.statusUpdatedAt) };
}

/**
 * 案件の変更履歴サブコレクションに1件追記する。
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {string} docId
 * @param {{actorId: string, action: string, before?: object|null, after?: object|null}} entry
 */
async function addHistory(db, docId, entry) {
    await db
        .collection(CARD_REPORTS_COLLECTION)
        .doc(docId)
        .collection('history')
        .add({
            timestamp: new Date(),
            before: null,
            after: null,
            ...entry,
        });
}

/**
 * /card-report コマンド本体（DMコンテキスト限定）。
 * 関連サーバーへの所属確認 → ニックネーム取得 → 添付の一時キャッシュ → モーダル表示、まで行う。
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {Map<string, {nickname: string, attachments: {url: string, name: string, contentType: string|null}[], expiresAt: number}>} cardAttachmentMap
 * @returns {Promise<boolean>}
 */
async function handleCardReportCommand(interaction, db, cardAttachmentMap) {
    if (interaction.commandName !== 'card-report') return false;

    const relatedGuildId = process.env.RELATED_GUILD_ID;
    const guild = interaction.client.guilds.cache.get(relatedGuildId);

    let member = null;
    try {
        member = guild ? await guild.members.fetch(interaction.user.id) : null;
    } catch {
        member = null; // 404 = 関連サーバーに未所属
    }

    if (!member) {
        await interaction.reply({
            content: '❌ 関連サーバーのメンバーではないため、この報告は受け付けられません。',
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }

    // 半角「/」・全角「／」で区切った最初の項目を投稿者名にする（例: 「山田太郎/広報局」→「山田太郎」）
    const fullName = member.nickname ?? member.user.globalName ?? member.user.username;
    const nickname = fullName.split(/[/／]/)[0].trim() || fullName;

    const attachments = [
        interaction.options.getAttachment('image', true),
        interaction.options.getAttachment('image2'),
        interaction.options.getAttachment('image3'),
        interaction.options.getAttachment('image4'),
    ]
        .filter(Boolean)
        .map(a => ({ url: a.url, name: a.name, contentType: a.contentType }));

    cardAttachmentMap.set(interaction.user.id, {
        nickname,
        attachments,
        expiresAt: Date.now() + ATTACHMENT_CACHE_TTL_MS,
    });

    const modal = new ModalBuilder()
        .setCustomId('card_report_modal')
        .setTitle('名刺取次報告（任意項目）');

    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('cr_event_name')
                .setLabel('イベント名（任意）')
                .setStyle(TextInputStyle.Short)
                .setRequired(false)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('cr_interest')
                .setLabel('相手が興味を持っていたこと（任意）')
                .setStyle(TextInputStyle.Short)
                .setRequired(false)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('cr_memo')
                .setLabel('ひとことメモ（任意）')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(false)
        )
    );

    await interaction.showModal(modal);
    return true;
}

const CATEGORY_TAG_OPTIONS = ['協賛', '連携', '助成金'];

/** 状態ごとの見た目（色・絵文字）。Embedの色と見出しで状態が一目で分かるようにする */
const STATUS_STYLE = {
    received: { emoji: '🟡', color: 0xfee75c },
    contacted: { emoji: '🔵', color: 0x3b82f6 },
    landed: { emoji: '🟢', color: 0x3ba55d },
};

/** Embedのフィールド値は1024文字まで。超える場合は切り詰める */
function clip(value, max = 1024) {
    const text = String(value);
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/** 投稿者の表示。「<@メンション>（サーバープロフィール名）」の形にする（IDが無い旧データは名前のみ） */
function formatReporter(data) {
    const name = data.reporterDisplayName ?? '(不明)';
    if (!data.reporterId) return clip(name);
    return clip(`<@${data.reporterId}>（${name}）`);
}

/** 「🟡 受取 ▶ ⚪ 連絡 ▶ ⚪ 着地」のような進行バーを作る */
function buildProgressLine(status) {
    const order = ['received', 'contacted', 'landed'];
    const currentIdx = order.indexOf(status);
    return order.map((key, i) => {
        const label = STATUS_LABEL[key];
        if (i === currentIdx) return `${STATUS_STYLE[key].emoji} **${label}**`;
        return i < currentIdx ? `✅ ${label}` : `⚪ ${label}`;
    }).join('  ▶  ');
}

/**
 * 名刺報告embedを組み立てる。
 * @param {string} docId
 * @param {object} data card_reportsドキュメントのデータ
 * @param {{audience?: 'bureau'|'reporter'}} [options]
 *   audience='reporter'（投稿者DM）では、内部用情報である「類似候補」「分類タグ」を表示しない。
 */
function buildReportEmbed(docId, data, { audience = 'bureau' } = {}) {
    const isReporterView = audience === 'reporter';
    const style = STATUS_STYLE[data.status] ?? { emoji: '⚪', color: 0x99aab5 };
    const statusLabel = STATUS_LABEL[data.status] ?? data.status;

    const fields = [
        { name: '投稿者', value: formatReporter(data), inline: true },
        { name: '会社名', value: clip(data.companyName ?? '(読み取れず)'), inline: true },
        { name: '部署', value: clip(data.department ?? '(読み取れず)'), inline: true },
        { name: '氏名', value: clip(data.personName ?? '(読み取れず)'), inline: true },
        { name: '役職', value: clip(data.title ?? '(読み取れず)'), inline: true },
        { name: '業種', value: clip(data.industryTag ?? '(未推定)'), inline: true },
        { name: '連絡先', value: clip(data.contact ?? '(読み取れず)') },
    ];

    // 分類タグは外務局側のみ表示
    if (!isReporterView) {
        fields.push({
            name: '🏷️ 分類タグ',
            value: data.categoryTags?.length ? data.categoryTags.map(t => `\`${t}\``).join(' ') : '(なし)',
        });
    }

    fields.push(
        { name: 'イベント名', value: clip(data.eventName ?? '(未入力)') },
        { name: '相手の興味', value: clip(data.interest ?? '(未入力)') },
        { name: 'メモ', value: clip(data.memo ?? '(未入力)') }
    );

    // 類似候補は外務局側のみ表示
    if (!isReporterView && data.similarCandidates?.length) {
        fields.push({
            name: '⚠️ 類似候補あり',
            value: clip(data.similarCandidates.map(c => `${c.companyName ?? '(不明)'}（${c.note}）`).join('\n')),
        });
    }

    // 名刺画像はメッセージに実ファイルとして添付する（embedには入れない）。
    // ここにはDrive上の保管先リンクのみ載せる（Drive保存失敗時のDiscord一時URLは長すぎるため除外）。
    // 投稿者DMには載せない（外務局側のみ）。
    const driveLinks = (data.imageUrls ?? []).filter(u => u.includes('drive.google.com'));
    if (!isReporterView && driveLinks.length) {
        fields.push({ name: '名刺画像（Drive）', value: clip(driveLinks.join('\n')) });
    }
    if (data.correctedByBureau) {
        fields.push({ name: '📝', value: '外務局により訂正されました' });
    }
    if (data.correctedByReporter) {
        fields.push({ name: '📝', value: '投稿者により訂正されました' });
    }

    return new EmbedBuilder()
        .setTitle(`${style.emoji} 【${statusLabel}】 📇 名刺取次報告`)
        .setDescription(`## 現在の状態： ${style.emoji} ${statusLabel}\n${buildProgressLine(data.status)}`)
        .setColor(style.color)
        .addFields(fields)
        .setFooter({ text: `ID: ${docId}` })
        .setTimestamp(data.createdAt);
}

/**
 * ステータスボタン3種 + 変更履歴ボタンを組み立てる。
 * 現在の状態のボタンは押せない（✔付き）にして、今どこにいるか分かるようにする。
 * @param {string} docId
 * @param {string} [currentStatus]
 */
function buildStatusButtons(docId, currentStatus) {
    const statusButton = (key, status, label, style) => {
        const isCurrent = currentStatus === status;
        return new ButtonBuilder()
            .setCustomId(`cr_status_${key}_${docId}`)
            .setLabel(isCurrent ? `✔ ${label}（現在）` : label)
            .setStyle(isCurrent ? ButtonStyle.Success : style)
            .setDisabled(isCurrent);
    };
    return new ActionRowBuilder().addComponents(
        statusButton('receive', 'received', '受取', ButtonStyle.Secondary),
        statusButton('contact', 'contacted', '連絡', ButtonStyle.Primary),
        statusButton('land', 'landed', '着地', ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`cr_history_${docId}`).setLabel('変更履歴').setStyle(ButtonStyle.Secondary)
    );
}

/** 訂正ボタン（投稿者DM・外務局チャンネル共通。押すと訂正項目の選択に進む） */
function buildFixRow(docId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`cr_fix_${docId}`).setLabel('訂正する').setEmoji('📝').setStyle(ButtonStyle.Secondary)
    );
}

/** 外務局チャンネルのメッセージに付けるボタン一式 */
function buildBureauComponents(docId, status) {
    return [buildStatusButtons(docId, status), buildFixRow(docId)];
}

/** 投稿者DMのメッセージに付けるボタン一式（「受取」の間だけ訂正ボタンあり） */
function buildReporterComponents(docId, status) {
    return status === 'received' ? [buildFixRow(docId)] : [];
}

/** 投稿処理の進行表示に使うステップ一覧（表示順） */
const PROGRESS_STEPS = [
    ['download', '画像を取得'],
    ['drive', 'Driveに保存'],
    ['ocr', '名刺を読み取り（AI）'],
    ['dup', '重複チェック'],
    ['save', '内容を保存'],
    ['bureau', '外務局へ投稿'],
    ['draft', 'メール下書きを作成'],
    ['dm', 'DMへ送信'],
    ['sheet', 'スプレッドシートに記録'],
];

/**
 * 投稿者の「送信中」画面に、処理の進行状況を逐次表示するためのヘルパー。
 * start(key): そのステップを実行中（⏳）に / done(key, warn): 完了（✅）。warn=trueなら⚠️（失敗したが続行）
 * 表示更新の失敗で本処理が止まらないよう、editReplyのエラーは握りつぶす。
 */
function createProgress(interaction) {
    const state = new Map(); // key → 'run' | 'ok' | 'warn'
    const render = () => {
        const lines = PROGRESS_STEPS.map(([key, label]) => {
            const st = state.get(key);
            if (st === 'ok') return `✅ ${label}`;
            if (st === 'warn') return `⚠️ ${label}（失敗しましたが続行します）`;
            if (st === 'run') return `⏳ ${label}…`;
            return `⚪ ${label}`;
        });
        return `📨 名刺報告を処理しています。しばらくお待ちください。\n\n${lines.join('\n')}`;
    };
    const push = () => interaction.editReply(render()).catch(() => {});
    return {
        init: () => push(),
        start: key => { state.set(key, 'run'); return push(); },
        done: (key, warn = false) => { state.set(key, warn ? 'warn' : 'ok'); return push(); },
    };
}

/**
 * card_report_modal の送信を処理する。
 * handlers.js の handleModal からすでに deferReply(ephemeral) 済みの状態で呼ばれる想定。
 * @param {import('discord.js').ModalSubmitInteraction} interaction
 * @param {import('discord.js').Client} client
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {Map} cardAttachmentMap
 */
async function handleCardReportModal(interaction, client, db, cardAttachmentMap) {
    try {
        await processCardReportModal(interaction, client, db, cardAttachmentMap);
    } catch (err) {
        console.error('[card-report] 報告処理が途中で失敗しました:', err);
        await interaction.editReply('❌ 処理中にエラーが発生しました。管理者に連絡してください。').catch(() => {});
    }
}

async function processCardReportModal(interaction, client, db, cardAttachmentMap) {
    log('モーダル受信 user=' + interaction.user.id);
    const cached = cardAttachmentMap.get(interaction.user.id);
    cardAttachmentMap.delete(interaction.user.id); // 使い捨てキャッシュ

    if (!cached || cached.expiresAt < Date.now()) {
        await interaction.editReply('❌ セッションの有効期限が切れました。もう一度 /card-report からやり直してください。');
        return;
    }

    const eventName = interaction.fields.getTextInputValue('cr_event_name') || null;
    const interest = interaction.fields.getTextInputValue('cr_interest') || null;
    const memo = interaction.fields.getTextInputValue('cr_memo') || null;

    const progress = createProgress(interaction);
    await progress.start('download');

    // 画像を1回だけダウンロードして、Drive保存・OCR・Discord添付で使い回す
    let attachments;
    try {
        attachments = await downloadAttachments(cached.attachments);
        await progress.done('download');
    } catch (err) {
        console.error('[card-report] 添付画像のダウンロードに失敗:', err);
        await interaction.editReply('❌ 添付画像を取得できませんでした。もう一度 /card-report からやり直してください。');
        return;
    }

    log(`画像ダウンロード完了 (${attachments.length}枚)`);

    let imageUrls;
    let driveUploadFailed = false;
    await progress.start('drive');
    try {
        imageUrls = await uploadImagesToDrive(attachments);
    } catch (err) {
        // Drive保存に失敗しても報告自体は失わない。Discordの添付URL(期限あり)を暫定値として使い、
        // 変更履歴に失敗フラグを残して後から人力で気づけるようにする。
        console.error('[card-report] Drive upload failed:', err);
        imageUrls = attachments.map(a => a.url);
        driveUploadFailed = true;
    }
    await progress.done('drive', driveUploadFailed);

    log(driveUploadFailed ? 'Driveアップロード失敗（暫定URLで続行）' : 'Driveアップロード完了');

    const docRef = db.collection(CARD_REPORTS_COLLECTION).doc();

    // Gemini: OCR構造化 + 業種/連携分類タグ付け（1回の呼び出しにまとめる）
    let aiFields = {
        companyName: null,
        department: null,
        personName: null,
        title: null,
        contact: null,
        industryTag: null,
        categoryTags: [],
    };
    await progress.start('ocr');
    let ocrFailed = false;
    try {
        aiFields = await extractCardInfo(attachments, { eventName, interest, memo });
    } catch (err) {
        console.error('[card-report] GeminiによるOCRに失敗:', err);
        ocrFailed = true;
    }
    await progress.done('ocr', ocrFailed);

    // 重複チェック（事前フィルタで候補が0件ならGeminiは呼ばれない）
    let similarCandidates = [];
    await progress.start('dup');
    let dupFailed = false;
    try {
        similarCandidates = await checkDuplicates(db, docRef.id, aiFields);
    } catch (err) {
        console.error('[card-report] 重複チェックに失敗:', err);
        dupFailed = true;
    }
    await progress.done('dup', dupFailed);
    aiFields = { ...aiFields, similarCandidates };
    log('OCR・重複チェック完了');

    const reportData = {
        reporterId: interaction.user.id,
        reporterDisplayName: cached.nickname,
        createdAt: new Date(),
        eventName,
        interest,
        memo,
        imageUrls,
        ...aiFields,
        status: 'received',
        statusUpdatedAt: new Date(),
        correctedByReporter: false,
        bureauChannelId: null,
        bureauMessageId: null,
        reporterDmChannelId: null,
        reporterDmMessageId: null,
        lastReminderSentAt: null,
        sheetRow: null, // TODO(ステップ4): Sheets書き込み後に行番号を設定
    };

    await progress.start('save');
    await docRef.set(reportData);
    log('Firestore保存完了 id=' + docRef.id);
    await addHistory(db, docRef.id, {
        actorId: 'system',
        action: 'created',
        after: { eventName, interest, memo, imageUrls, ...aiFields, driveUploadFailed },
    });
    await progress.done('save');

    const bureauEmbed = buildReportEmbed(docRef.id, reportData, { audience: 'bureau' });
    const reporterEmbed = buildReportEmbed(docRef.id, reportData, { audience: 'reporter' });

    // 外務局チャンネルへ投稿（ステータスボタン + 訂正ボタン）
    await progress.start('bureau');
    const bureauChannel = await client.channels.fetch(process.env.BUREAU_CHANNEL_ID);
    const bureauMessage = await sendWithCardImages(
        bureauChannel,
        { embeds: [bureauEmbed], components: buildBureauComponents(docRef.id, reportData.status) },
        attachments
    );

    log('外務局チャンネルへ投稿完了');
    await progress.done('bureau');

    // 初回連絡メールの下書き生成（Sheet/Firestoreには保存せず、その場でチャンネルに出すのみ）
    await progress.start('draft');
    let draftFailed = false;
    try {
        const draft = await draftIntroEmail({ ...aiFields, eventName, interest, memo, reporterName: cached.nickname });
        if (draft.ngWordHit) {
            await bureauChannel.send({
                content: `⚠️ <@&${process.env.BUREAU_ROLE_ID}> メール下書きの自動生成が禁止ワードを検知したため投稿を見送りました。手動で作成してください。(対象: ID ${docRef.id})`,
            });
            console.warn('[card-report] NGワード検知:', NG_WORDS.filter(w => draft.body.includes(w)));
        } else {
            // Embedだとテキストをコピーしづらいため、通常メッセージとして投稿する。
            // 件名と本文は別メッセージにして、それぞれ丸ごとコピーできるようにする。
            const noMentions = { allowedMentions: { parse: [] } };
            await bureauChannel.send({
                content: `✉️ **初回連絡メール下書き**（要確認・自動送信されません） ID: ${docRef.id}\n⚠️ 下書きです。送信前に必ず内容を確認してください。\n\n**件名**\n${draft.subject}`,
                ...noMentions,
            });
            for (const chunk of splitForDiscord(draft.body)) {
                await bureauChannel.send({ content: chunk, ...noMentions });
            }
        }
    } catch (err) {
        console.error('[card-report] メール下書き生成に失敗:', err);
        draftFailed = true;
    }
    await progress.done('draft', draftFailed);

    // 投稿者DMへ受付完了通知（「受取」の間だけ有効な訂正ボタン付き）
    // DMには類似候補・分類タグ・Driveリンクを載せない（reporterEmbed）
    await progress.start('dm');
    const dmMessage = await sendWithCardImages(interaction.user, {
        content: '✅ 名刺取次の報告を受け付けました。内容に誤りがあれば、状態が「受取」の間だけ「訂正する」から修正できます。',
        embeds: [reporterEmbed],
        components: buildReporterComponents(docRef.id, reportData.status),
    }, attachments);

    log('投稿者DMへ送信完了');
    await progress.done('dm');

    const completeData = {
        ...reportData,
        bureauChannelId: bureauChannel.id,
        bureauMessageId: bureauMessage.id,
        reporterDmChannelId: dmMessage.channel.id,
        reporterDmMessageId: dmMessage.id,
    };
    await docRef.update({
        bureauChannelId: completeData.bureauChannelId,
        bureauMessageId: completeData.bureauMessageId,
        reporterDmChannelId: completeData.reporterDmChannelId,
        reporterDmMessageId: completeData.reporterDmMessageId,
    });

    // Sheetsへのwrite-through。Firestoreが正本のため、ここが失敗しても報告自体は失わない。
    await progress.start('sheet');
    let sheetFailed = false;
    try {
        const sheetRow = await appendSheetRow(completeData, STATUS_LABEL);
        await docRef.update({ sheetRow });
        log('Sheets追記完了 row=' + sheetRow);
    } catch (err) {
        console.error('[card-report] Sheets sync failed:', err);
        sheetFailed = true;
        // TODO: 失敗した案件をあとから拾い直す「再同期」コマンドを別途用意する
    }
    await progress.done('sheet', sheetFailed);

    await interaction.editReply('✅ 報告を受け付けました。ありがとうございます！');
}

// ─── 訂正（投稿者DM / 外務局チャンネル共通） ─────────────────────

/** 訂正の対象セクション。Discordのモーダルは入力欄が5つまでのため、3つに分けている */
const FIX_SECTIONS = {
    card: { label: '名刺情報', emoji: '📇', bureauOnly: false },
    note: { label: 'イベント・興味・メモ', emoji: '🗒️', bureauOnly: false },
    industry: { label: '業種', emoji: '🏢', bureauOnly: false },
    tag: { label: '分類タグ', emoji: '🏷️', bureauOnly: true },
};

/**
 * 訂正の権限チェック。
 * - DM（投稿者）: 本人のみ、かつ状態が「受取」の間だけ
 * - 外務局チャンネル: 外務局ロール保持者のみ（状態は問わない）
 * @returns {Promise<{ok: true, data: object, isBureau: boolean} | {ok: false, message: string}>}
 */
async function authorizeFix(interaction, db, docId) {
    const snap = await db.collection(CARD_REPORTS_COLLECTION).doc(docId).get();
    if (!snap.exists) return { ok: false, message: '❌ この案件は見つかりませんでした。' };
    const data = normalizeTimestamps(snap.data());

    if (interaction.inGuild()) {
        const bureauRoleId = process.env.BUREAU_ROLE_ID;
        if (bureauRoleId && !interaction.member?.roles?.cache?.has(bureauRoleId)) {
            return { ok: false, message: '❌ この操作を行う権限がありません。' };
        }
        return { ok: true, data, isBureau: true };
    }

    if (data.reporterId !== interaction.user.id) {
        return { ok: false, message: '❌ この案件は見つかりませんでした。' };
    }
    if (data.status !== 'received') {
        return { ok: false, message: '❌ すでに外務局が対応を始めているため、この項目は修正できません。' };
    }
    return { ok: true, data, isBureau: false };
}

/** 「訂正する」ボタン押下後に出す、訂正項目の選択メッセージ（本人にだけ見える） */
function buildFixPicker(docId, isBureau) {
    const buttons = Object.entries(FIX_SECTIONS)
        .filter(([, sec]) => isBureau || !sec.bureauOnly)
        .map(([key, sec]) => new ButtonBuilder()
            .setCustomId(`cr_fixsec_${key}_${docId}`)
            .setLabel(sec.label)
            .setEmoji(sec.emoji)
            .setStyle(ButtonStyle.Primary));
    return {
        content: 'どの項目を訂正しますか？',
        components: [new ActionRowBuilder().addComponents(...buttons)],
        flags: MessageFlags.Ephemeral,
    };
}

/** 現在値を初期入力した訂正モーダルを作る */
function buildFixModal(section, docId, data) {
    const modal = new ModalBuilder()
        .setCustomId(`card_fix_modal_${section}_${docId}`)
        .setTitle(`${FIX_SECTIONS[section].label}の訂正`);

    const field = (id, label, value, style = TextInputStyle.Short) => {
        const input = new TextInputBuilder()
            .setCustomId(id)
            .setLabel(label)
            .setStyle(style)
            .setRequired(false);
        if (value) input.setValue(String(value).slice(0, 4000));
        return new ActionRowBuilder().addComponents(input);
    };

    if (section === 'card') {
        modal.addComponents(
            field('cr_fix_company', '会社名', data.companyName),
            field('cr_fix_department', '部署', data.department),
            field('cr_fix_person', '氏名', data.personName),
            field('cr_fix_title', '役職', data.title),
            field('cr_fix_contact', '連絡先', data.contact)
        );
    } else if (section === 'note') {
        modal.addComponents(
            field('cr_fix_event', 'イベント名', data.eventName),
            field('cr_fix_interest', '相手が興味を持っていたこと', data.interest),
            field('cr_fix_memo', 'ひとことメモ', data.memo, TextInputStyle.Paragraph)
        );
    } else if (section === 'industry') {
        modal.addComponents(field('cr_fix_industry', '業種', data.industryTag));
    } else {
        modal.addComponents(
            field(
                'cr_fix_tags',
                `分類タグ（${CATEGORY_TAG_OPTIONS.join('・')} をカンマ区切り）`,
                (data.categoryTags ?? []).join(', ')
            )
        );
    }
    return modal;
}

/** モーダルの入力値を、セクションごとの更新内容に変換する。不正な入力ならerrorを返す */
function parseFixInput(section, fields) {
    const get = id => fields.getTextInputValue(id)?.trim() || null;

    if (section === 'card') {
        return {
            updated: {
                companyName: get('cr_fix_company'),
                department: get('cr_fix_department'),
                personName: get('cr_fix_person'),
                title: get('cr_fix_title'),
                contact: get('cr_fix_contact'),
            },
        };
    }
    if (section === 'note') {
        return {
            updated: {
                eventName: get('cr_fix_event'),
                interest: get('cr_fix_interest'),
                memo: get('cr_fix_memo'),
            },
        };
    }

    if (section === 'industry') {
        return { updated: { industryTag: get('cr_fix_industry') } };
    }

    const raw = get('cr_fix_tags');
    const tags = raw ? raw.split(/[,、，\s]+/).filter(Boolean) : [];
    const invalid = tags.filter(t => !CATEGORY_TAG_OPTIONS.includes(t));
    if (invalid.length) {
        return { error: `❌ 分類タグに使えない値があります: ${invalid.join(', ')}\n使えるのは ${CATEGORY_TAG_OPTIONS.join(' / ')} のみです。` };
    }
    return {
        updated: {
            categoryTags: [...new Set(tags)],
        },
    };
}

/**
 * card_fix_modal_<section>_<docId> の送信を処理する（投稿者DM・外務局チャンネル共通の訂正）。
 * handlers.js の handleModal からすでに deferReply(ephemeral) 済みの状態で呼ばれる想定。
 * @param {import('discord.js').ModalSubmitInteraction} interaction
 * @param {import('firebase-admin').firestore.Firestore} db
 */
async function handleCardFixModal(interaction, db) {
    const rest = interaction.customId.slice('card_fix_modal_'.length);
    // 旧形式（card_fix_modal_<docId>）で表示済みのモーダルも名刺情報として受け付ける
    const sepIdx = rest.indexOf('_');
    const section = sepIdx === -1 ? 'card' : rest.slice(0, sepIdx);
    const docId = sepIdx === -1 ? rest : rest.slice(sepIdx + 1);

    if (!FIX_SECTIONS[section]) {
        await interaction.editReply('❌ 不明な訂正項目です。');
        return;
    }

    const auth = await authorizeFix(interaction, db, docId);
    if (!auth.ok) {
        await interaction.editReply(auth.message);
        return;
    }
    if (FIX_SECTIONS[section].bureauOnly && !auth.isBureau) {
        await interaction.editReply('❌ この項目は外務局のみ訂正できます。');
        return;
    }

    const parsed = parseFixInput(section, interaction.fields);
    if (parsed.error) {
        await interaction.editReply(parsed.error);
        return;
    }
    const { updated } = parsed;
    const before = auth.data;

    // 実際に値が変わった項目だけを抽出（履歴に「どこをどう変えたか」を残すため）
    const changedKeys = Object.keys(updated).filter(k => !isSameValue(before[k] ?? null, updated[k] ?? null));
    if (changedKeys.length === 0) {
        await interaction.editReply('ℹ️ 変更された項目がなかったため、何も更新していません。');
        return;
    }
    const changedBefore = Object.fromEntries(changedKeys.map(k => [k, before[k] ?? null]));
    const changedAfter = Object.fromEntries(changedKeys.map(k => [k, updated[k] ?? null]));

    const flag = auth.isBureau ? { correctedByBureau: true } : { correctedByReporter: true };
    const docRef = db.collection(CARD_REPORTS_COLLECTION).doc(docId);
    await docRef.update({ ...updated, ...flag });
    await addHistory(db, docId, {
        actorId: interaction.user.id,
        action: auth.isBureau ? 'bureau_correction' : 'correction',
        before: changedBefore,
        after: changedAfter,
    });

    const after = { ...before, ...updated, ...flag };

    // 外務局チャンネル側のメッセージを更新（類似候補・分類タグ込み）
    try {
        const bureauChannel = await interaction.client.channels.fetch(after.bureauChannelId);
        const bureauMessage = await bureauChannel.messages.fetch(after.bureauMessageId);
        await bureauMessage.edit({
            embeds: [buildReportEmbed(docId, after, { audience: 'bureau' })],
            components: buildBureauComponents(docId, after.status),
        });
    } catch (err) {
        console.error('[card-report] 外務局側embedの更新に失敗:', err.message);
    }

    // 投稿者DM側のメッセージを更新（類似候補・分類タグは載せない）
    try {
        const dmChannel = await interaction.client.channels.fetch(after.reporterDmChannelId);
        const dmMessage = await dmChannel.messages.fetch(after.reporterDmMessageId);
        await dmMessage.edit({
            embeds: [buildReportEmbed(docId, after, { audience: 'reporter' })],
            components: buildReporterComponents(docId, after.status),
        });
    } catch (err) {
        console.error('[card-report] 投稿者DM側embedの更新に失敗:', err.message);
    }

    // Sheetsへのwrite-through
    if (after.sheetRow) {
        try {
            await updateSheetRow(after.sheetRow, after, STATUS_LABEL);
        } catch (err) {
            console.error('[card-report] Sheets更新失敗:', err);
        }
    }

    await interaction.editReply('✅ 修正を反映しました。' + (auth.isBureau ? '' : 'ご協力ありがとうございます！'));
}

const STATUS_BY_ACTION = {
    receive: 'received',
    contact: 'contacted',
    land: 'landed',
};

const HISTORY_ACTION_LABEL = {
    created: '📥 作成',
    status_change: '🔄 ステータス変更',
    correction: '📝 投稿者による訂正',
    bureau_correction: '📝 外務局による訂正',
    reminder_sent: '⏰ リマインド送信',
};

/** 履歴に表示する項目名 */
const FIELD_LABEL = {
    companyName: '会社名',
    department: '部署',
    personName: '氏名',
    title: '役職',
    contact: '連絡先',
    eventName: 'イベント名',
    interest: '相手が興味を持っていたこと',
    memo: 'ひとことメモ',
    industryTag: '業種',
    categoryTags: '分類タグ',
};

/** 値の同一判定（配列・null/空文字を考慮） */
function isSameValue(a, b) {
    const norm = v => Array.isArray(v) ? JSON.stringify(v) : (v === '' || v == null ? null : v);
    return norm(a) === norm(b);
}

/** 履歴用に値を短い文字列へ整形する */
function formatHistoryValue(v, max = 80) {
    let text;
    if (Array.isArray(v)) text = v.length ? v.join(', ') : '(なし)';
    else if (v === null || v === undefined || v === '') text = '(なし)';
    else text = String(v);
    text = text.replace(/\s*\n\s*/g, ' ');
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/**
 * 1件の変更履歴エントリを表示用のテキストに整形する。
 * 訂正の場合は「項目: 変更前 → 変更後」を行ごとに付ける。
 */
function formatHistoryEntry(entry) {
    const ts = entry.timestamp?.toDate ? entry.timestamp.toDate() : entry.timestamp;
    const when = ts ? `<t:${Math.floor(ts.getTime() / 1000)}:f>` : '(日時不明)';
    const actor = entry.actorId === 'system' ? 'システム' : `<@${entry.actorId}>`;
    const label = HISTORY_ACTION_LABEL[entry.action] ?? entry.action;

    let detail = '';
    let diffLines = [];
    if (entry.action === 'status_change' && entry.before && entry.after) {
        const from = STATUS_LABEL[entry.before.status] ?? entry.before.status;
        const to = STATUS_LABEL[entry.after.status] ?? entry.after.status;
        detail = `（${from} → ${to}）`;
    } else if ((entry.action === 'correction' || entry.action === 'bureau_correction') && entry.after) {
        const before = entry.before ?? {};
        diffLines = Object.keys(entry.after)
            // 旧形式の履歴（未変更項目も含む）では、変化のない項目を除外する
            .filter(k => !isSameValue(before[k] ?? null, entry.after[k] ?? null))
            .map(k => `　• **${FIELD_LABEL[k] ?? k}**: ${formatHistoryValue(before[k])} → ${formatHistoryValue(entry.after[k])}`);
    }

    return [`${label}${detail} — ${actor} — ${when}`, ...diffLines].join('\n');
}

/**
 * 名刺報告のボタン（ステータス更新 cr_status_* / 変更履歴 cr_history_ / 訂正 cr_fix_）を処理する。
 * @param {import('discord.js').ButtonInteraction} interaction
 * @param {import('firebase-admin').firestore.Firestore} db
 * @returns {Promise<boolean>} このハンドラで処理した場合true
 */
async function handleCardReportButton(interaction, db) {
    const { customId } = interaction;

    // 訂正ボタン → 訂正項目の選択メッセージを出す（DM: 投稿者のみ・「受取」の間だけ / チャンネル: 外務局のみ）
    if (customId.startsWith('cr_fix_')) {
        const docId = customId.slice('cr_fix_'.length);
        const auth = await authorizeFix(interaction, db, docId);
        if (!auth.ok) {
            await interaction.reply({ content: auth.message, flags: MessageFlags.Ephemeral });
            return true;
        }
        await interaction.reply(buildFixPicker(docId, auth.isBureau));
        return true;
    }

    // 訂正項目の選択 → 現在値入りの訂正モーダルを表示
    if (customId.startsWith('cr_fixsec_')) {
        const rest = customId.slice('cr_fixsec_'.length); // 例: "note_<docId>"
        const sepIdx = rest.indexOf('_');
        const section = rest.slice(0, sepIdx);
        const docId = rest.slice(sepIdx + 1);

        if (!FIX_SECTIONS[section]) {
            await interaction.reply({ content: '❌ 不明な訂正項目です。', flags: MessageFlags.Ephemeral });
            return true;
        }
        const auth = await authorizeFix(interaction, db, docId);
        if (!auth.ok) {
            await interaction.reply({ content: auth.message, flags: MessageFlags.Ephemeral });
            return true;
        }
        if (FIX_SECTIONS[section].bureauOnly && !auth.isBureau) {
            await interaction.reply({ content: '❌ この項目は外務局のみ訂正できます。', flags: MessageFlags.Ephemeral });
            return true;
        }
        await interaction.showModal(buildFixModal(section, docId, auth.data));
        return true;
    }

    // 変更履歴ボタン
    if (customId.startsWith('cr_history_')) {
        const docId = customId.slice('cr_history_'.length);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const historySnap = await db
            .collection(CARD_REPORTS_COLLECTION)
            .doc(docId)
            .collection('history')
            .orderBy('timestamp', 'asc')
            .get();

        if (historySnap.empty) {
            await interaction.editReply('変更履歴がありません。');
            return true;
        }

        const lines = historySnap.docs.map(d => formatHistoryEntry(d.data()));
        // Embedの説明文は4096文字まで。超える場合は古い履歴から省いて新しいものを優先表示する
        let omitted = 0;
        while (lines.length > 1 && lines.join('\n').length > 3900) {
            lines.shift();
            omitted++;
        }
        const description = (omitted ? `…古い履歴 ${omitted} 件を省略\n` : '') + lines.join('\n');
        const embed = new EmbedBuilder()
            .setTitle('🕘 変更履歴')
            .setDescription(description.slice(0, 4096))
            .setFooter({ text: `ID: ${docId}` })
            .setColor(0x5865f2);

        await interaction.editReply({ embeds: [embed] });
        return true;
    }

    // ステータス更新ボタン（受取 / 連絡 / 着地）
    if (customId.startsWith('cr_status_')) {
        const rest = customId.slice('cr_status_'.length); // 例: "receive_<docId>"
        const [actionKey, ...docIdParts] = rest.split('_');
        const docId = docIdParts.join('_');
        const newStatus = STATUS_BY_ACTION[actionKey];

        if (!newStatus) {
            await interaction.reply({ content: '❌ 不明な操作です。', flags: MessageFlags.Ephemeral });
            return true;
        }

        const bureauRoleId = process.env.BUREAU_ROLE_ID;
        if (bureauRoleId && !interaction.member?.roles?.cache?.has(bureauRoleId)) {
            await interaction.reply({ content: '❌ このボタンを操作する権限がありません。', flags: MessageFlags.Ephemeral });
            return true;
        }

        await interaction.deferUpdate();

        const docRef = db.collection(CARD_REPORTS_COLLECTION).doc(docId);
        const snap = await docRef.get();
        if (!snap.exists) {
            await interaction.followUp({ content: '❌ 対象の案件が見つかりませんでした。', flags: MessageFlags.Ephemeral });
            return true;
        }

        const before = normalizeTimestamps(snap.data());
        const now = new Date();

        await docRef.update({ status: newStatus, statusUpdatedAt: now });
        await addHistory(db, docId, {
            actorId: interaction.user.id,
            action: 'status_change',
            before: { status: before.status },
            after: { status: newStatus },
        });

        const after = { ...before, status: newStatus, statusUpdatedAt: now };

        // 外務局チャンネル側のメッセージを更新（このボタンが貼られているメッセージそのもの）
        await interaction.editReply({
            embeds: [buildReportEmbed(docId, after, { audience: 'bureau' })],
            components: buildBureauComponents(docId, newStatus),
        });

        // 投稿者DM側のメッセージも同期。「受取」から進んだら訂正ボタンを外す。
        try {
            const dmChannel = await interaction.client.channels.fetch(after.reporterDmChannelId);
            const dmMessage = await dmChannel.messages.fetch(after.reporterDmMessageId);
            await dmMessage.edit({
                content: `📌 状態が「${STATUS_LABEL[newStatus]}」に更新されました。`,
                embeds: [buildReportEmbed(docId, after, { audience: 'reporter' })],
                components: buildReporterComponents(docId, newStatus),
            });
        } catch (err) {
            console.error('[card-report] 投稿者DMの更新に失敗:', err.message);
        }

        // Sheetsへのwrite-through
        if (after.sheetRow) {
            try {
                await updateSheetRow(after.sheetRow, after, STATUS_LABEL);
            } catch (err) {
                console.error('[card-report] Sheets更新失敗:', err);
            }
        }

        return true;
    }

    return false;
}

module.exports = {
    handleCardReportCommand,
    handleCardReportModal,
    handleCardReportButton,
    handleCardFixModal,
    addHistory,
    normalizeTimestamps,
    buildReportEmbed,
    buildStatusButtons,
    buildBureauComponents,
    buildReporterComponents,
    CARD_REPORTS_COLLECTION,
    STATUS_LABEL,
};
