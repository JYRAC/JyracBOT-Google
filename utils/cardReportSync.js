'use strict';

const stream = require('stream');
const { google } = require('googleapis');

let authClient = null;

/**
 * Drive/Sheets用の専用アカウント(Workspace内部アプリ・refresh_token)のOAuthクライアントを取得する（シングルトン）。
 */
function getGoogleAuth() {
    if (!authClient) {
        authClient = new google.auth.OAuth2(
            process.env.GOOGLE_OAUTH_CLIENT_ID,
            process.env.GOOGLE_OAUTH_CLIENT_SECRET
        );
        authClient.setCredentials({ refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN });
    }
    return authClient;
}

const SHEET_TAB = process.env.GOOGLE_SHEET_TAB || 'card_reports';
const COLUMN_COUNT = 19; // A〜S列

let resolvedTabTitle = null;

/**
 * スプレッドシートの実際のタブ名を取得して返す（初回のみAPI呼び出し、以降はキャッシュ）。
 * 前後の空白・改行を無視して SHEET_TAB と一致するタブを探す。
 * 見つからない場合は、BOTが見ているタブ一覧をエラーに含めて投げる（別ファイル指定などの切り分け用）。
 */
async function getTabTitle() {
    if (resolvedTabTitle) return resolvedTabTitle;

    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const spreadsheetId = process.env.GOOGLE_SHEET_ID;
    const res = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'properties.title,sheets.properties.title',
    });

    const titles = (res.data.sheets ?? []).map(s => s.properties.title);
    const found = titles.find(t => t.trim() === SHEET_TAB);
    if (!found) {
        throw new Error(
            `タブ「${SHEET_TAB}」が見つかりません。BOTが見ているスプレッドシート: ` +
            `「${res.data.properties.title}」(ID: ${spreadsheetId}) / タブ一覧: ${JSON.stringify(titles)}`
        );
    }
    resolvedTabTitle = found;
    return found;
}

/** タブ名をA1表記用にクォートする（シングルクォートは2つに重ねる） */
function quoteTab(title) {
    return `'${title.replace(/'/g, "''")}'`;
}

/**
 * Discordの添付ファイルをGoogle Drive（共有ドライブ配下のフォルダ）へアップロードする。
 * @param {{url: string, name: string, contentType: string|null, buffer?: Buffer}[]} attachments
 *   bufferがあればそれを使い、無ければurlから取得する
 * @returns {Promise<string[]>} アップロード後のwebViewLink配列（添付と同じ順序）
 */
async function uploadImagesToDrive(attachments) {
    const drive = google.drive({ version: 'v3', auth: getGoogleAuth() });
    const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;

    const links = [];
    for (const attachment of attachments) {
        let buffer = attachment.buffer;
        if (!buffer) {
            const res = await fetch(attachment.url);
            if (!res.ok) throw new Error(`添付画像の取得に失敗しました: ${attachment.name}`);
            buffer = Buffer.from(await res.arrayBuffer());
        }

        const file = await drive.files.create({
            requestBody: {
                name: attachment.name,
                parents: [folderId],
            },
            media: {
                mimeType: attachment.contentType || 'application/octet-stream',
                body: stream.Readable.from(buffer),
            },
            fields: 'id, webViewLink',
            supportsAllDrives: true, // 共有ドライブ配下のため必須
        });
        links.push(file.data.webViewLink);
    }
    return links;
}

/**
 * card_reportsデータをSheetの1行分（A〜S列、19列固定）の値配列に変換する。
 * @param {object} data Firestoreのcard_reportsドキュメントデータ
 * @param {{received:string, contacted:string, landed:string}} statusLabel
 */
/**
 * JS DateとFirestore Timestampの両方を安全にISO文字列へ変換する。
 */
function toIsoString(value) {
    if (!value) return '';
    if (typeof value.toDate === 'function') return value.toDate().toISOString();
    if (value instanceof Date) return value.toISOString();
    return '';
}

function toRowValues(data, statusLabel) {
    const bureauLink = (data.bureauChannelId && data.bureauMessageId)
        ? `https://discord.com/channels/${process.env.BUREAU_GUILD_ID}/${data.bureauChannelId}/${data.bureauMessageId}`
        : '';
    const dmLink = (data.reporterDmChannelId && data.reporterDmMessageId)
        ? `https://discord.com/channels/@me/${data.reporterDmChannelId}/${data.reporterDmMessageId}`
        : '';

    return [
        toIsoString(data.createdAt),
        data.reporterId ?? '',
        data.reporterDisplayName ?? '',
        data.eventName ?? '',
        data.interest ?? '',
        data.memo ?? '',
        (data.imageUrls ?? []).join('\n'),
        data.companyName ?? '',
        data.department ?? '',
        data.personName ?? '',
        data.title ?? '',
        data.contact ?? '',
        (data.similarCandidates ?? []).map(c => `${c.companyName ?? ''}(${c.note ?? ''})`).join(' / '),
        data.industryTag ?? '',
        (data.categoryTags ?? []).join(', '),
        statusLabel[data.status] ?? data.status ?? '',
        toIsoString(data.statusUpdatedAt),
        bureauLink,
        dmLink,
    ];
}

/**
 * 新規1行をSheetへ追加し、割り当てられた行番号を返す。
 * @returns {Promise<number>} 1始まりの行番号
 */
async function appendSheetRow(data, statusLabel) {
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const tab = quoteTab(await getTabTitle());
    const res = await sheets.spreadsheets.values.append({
        spreadsheetId: process.env.GOOGLE_SHEET_ID,
        range: `${tab}!A1`,
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: [toRowValues(data, statusLabel)] },
    });

    const match = res.data.updates.updatedRange.match(/!A(\d+)/);
    const row = match ? Number(match[1]) : null;
    if (!row) throw new Error('Sheetsの行番号を取得できませんでした: ' + res.data.updates.updatedRange);
    return row;
}

/**
 * 既存行をピンポイントで上書きする（ステータス更新・訂正時に使用。ステップ5/6から呼び出す想定）。
 * @param {number} rowNumber 1始まりの行番号（FirestoreのsheetRow）
 */
async function updateSheetRow(rowNumber, data, statusLabel) {
    const sheets = google.sheets({ version: 'v4', auth: getGoogleAuth() });
    const tab = quoteTab(await getTabTitle());
    const lastCol = String.fromCharCode('A'.charCodeAt(0) + COLUMN_COUNT - 1); // 'S'
    await sheets.spreadsheets.values.update({
        spreadsheetId: process.env.GOOGLE_SHEET_ID,
        range: `${tab}!A${rowNumber}:${lastCol}${rowNumber}`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: [toRowValues(data, statusLabel)] },
    });
}

module.exports = { uploadImagesToDrive, appendSheetRow, updateSheetRow };
