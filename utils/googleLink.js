'use strict';

const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');
const { sendLog } = require('./permissions');

// ==========================================
// 1. Discord ロールID定義（基本2＋部署16＋役職37）
// ==========================================
const ROLE_IDS = {
    UNLINKED: '1555921001865543820', // メンバー【未連携】
    LINKED:   '1555940462840250469', // メンバー【連携済み】

    // --- 所属部署・委員会ロール（16件） ---
    BOUSAI_SUMMIT: '1505395679424548885', // 防災サミット実行委員
    SEIMU:         '1498610696307343370', // 政務調査会
    JIMUKYOKU:     '1498611536313192458', // 事務局
    GAIMU:         '1498612805606178816', // 外務局
    PR:            '1498613056392138773', // 広報局
    JINJI:         '1498613563294482444', // 人事局
    SOUMU:         '1498613794677461003', // 総務部
    KAIKEI:        '1498613918682320896', // 会計部
    HOUMU:         '1498614065835147284', // 法務部
    IT:            '1498614211390214216', // 情報部
    BOUSAI_JIGYO:  '1498614487970746449', // 防災事業本部
    CHIIKI_JIGYO:  '1498614686931746877', // 地域事業本部
    CHIIKI_BOKIN:  '1498614899129975005', // 地域事業本部(募金)
    KOKUSAI_JIGYO: '1498615045804785674', // 国際事業本部
    FUKKOU_JIGYO:  '1572238390135365722', // 復興事業本部
    MWCDRR:        '1572239090043068457', // 模擬防災国連

    // --- 役職ロール（37件） ---
    ROLE_JYRAC_RIJI:          '',                    // JYRAC理事（ID未設定）
    ROLE_KANJI:               '1498329859875803258', // 監事
    ROLE_NSF_KANBU:           '1555223796426997841', // NSF幹部
    ROLE_JYRAC_CHIIKI_DAIHYO: '1554871583347052616', // JYRAC地域代表
    ROLE_JINJI_KYOKUCHO:      '1498104349971185724', // 人事局_局長
    ROLE_JINJI_FUKUKYOKUCHO:  '1498348468308148304', // 人事局_副局長
    ROLE_SEIMU_KAICHO:        '1498331051771039897', // 政務調査会_会長
    ROLE_SEIMU_FUKUKAICHO:    '1498331420144173257', // 政務調査会_副会長
    ROLE_MATSURIGO_JIMUKYOKU: '1554848399080030248', // まつりごトーク事務局長
    ROLE_JIMUKYOKU_KYOKUCHO:  '1498331610192285747', // 事務局_局長
    ROLE_JIMUKYOKU_FUKU:      '1498331720007553054', // 事務局_副局長
    ROLE_GAIMU_KOMON:         '1498333073824284724', // 外務局_顧問
    ROLE_GAIMU_KYOKUCHO:      '1498333329307472004', // 外務局_局長
    ROLE_GAIMU_FUKUKYOKUCHO:  '1498333430671478845', // 外務局_副局長
    ROLE_PR_KYOKUCHO:         '1498333704945143858', // 広報局_局長
    ROLE_PR_FUKUKYOKUCHO:     '1498333807684616333', // 広報局_副局長
    ROLE_SOUMU_BUCHO:         '1498331987113545968', // 総務_部長
    ROLE_SOUMU_FUKUBUCHO:     '1498332202445045800', // 総務_副部長
    ROLE_KAIKEI_BUCHO:        '1498332330320859356', // 会計_部長
    ROLE_KAIKEI_FUKUBUCHO:    '1498332434675273758', // 会計_副部長
    ROLE_HOUMU_BUCHO:         '1498332534696579142', // 法務_部長
    ROLE_HOUMU_FUKUBUCHO:     '1498332633497600041', // 法務_副部長
    ROLE_IT_BUCHO:            '1498332746635018332', // 情報_部長
    ROLE_IT_FUKUBUCHO:        '1498332982488993842', // 情報_副部長
    ROLE_BOUSAI_HONBUCHO:     '1498348723061657651', // 防災事業本部_本部長
    ROLE_BOUSAI_FUKUHONBUCHO: '1498348879635021945', // 防災事業本部_副本部長
    ROLE_SUMMIT_KOMON:        '1503754619418050560', // 防災サミット_顧問
    ROLE_SUMMIT_IINCHO:       '1505396897190514779', // 防災サミット_委員長
    ROLE_FUKKOU_HONBUCHO:     '1498349045696172254', // 復興事業本部_本部長
    ROLE_FUKKOU_FUKUHONBUCHO: '1498349162113138839', // 復興事業本部_副本部長
    ROLE_KOKUSAI_KOMON:       '1498349936914464919', // 国際事業本部_顧問
    ROLE_KOKUSAI_HONBUCHO:    '1498350092338335845', // 国際事業本部_本部長
    ROLE_KOKUSAI_FUKUHONBU:   '1498350271162613900', // 国際事業本部_副本部長
    ROLE_MWCDRR_IINCHO:       '1572366191853309992', // 模擬防災国連_実行委員長
    ROLE_CHIIKI_HONBUCHO:     '1554870763604021385', // 地域事業本部_本部長
    ROLE_CHIIKI_FUKUHONBUCHO: '1554870941916336170', // 地域事業本部_副本部長
    ROLE_BOKIN_SHUNIN:        '1498349649155854488', // 募金事業統括主任
};

