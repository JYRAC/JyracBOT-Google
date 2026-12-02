'use strict';

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

// メール下書きに出してはいけない語（安全網）。本文にヒットしたら投稿を止める。
const NG_WORDS = ['控除', '損金', '確約', '寄付金控除', '認定NPO'];

/**
 * Gemini generateContent を直接REST呼び出しする薄いラッパー。
 * @param {{contents: object[], systemInstruction?: object, responseSchema?: object}} params
 * @returns {Promise<any>} JSONモード時はパース済みオブジェクト、それ以外は生テキスト
 */
async function callGemini({ contents, systemInstruction, responseSchema }) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY が設定されていません');

    const body = {
        contents,
        ...(systemInstruction ? { systemInstruction } : {}),
        generationConfig: responseSchema
            ? { responseMimeType: 'application/json', responseSchema }
            : {},
    };

    const res = await fetch(`${GEMINI_ENDPOINT}?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Gemini API error (${res.status}): ${errText}`);
    }

    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.map(p => p.text).join('') ?? '';
    return responseSchema ? JSON.parse(text) : text;
}

/**
 * 添付画像URLを取得してbase64化する。
 */
async function fetchAsBase64(attachment) {
    let buffer = attachment.buffer; // ダウンロード済みならそれを使う
    if (!buffer) {
        const res = await fetch(attachment.url);
        if (!res.ok) throw new Error(`画像の取得に失敗しました: ${attachment.name}`);
        buffer = Buffer.from(await res.arrayBuffer());
    }
    return { mimeType: attachment.contentType || 'image/jpeg', data: buffer.toString('base64') };
}

const CARD_INFO_SCHEMA = {
    type: 'object',
    properties: {
        companyName: { type: 'string', nullable: true },
        department: { type: 'string', nullable: true },
        personName: { type: 'string', nullable: true },
        title: { type: 'string', nullable: true },
        contact: { type: 'string', nullable: true },
        industryTag: { type: 'string', nullable: true },
        categoryTags: { type: 'array', items: { type: 'string', enum: ['協賛', '連携', '助成金'] } },
    },
    required: ['companyName', 'department', 'personName', 'title', 'contact', 'industryTag', 'categoryTags'],
};

/**
 * 名刺画像からOCR構造化 + 業種/連携分類タグ付けを行う（1回のGemini呼び出しにまとめる）。
 * @param {{url: string, name: string, contentType: string|null}[]} attachments
 * @param {{eventName: string|null, interest: string|null, memo: string|null}} context
 */
async function extractCardInfo(attachments, context) {
    const imageParts = await Promise.all(attachments.map(fetchAsBase64));

    const prompt = [
        '以下は名刺の画像です。写っている情報から会社名・部署・氏名・役職・連絡先（電話番号やメールアドレス）を読み取ってください。',
        '読み取れない項目はnullにしてください（推測で埋めないこと）。',
        'また、会社名や文脈から業種を1つ推定してください（例: 製造業、IT、教育、自治体 など）。',
        '投稿者からの補足情報も踏まえ、この接点が「協賛」「連携」「助成金」のどれに繋がりそうかを0〜複数個タグ付けしてください。',
        '',
        `イベント名: ${context.eventName ?? '(なし)'}`,
        `相手の興味: ${context.interest ?? '(なし)'}`,
        `投稿者のメモ: ${context.memo ?? '(なし)'}`,
    ].join('\n');

    return callGemini({
        contents: [{ role: 'user', parts: [{ text: prompt }, ...imageParts.map(p => ({ inlineData: p }))] }],
        responseSchema: CARD_INFO_SCHEMA,
    });
}

/**
 * 文字列を正規化する（全角半角統一・空白除去・小文字化）。
 */