const DEPT_TO_KEY = {
    // --- 所属部署・委員会 ---
    '【ML】2026生徒会防災サミット': 'BOUSAI_SUMMIT',
    '2026生徒会防災サミット': 'BOUSAI_SUMMIT',
    '防災サミット実行委員': 'BOUSAI_SUMMIT',
    '【ML】政務調査会': 'SEIMU',
    '政務調査会': 'SEIMU',
    '【ML】事務局': 'JIMUKYOKU',
    '事務局': 'JIMUKYOKU',
    '【ML】外務局': 'GAIMU',
    '外務局': 'GAIMU',
    '【ML】広報局': 'PR',
    '広報局': 'PR',
    '【ML】人事局': 'JINJI',
    '人事局': 'JINJI',
    '【ML】総務部': 'SOUMU',
    '総務部': 'SOUMU',
    '【ML】会計部': 'KAIKEI',
    '会計部': 'KAIKEI',
    '【ML】法務部': 'HOUMU',
    '法務部': 'HOUMU',
    '【ML】情報部': 'IT',
    '情報部': 'IT',
    '【ML】防災事業本部': 'BOUSAI_JIGYO',
    '防災事業本部': 'BOUSAI_JIGYO',
    '【ML】地域事業本部': 'CHIIKI_JIGYO',
    '地域事業本部': 'CHIIKI_JIGYO',
    '【ML】地域事業本部(募金)': 'CHIIKI_BOKIN',
    '地域事業本部(募金)': 'CHIIKI_BOKIN',
    '【ML】国際事業本部': 'KOKUSAI_JIGYO',
    '国際事業本部': 'KOKUSAI_JIGYO',
    '【ML】復興事業本部': 'FUKKOU_JIGYO',
    '復興事業本部': 'FUKKOU_JIGYO',
    '【ML】模擬防災国連': 'MWCDRR',
    '模擬防災国連': 'MWCDRR',

    // --- 役職 ---
    'JYRAC理事': 'ROLE_JYRAC_RIJI',
    '監事': 'ROLE_KANJI',
    'NSF幹部': 'ROLE_NSF_KANBU',
    'JYRAC地域代表': 'ROLE_JYRAC_CHIIKI_DAIHYO',
    '人事局_局長': 'ROLE_JINJI_KYOKUCHO',
    '人事局_副局長': 'ROLE_JINJI_FUKUKYOKUCHO',
    '政務調査会_会長': 'ROLE_SEIMU_KAICHO',
    '政務調査会_副会長': 'ROLE_SEIMU_FUKUKAICHO',
    'まつりごトーク事務局長': 'ROLE_MATSURIGO_JIMUKYOKU',
    '事務局_局長': 'ROLE_JIMUKYOKU_KYOKUCHO',
    '事務局_副局長': 'ROLE_JIMUKYOKU_FUKU',
    '外務局_顧問': 'ROLE_GAIMU_KOMON',
    '外務局_局長': 'ROLE_GAIMU_KYOKUCHO',
    '外務局_副局長': 'ROLE_GAIMU_FUKUKYOKUCHO',
    '広報局_局長': 'ROLE_PR_KYOKUCHO',
    '広報局_副局長': 'ROLE_PR_FUKUKYOKUCHO',
    '総務_部長': 'ROLE_SOUMU_BUCHO',
    '総務_副部長': 'ROLE_SOUMU_FUKUBUCHO',
    '会計_部長': 'ROLE_KAIKEI_BUCHO',
    '会計_副部長': 'ROLE_KAIKEI_FUKUBUCHO',
    '法務_部長': 'ROLE_HOUMU_BUCHO',
    '法務_副部長': 'ROLE_HOUMU_FUKUBUCHO',
    '情報_部長': 'ROLE_IT_BUCHO',
    '情報_副部長': 'ROLE_IT_FUKUBUCHO',
    '防災事業本部_本部長': 'ROLE_BOUSAI_HONBUCHO',
    '防災事業本部_副本部長': 'ROLE_BOUSAI_FUKUHONBUCHO',
    '防災サミット_顧問': 'ROLE_SUMMIT_KOMON',
    '防災サミット_委員長': 'ROLE_SUMMIT_IINCHO',
    '復興事業本部_本部長': 'ROLE_FUKKOU_HONBUCHO',
    '復興事業本部_副本部長': 'ROLE_FUKKOU_FUKUHONBUCHO',
    '国際事業本部_顧問': 'ROLE_KOKUSAI_KOMON',
    '国際事業本部_本部長': 'ROLE_KOKUSAI_HONBUCHO',
    '国際事業本部_副本部長': 'ROLE_KOKUSAI_FUKUHONBU',
    '模擬防災国連_実行委員長': 'ROLE_MWCDRR_IINCHO',
    '地域事業本部_本部長': 'ROLE_CHIIKI_HONBUCHO',
    '地域事業本部_副本部長': 'ROLE_CHIIKI_FUKUHONBUCHO',
    '募金事業統括主任': 'ROLE_BOKIN_SHUNIN',
};