function normalize(str) {
    if (!str) return '';
    return str.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/**
 * Firestoreの既存案件から、会社名/氏名が似ている候補を軽く絞り込む（Gemini呼び出し前の事前フィルタ）。
 * @param {import('firebase-admin').firestore.Firestore} db
 * @param {string} excludeDocId 自分自身を除外するためのドキュメントID
 * @param {{companyName: string|null, personName: string|null}} info
 */
async function prefilterCandidates(db, excludeDocId, info) {
    if (!info.companyName && !info.personName) return [];

    const normCompany = normalize(info.companyName);
    const normPerson = normalize(info.personName);

    const snap = await db.collection('card_reports').limit(300).get();
    const candidates = [];
    for (const doc of snap.docs) {
        if (doc.id === excludeDocId) continue;
        const d = doc.data();
        const dCompany = normalize(d.companyName);
        const dPerson = normalize(d.personName);
        const companyHit = normCompany && dCompany && (dCompany.includes(normCompany) || normCompany.includes(dCompany));
        const personHit = normPerson && dPerson && dPerson === normPerson;
        if (companyHit || personHit) {
            candidates.push({ docId: doc.id, companyName: d.companyName, personName: d.personName, createdAt: d.createdAt });
        }
        if (candidates.length >= 5) break;
    }
    return candidates;
}

const DUP_CHECK_SCHEMA = {
    type: 'object',
    properties: {
        matches: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    index: { type: 'integer' },
                    note: { type: 'string' },
                },
                required: ['index', 'note'],
            },
        },
    },
    required: ['matches'],
};

/**
 * 事前フィルタの候補について、Geminiに最終判定（本当に同一か）を依頼する。
 * 候補が0件ならGeminiを呼ばずに空配列を返す。
 */
async function checkDuplicates(db, excludeDocId, info) {
    const candidates = await prefilterCandidates(db, excludeDocId, info);
    if (candidates.length === 0) return [];

    const prompt = [
        '新しい名刺情報と、過去の登録候補のリストがあります。本当に同一の会社・同一の人物と思われるものだけを選び、',
        '該当するインデックスと一言コメント（なぜ同一と判断したか）を返してください。同一のものがなければ matches を空配列にしてください。',
        '',
        `新しい名刺: 会社名=${info.companyName ?? '(不明)'} / 氏名=${info.personName ?? '(不明)'}`,
        '過去の候補:',
        ...candidates.map((c, i) => `${i}: 会社名=${c.companyName ?? '(不明)'} / 氏名=${c.personName ?? '(不明)'}`),
    ].join('\n');

    try {
        const result = await callGemini({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            responseSchema: DUP_CHECK_SCHEMA,
        });
        return (result.matches ?? [])
            .filter(m => candidates[m.index])
            .map(m => ({ docId: candidates[m.index].docId, companyName: candidates[m.index].companyName, note: m.note }));
    } catch (err) {
        console.error('[card-report] 重複チェックのGemini呼び出し失敗:', err);
        return [];
    }
}

const EMAIL_FILL_SCHEMA = {
    type: 'object',
    properties: {
        interestPhrase: { type: 'string' },
        linkSentences: { type: 'string' },
    },
    required: ['interestPhrase', 'linkSentences'],
};

const EMAIL_SYSTEM_INSTRUCTION = {
    parts: [{
        text: [
            'あなたはNPO法人JYRACの外務局向けに、初回連絡メールの空欄を埋めるアシスタントです。以下の2項目だけを出力してください。',
            '',
            '1. interestPhrase: 「先日の〜で、報告者が相手と話した内容」を表す名詞句（例:「学生向けの防災教育プログラム」）。',
            '   直後に「について伺ったと聞き、ご連絡いたしました。」が続くので、「について」は含めず、句点も付けない。',
            '   「相手の興味」「投稿者のメモ」にある内容だけを使い、書かれていない事実を作らない。どちらも(不明)なら空文字にする。',
            '',
            '2. linkSentences: JYRACと相手がつながりそうな内容を1〜2文で。分類タグ（協賛／連携／助成金）に応じた内容にする。',
            '   例: 協賛なら「活動へのご支援のかたちについて、ご相談できればと考えております。」',
            '   タグが無い・複数ある場合は、無理に絞らず「ご関心に合わせた協力のかたちを、ご相談できればと考えております。」程度に留める。',
            '',
            '厳守事項:',
            '・金額や契約条件を「決定事項」として書かない。曖昧な言い回しに留める。',
            '・「寄付金控除」「損金算入」などの税務用語は一切使用しない。JYRACは認定NPO法人ではないため。',
            '・丁寧なビジネス日本語にする。',
        ].join('\n'),
    }],
};