// ==========================================
// 2. Cloudflare Worker との連携（Bot からの外向き WebSocket）
// ==========================================
// Google ↔ Discord の連携の入口（連携リンクの発行、Discord の OAuth）は、Cloudflare Worker に移した。
// Bot は、Worker に WebSocket で接続し（外向きのみ。Bot は、外から受けるものを持たない）、頼まれた仕事だけをする:
//   ・ロールの付与・更新（付与書 = GAS が署名したものを、検証してから）
//   ・本人への DM と、ログチャンネルへの通知
// Worker への認証: Worker が送る challenge を、OpenBao Transit の Ed25519 鍵で署名して返す（鍵は、Bot にも見えない）。

const WS_URL = process.env.LINK_WS_URL || 'wss://discord-verify.jyrac.stki.org/ws';
const BAO_LOCAL = (process.env.LINK_BAO_URL || 'http://127.0.0.1:8200').replace(/\/$/, ''); // OpenBao Agent（api_proxy）
const TRANSIT_KEY = 'jyrac-bot-link';
const WS_SIGN_PREFIX = 'jyrac-link-ws/v1'; // Worker 側（src/botauth.ts）と同じ
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GRANT_ISS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const LINK_GRANT_MAX_AGE_SEC = 7 * 24 * 60 * 60 + 60 * 60; // 連携リンクの有効期限（7日）+ 1時間
const UPDATE_GRANT_MAX_AGE_SEC = 60 * 60; // 連携済みのロール更新は、すぐ処理されるもの

// ---------- OpenBao Transit で署名 ----------
async function transitSign(message) {
    const res = await fetch(`${BAO_LOCAL}/v1/transit/sign/${TRANSIT_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: Buffer.from(message, 'utf8').toString('base64') }),
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`transit sign HTTP ${res.status}`);
    const sig = (await res.json())?.data?.signature;
    const m = /^[a-z]+:(v\d+):/.exec(typeof sig === 'string' ? sig : '');
    if (!m) throw new Error('transit sign: unexpected response');
    return { kid: m[1], sig };
}

// ---------- 付与書の検証（Google の署名 / RS256。exp は見ない。iat で古さを見る）----------
const googleKeys = { map: new Map(), at: 0, tried: 0 };

async function getGoogleKey(kid) {
    const now = Date.now();
    const hit = googleKeys.map.get(kid);
    if (hit && now - googleKeys.at < 3600 * 1000) return hit;
    if (now - googleKeys.tried >= 30 * 1000) {
        googleKeys.tried = now;
        try {
            const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const map = new Map();
            for (const jwk of (await res.json()).keys || []) {
                if (jwk.kty === 'RSA' && jwk.kid) map.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
            }
            if (map.size > 0) { googleKeys.map = map; googleKeys.at = now; }
        } catch (e) {
            console.error('[link-ws] Google の公開鍵の取得に失敗:', e.message);
        }
    }
    const key = googleKeys.map.get(kid);
    if (!key) throw new Error('unknown kid');
    return key;
}

/** 付与書（JSON 文字列）と、その署名（Google ID トークン）を検証して、{ grant, iat } を返す。失敗は throw */
async function verifyGrant(grantStr, sigJwt, maxAgeSec) {
    const allowed = (process.env.GAS_SA_EMAIL || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (allowed.length === 0) throw new Error('GAS_SA_EMAIL is not set');
    if (typeof grantStr !== 'string' || typeof sigJwt !== 'string' || grantStr.length > 8000) throw new Error('bad input');

    const parts = sigJwt.split('.');
    if (parts.length !== 3) throw new Error('malformed');
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (header.alg !== 'RS256' || !header.kid) throw new Error('bad header');
    const key = await getGoogleKey(header.kid);
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw new Error('signature mismatch');

    const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const expectedAud = 'grant:' + crypto.createHash('sha256').update(grantStr, 'utf8').digest('hex');
    const now = Math.floor(Date.now() / 1000);
    if (!GRANT_ISS.has(c.iss)) throw new Error('iss');
    if (c.aud !== expectedAud) throw new Error('aud');
    if (c.email_verified !== true || typeof c.email !== 'string' || !allowed.includes(c.email.toLowerCase())) throw new Error('signer not allowed');
    if (typeof c.iat !== 'number' || c.iat > now + 60 || now - c.iat > maxAgeSec) throw new Error('iat');

    const g = JSON.parse(grantStr);
    if (g.v !== 1 || typeof g.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(g.id)) throw new Error('grant id');
    if (typeof g.email !== 'string' || !g.email.includes('@')) throw new Error('grant email');
    if (!Array.isArray(g.departments) || !g.departments.every(d => typeof d === 'string')) throw new Error('grant departments');
    return { grant: { id: g.id, email: g.email.trim().toLowerCase(), departments: g.departments }, iat: c.iat };
}

// ---------- ロールの付与（従来の処理と同じ）----------
function resolveDeptKeys(departments) {
    const keys = [];
    for (const rawDept of departments) {
        const trimmed = String(rawDept).trim();
        const key = DEPT_TO_KEY[trimmed] || DEPT_TO_KEY[trimmed.replace(/^【ML】/, '')];
        if (key && !keys.includes(key)) keys.push(key);
    }
    return keys;
}

async function applyRoles(guild, member, deptKeys, reason) {
    await guild.roles.fetch().catch(() => {});
    const rolesToAdd = new Set();
    const linkedRole = guild.roles.cache.get(ROLE_IDS.LINKED);
    if (linkedRole && linkedRole.editable) rolesToAdd.add(linkedRole.id);

    const assignedNames = [];
    for (const key of deptKeys) {
        const rId = ROLE_IDS[key];
        if (!rId) continue;
        const role = guild.roles.cache.get(rId);
        if (role && role.editable) {
            rolesToAdd.add(rId);
            assignedNames.push(role.name);
        }
    }
    if (rolesToAdd.size > 0) await member.roles.add([...rolesToAdd], reason);

    const unlinkedRole = guild.roles.cache.get(ROLE_IDS.UNLINKED);
    if (unlinkedRole && unlinkedRole.editable && member.roles.cache.has(unlinkedRole.id)) {
        await member.roles.remove(unlinkedRole.id, reason);
    }
    return { assignedNames, roleIds: [...rolesToAdd] };
}

// ---------- 1 件の仕事 ----------
const fail = (reqId, code, retryable) => ({ type: 'fail', reqId, code, retryable });

async function processJob(client, db, job) {
    const reqId = job.reqId;
    try {
        if (!client.isReady()) return fail(reqId, 'error', true);
        const kind = job.kind;
        const discordId = String(job.discordId || '');
        if ((kind !== 'link' && kind !== 'update') || !/^\d{5,25}$/.test(discordId)) return fail(reqId, 'rejected', false);

        let verified;
        try {
            verified = await verifyGrant(job.grant, job.grantSig, kind === 'link' ? LINK_GRANT_MAX_AGE_SEC : UPDATE_GRANT_MAX_AGE_SEC);
        } catch (e) {
            console.error('[link-ws] 付与書の検証に失敗:', e.message);
            return fail(reqId, 'rejected', false);
        }
        const { grant } = verified;

        // 処理済みの付与書なら、同じ結果を返す（再送されても、二重に処理しない）
        const doneRef = db.collection('processed_grants').doc(grant.id);
        const doneSnap = await doneRef.get();
        if (doneSnap.exists) {
            const d = doneSnap.data();
            if (d.discordId !== discordId) return fail(reqId, 'rejected', false);
            return { type: 'ack', reqId, assigned: d.assigned || [], username: d.username || '', displayName: d.displayName || '' };
        }

        const guild = await client.guilds.fetch(process.env.TARGET_GUILD_ID);
        const member = await guild.members.fetch(discordId).catch(() => null);
        if (!member) return fail(reqId, 'not_in_guild', true);

        const linkRef = db.collection('google_links').doc(discordId);
        if (kind === 'update') {
            // 連携済みの本人であること（Bot 側の記録と、付与書のメールが一致）
            const linkSnap = await linkRef.get();
            if (!linkSnap.exists || linkSnap.data().email !== grant.email) return fail(reqId, 'rejected', false);
        } else {
            // 1 メール = 1 Discord アカウント
            const dup = await db.collection('google_links').where('email', '==', grant.email).get();
            if (dup.docs.some(d => d.id !== discordId)) return fail(reqId, 'rejected', false);
        }

        const reason = kind === 'link' ? `Google Workspace認証連携 (${grant.email})` : `所属組織・役職更新 (${grant.email})`;
        const { assignedNames, roleIds } = await applyRoles(guild, member, resolveDeptKeys(grant.departments), reason);

        await linkRef.set({
            discordId,
            discordTag: member.user.username,
            email: grant.email,
            assignedRoleIds: roleIds,
            departments: assignedNames,
            updatedAt: Date.now(),
        }, { merge: true });
        await doneRef.set({
            kind, discordId, email: grant.email, assigned: assignedNames,
            username: member.user.username, displayName: member.displayName, at: Date.now(),
        });

        if (kind === 'link') {
            // 本人 DM ＆ 監査ログ通知（従来どおり、新規の連携のときだけ）
            await member.send(
                `✅ **Google Workspace と Discord のアカウント連携が完了しました！**\n` +
                `・連携メール: \`${grant.email}\`\n` +
                `・付与ロール: ${assignedNames.length > 0 ? assignedNames.join('、') : 'メンバー【連携済み】'}`
            ).catch(() => {});

            Promise.resolve(sendLog(guild, new EmbedBuilder()
                .setTitle('✅ Google Workspace 認証連携完了')
                .addFields(
                    { name: 'Discordユーザー', value: `${member} (\`${member.user.username}\`)`, inline: true },
                    { name: 'Googleメール', value: grant.email, inline: true },
                    { name: '付与部署・役職ロール', value: assignedNames.length > 0 ? assignedNames.join(', ') : 'なし', inline: false },
                )
                .setColor(0x2ECC71)
                .setTimestamp(), db)).catch(() => {});
        }

        return { type: 'ack', reqId, assigned: assignedNames, username: member.user.username, displayName: member.displayName };
    } catch (err) {
        console.error('[link-ws] 仕事の処理でエラー:', err);
        return fail(reqId, 'error', true);
    }
}