/** 役職・部署など、値がある項目だけを空白でつなぐ */
function joinParts(parts) {
    return parts.filter(Boolean).join(' ');
}

/**
 * 初回連絡メールの下書きを生成する。
 * 定型部分はコードで固定し、〔報告者のひとこと〕と〔つながりそうな内容〕だけGeminiに埋めてもらう。
 * 読み取れなかった項目は〔会社名〕のように空欄のまま残し、送信前に人が気づけるようにする。
 * 〔担当者名〕は送信者が決まるまで不明のため、常に空欄のまま出す。
 * @returns {Promise<{subject: string, body: string, ngWordHit: boolean}>}
 */
async function draftIntroEmail(info) {
    const prompt = [
        `相手の会社名: ${info.companyName ?? '(不明)'}`,
        `イベント名: ${info.eventName ?? '(不明)'}`,
        `分類タグ: ${info.categoryTags?.length ? info.categoryTags.join('・') : '(なし)'}`,
        `相手の興味: ${info.interest ?? '(不明)'}`,
        `投稿者のメモ: ${info.memo ?? '(不明)'}`,
    ].join('\n');

    // 「相手の興味」「メモ」がどちらも未入力なら、「〜について伺ったと聞き…」の一文ごと省く
    const hasInterestInput = Boolean(info.interest?.trim() || info.memo?.trim());
    let interestPhrase = hasInterestInput ? '〔報告者のひとこと／相手が関心を持っていた内容〕' : '';
    let linkSentences = '〔つながりそうな内容：協賛／連携／助成金に応じて1〜2文〕';
    try {
        const filled = await callGemini({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            systemInstruction: EMAIL_SYSTEM_INSTRUCTION,
            responseSchema: EMAIL_FILL_SCHEMA,
        });
        if (hasInterestInput && filled.interestPhrase?.trim()) interestPhrase = filled.interestPhrase.trim();
        if (filled.linkSentences?.trim()) linkSentences = filled.linkSentences.trim();
    } catch (err) {
        // AIの穴埋めに失敗しても、定型部分だけは出して人が手で埋められるようにする
        console.error('[card-report] メール穴埋めのGemini呼び出し失敗:', err);
    }

    // イベント名が未入力なら「先日は」「先日のご挨拶のお礼」にする
    const eventName = info.eventName?.trim() || null;
    const reporter = info.reporterName ?? '〔報告者名〕';
    const staff = '〔担当者名〕';
    const affiliation = joinParts([info.department, info.title]);
    const addressee = `${joinParts([affiliation, info.personName ?? '〔氏名〕'])}様`;

    const subject = `${eventName ? `${eventName}でのご挨拶のお礼` : '先日のご挨拶のお礼'}（日本若者防災復興協会 JYRAC）`;
    const body = [
        info.companyName ?? '〔会社名〕',
        addressee,
        '',
        '突然のご連絡失礼いたします。',
        `特定非営利活動法人 日本若者防災復興協会（JYRAC）外務局の${staff}と申します。`,
        '',
        `${eventName ? `先日の${eventName}では` : '先日は'}、当会の${reporter}がご挨拶させていただき、ありがとうございました。`,
        ...(interestPhrase ? [`${interestPhrase}について伺ったと聞き、ご連絡いたしました。`] : []),
        '',
        'JYRACは、若者が主体となって防災・復興に取り組むNPO法人です。',
        linkSentences,
        '',
        'よろしければ、30分ほどオンラインでお話しする機会をいただけないでしょうか。',
        'ご都合のよい日時をいくつかお知らせいただけましたら、こちらで調整いたします。',
        '',
        `なお、${reporter}の名刺に記載のメールアドレスは現在使用できないため、今後のご連絡は本メールアドレス宛にお願いいたします。`,
        '',
        '特定非営利活動法人 日本若者防災復興協会（JYRAC）',
        `外務局 ${staff}`,
        'Mail：jy.rac.gaimu@gmail.com',
    ].join('\n');

    const ngWordHit = NG_WORDS.some(w => body.includes(w));
    return { subject, body, ngWordHit };
}

module.exports = { extractCardInfo, checkDuplicates, draftIntroEmail, NG_WORDS };