// ---------- Worker への接続（切れたら、つなぎ直す）----------
function startLinkClient(client, db) {
    let ws = null;
    let backoff = 1000;
    let lastPong = Date.now();
    let chain = Promise.resolve(); // 仕事は、1 件ずつ

    const scheduleReconnect = () => {
        const wait = Math.min(60000, backoff) + Math.floor(Math.random() * 1000);
        backoff = Math.min(60000, backoff * 2);
        setTimeout(connect, wait);
    };

    function connect() {
        let sock;
        try {
            sock = new WebSocket(WS_URL);
        } catch (e) {
            console.error('[link-ws] 接続を開始できません:', e.message);
            return scheduleReconnect();
        }
        ws = sock;
        lastPong = Date.now();

        sock.addEventListener('message', (ev) => {
            if (ev.data === 'pong') { lastPong = Date.now(); return; }
            let m;
            try { m = JSON.parse(String(ev.data)); } catch { return; }

            if (m.type === 'challenge' && typeof m.nonce === 'string') {
                transitSign(`${WS_SIGN_PREFIX}\n${m.nonce}`)
                    .then(({ kid, sig }) => sock.send(JSON.stringify({ type: 'auth', kid, sig })))
                    .catch((e) => { console.error('[link-ws] 署名に失敗:', e.message); sock.close(); });
            } else if (m.type === 'ready') {
                backoff = 1000;
                console.log('[link-ws] Worker に接続しました');
            } else if (m.type === 'job' && typeof m.reqId === 'string') {
                chain = chain
                    .then(() => processJob(client, db, m))
                    .then((result) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(result)); })
                    .catch((e) => console.error('[link-ws] 返信に失敗:', e.message));
            }
        });

        sock.addEventListener('close', (ev) => {
            if (ws === sock) ws = null;
            if (ev.code === 4401) console.error('[link-ws] Worker に認証を拒否されました（Transit の公開鍵 BOT_PUBLIC_KEYS を確認）');
            scheduleReconnect();
        });
        sock.addEventListener('error', () => { /* close で処理する */ });
    }

    // 30 秒ごとに ping（Worker は、DO を起こさずに pong を返す）。90 秒返事がなければ、つなぎ直す
    setInterval(() => {
        if (!ws || ws.readyState !== 1) return;
        if (Date.now() - lastPong > 90000) { ws.close(); return; }
        ws.send('ping');
    }, 30000);

    connect();

}

module.exports = { startLinkClient };
