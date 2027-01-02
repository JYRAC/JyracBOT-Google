# JyracBOT-Google（`jyrac-google`）運用・保守マニュアル

日本若者防災復興協会（JYRAC）のDiscordサーバー群で稼働する、**Google Workspace 連携 ＆ 外務局・名刺取次管理専門のDiscord Bot（`jyrac-google`）** のリポジトリです。

旧 `JyracBOT`を役割別に4分割（`JyracBOT-Core` / `jyrac-quake` / `jyrac-game` / `jyrac-google`）したうちの1つであり、不要な他機能コードを含まない単一責務構成になっています。

本ドキュメントは、**引き継ぎを受けた開発者・情報部・外務局の運用担当者が「仕組みの理解」「部署・役職ロールの追加」「AIプロンプトやスプレッドシート列の変更」「安全な再デプロイ」を行えるよう**まとめた保守マニュアルです。

---

## 目次

1. [システム概要（2つの主要機能）](#1-システム概要2つの主要機能)
2. [全体アーキテクチャ・ゼロトラスト起動フロー](#2-全体アーキテクチャゼロトラスト起動フロー)
3. [フォルダ・全ファイル構成一覧](#3-フォルダ全ファイル構成一覧)
4. [機能①：Google Workspace ⇔ Discord アカウント・ロール自動連携](#4-機能google-workspace--discord-アカウントロール自動連携)
5. [機能②：名刺取次報告（`/card-report`）・Gemini AI・Drive/Sheets同期・リマインド](#5-機能名刺取次報告card-reportgemini-aidrivesheets同期リマインド)
6. [Firestore コレクション ＆ Googleスプレッドシート列仕様](#6-firestore-コレクション--googleスプレッドシート列仕様)
7. [環境変数・OpenBaoシークレット・GitHub設定一覧](#7-環境変数openbaoシークレットgithub設定一覧)
8. [【逆引き】やりたいこと別・修正＆運用ガイド](#8-逆引きやりたいこと別修正運用ガイド)
9. [CI/CD・死活監視（Watchdog）・自動更新（Renovate）](#9-cicd死活監視watchdog自動更新renovate)
10. [【重要】コード解析で判明した注意点・改善ポイント](#10-重要コード解析で判明した注意点改善ポイント)

---

## 1. システム概要（2つの主要機能）

本Botは以下の **2つの機能** を受け持っています。

| 機能 | 起動トリガー | 概要 |
| :--- | :--- | :--- |
| **① Google Workspace アカウント＆ロール連携**<br/>(`utils/googleLink.js`) | Cloudflare Worker への**外向き WebSocket 常駐接続** | GAS が発行・署名した「付与書（Grant）」を検証し、Google Workspace のメールアドレス・所属ML・役職に対応する Discord ロール（基本2種＋部署16種＋役職37種）を自動付与・更新します。 |
| **② 名刺取次報告＆外務局CRM連携**<br/>(`commands/cardReport.js` 他) | Bot DM 限定スラッシュコマンド **`/card-report`** ＆ `/health` 連動スケジューラ | 名刺写真を送るだけで、**Google Drive 保存 → Gemini AI による名刺OCR＆分類 → 過去名刺との重複チェック → 外務局CHへの進捗ボタン付き投稿 → 初回お礼メール下書き生成（NGワード検査付）→ Googleスプレッドシート自動記録 → 3営業日後リマインド＆週次集計** までを一気通貫で自動化します。 |

---

## 2. 全体アーキテクチャ・ゼロトラスト起動フロー

`JyracBOT-Core` と共通のゼロトラスト基盤（**Render + NetBird + OpenBao + Discord Secretless Broker**）上で動作します。Botコンテナ自身は本物のDiscord Botトークンも署名秘密鍵も保持しません。

### システム連携・起動フロー図

```mermaid
flowchart TB
    subgraph GHA["GitHub Actions (deploy-secrets.yml)"]
        Deploy["1回使い切りの NB_SETUP_KEY /<br/>OPENBAO_WRAPPED_TOKEN と<br/>Broker資格情報 (sdc1...) をRenderへ注入"]
    end

    subgraph Render["Render Docker コンテナ (jyrac-google)"]
        Entry["entrypoint.sh + netbird-up.sh<br/>(NetBird SOCKS5 127.0.0.1:1080)"]
        NBTCP["nbtcp (127.0.0.1:443)<br/>TLSパススルー中継"]
        Proxy["OpenBao Agent #1 (127.0.0.1:8200)<br/>Transit署名プロキシ"]
        Agent["OpenBao Agent #2 (agent.hcl)<br/>KVから5種の秘密環境変数を注入"]
        Node["node index.js<br/>(Express /health + Discord.js)"]
    end

    subgraph Internal["NetBird 閉域網"]
        Bao["OpenBao Server<br/>(KV v2 + Transit Ed25519)"]
        Broker["Discord Secretless Broker<br/>(本物のBotトークンを保持)"]
    end

    subgraph External["外部クラウドサービス"]
        Worker["Cloudflare Worker<br/>(wss://discord-verify.../ws)"]
        Gemini["Google Gemini API<br/>(OCR・重複判定・メール下書き)"]
        GWS["Google Drive / Sheets API<br/>(共有ドライブ & 台帳シート)"]
        Fire[("Firebase Firestore")]
    end

    Deploy --> Entry
    Entry --> Bao
    Entry --> NBTCP --> Broker
    Agent --> Node
    Node -->|"REST / Gateway"| NBTCP
    Node -->|"外向き WebSocket"| Worker
    Node -->|"チャレンジ署名依頼"| Proxy --> Bao
    Node --> Gemini
    Node --> GWS
    Node --> Fire
```

> [!IMPORTANT]
> **Renderの管理画面から「Manual Deploy」や「Restart」を直接実行しないでください！**
> `NB_SETUP_KEY` と `OPENBAO_WRAPPED_TOKEN` は**1回使い切り**のため、Render単体で再起動すると `unwrap failed` で起動に失敗します。再起動・再デプロイは必ず **GitHub Actions の `Deploy jyrac-google secrets`** から実行してください。

---

## 3. フォルダ・全ファイル構成一覧

本リポジトリは分離後のクリーン構成のため、**全ファイルが現役で使用されています**。

```text
JyracBOT-Google-main/
├── index.js                         # メイン処理（Firebase初期化・Discord接続・/health・自己監視・イベント振り分け）
├── commands.js                      # スラッシュコマンド定義（DM限定の /card-report）
├── package.json                     # 依存パッケージ（discord.js, express, firebase-admin, googleapis, dotenv）
├── Dockerfile                       # マルチステージビルド（Go製 nbtcp + NetBird + OpenBao + Node.js 22）
├── render.yaml                      # Render Blueprint（autoDeploy: false、環境変数一覧の宣言）
├── renovate.json                    # Renovate 設定（Dockerfile / npm / OpenBao / NetBird の自動更新PR作成）
├── .dockerignore                    # Dockerビルド除外設定
│
├── commands/
│   └── cardReport.js                # /card-report 本体・9段階進捗処理・ステータス変更・訂正モーダル・変更履歴表示
│
├── interactions/
│   └── handlers.js                  # ボタン（cr_*）とモーダル（card_report_modal / card_fix_modal_*）のルーティング
│
├── utils/
│   ├── googleLink.js                # Google Workspace連携（Worker WebSocket接続・GAS付与書RS256検証・全55ロール付与）
│   ├── gemini.js                    # Gemini REST呼び出し（名刺OCR・2段階重複チェック・NGワード検査付きメール下書き）
│   ├── cardReportSync.js            # Google Drive 画像アップロード（共有ドライブ対応）＆ Sheets 追記・行上書き
│   ├── cardReportSchedule.js        # /health 連動の定期ジョブ（3営業日目9時の未対応リマインド＆月曜の週次まとめ）
│   └── permissions.js               # 権限判定ヘルパー・サーバー監査ログ送信（sendLog）
│
├── openbao/
│   ├── entrypoint.sh                # コンテナ起動処理（NetBird参加 → Unwrap → nbtcp起動 → OpenBao Agent 2プロセス起動）
│   ├── netbird-up.sh                # Userspace (netstack) モードでの NetBird 接続スクリプト
│   ├── nbtcp.go                     # NetBird SOCKS5 経由で Discord Broker へTLSストリームを中継するGoプログラム
│   ├── agent.hcl                    # OpenBao KV (`kv/secrets/jyrac-google/config`) から5つの秘密を環境変数注入
│   ├── agent-proxy.hcl              # `127.0.0.1:8200` で Transit署名APIプロキシを提供（Worker認証署名用）
│   └── ca.crt                       # OpenBao / Broker 内部通信検証用の公開CA証明書
│
└── .github/workflows/
    ├── deploy-secrets.yml           # 本番デプロイ（一時鍵・Wrapped Token・Broker資格情報を発行しRenderデプロイ）
    ├── watchdog.yml                 # 死活監視（外部cronから起動、/health 異常時に自動再デプロイ）
    ├── verify-update.yml            # Renovate Dockerfile PR のカナリア検証デプロイ＆自動マージ／ロールバック
    └── trivy.yml                    # Dockerイメージの脆弱性スキャン（新規 HIGH/CRITICAL 検出時にDiscord通知）
```

---

## 4. 機能①：Google Workspace ⇔ Discord アカウント・ロール自動連携

実装ファイル：[`utils/googleLink.js`](utils/googleLink.js)

### 仕組みの特徴（外向きWebSocket・ゼロトラスト検証）
1. **外部公開ポート不要**: 連携URLの発行やDiscord OAuthは Cloudflare Worker（既定: `wss://discord-verify.jyrac.stki.org/ws`）側が担い、Botは Worker へ**外向き WebSocket** を張ってジョブ（`link` = 初回連携 / `update` = 所属・役職更新）を受け取ります（30秒ごとに `ping`/`pong` 死活監視、切断時は指数バックオフで自動再接続）。
2. **OpenBao Transit による Worker 認証**: Worker からの `challenge` に対し、ローカルの OpenBao Agent Proxy（`127.0.0.1:8200`）経由で Transit 鍵 `jyrac-bot-link` を使って Ed25519 署名を返します。
3. **GAS 署名「付与書（Grant）」の厳格な暗号検証（`verifyGrant`）**:
   - GAS のサービスアカウント（`GAS_SA_EMAIL` に登録されたメールアドレス）が署名した Google ID トークン（RS256）を Google 公式公開鍵（JWKS）で検証します。
   - `aud` クレームが `grant:<付与書JSONのSHA-256>` と一致すること、発行時刻 `iat` が有効期間内（初回連携: 7日+1時間、ロール更新: 1時間）であることを確認します。
   - `processed_grants/{grant.id}` で冪等性を保証（再送されても二重実行しない）し、`google_links/{discordId}` で **「1 Googleメール ＝ 1 Discordアカウント」** を強制します。
4. **ロール自動付与・切替（`TARGET_GUILD_ID` サーバー）**:
   - `メンバー【連携済み】` ロールを付与し、`メンバー【未連携】` ロールを剥奪します。
   - 付与書の `departments` 配列（`【ML】広報局`、`広報局`、`広報局_局長` 等）を `DEPT_TO_KEY` → `ROLE_IDS`（部署16種＋役職37種）に変換して一括付与します。

---

## 5. 機能②：名刺取次報告（`/card-report`）・Gemini AI・Drive/Sheets同期・リマインド

実装ファイル：[`commands/cardReport.js`](commands/cardReport.js), [`utils/gemini.js`](utils/gemini.js), [`utils/cardReportSync.js`](utils/cardReportSync.js), [`utils/cardReportSchedule.js`](utils/cardReportSchedule.js)

### 処理の流れ（全9ステップのリアルタイム進捗表示）
関連サーバー（`RELATED_GUILD_ID`）に所属するメンバーが **Bot の DM で `/card-report`**（名刺画像を添付）を実行し、モーダル（イベント名・相手の興味・メモ：すべて任意）を送信すると、以下の9ステップが順番に実行されます。

1. **画像取得**: Discord添付画像を1回だけメモリにダウンロードし、以降の全工程で使い回します。
2. **Google Drive 保存**: 共有ドライブ内の指定フォルダ（`GOOGLE_DRIVE_FOLDER_ID`）へアップロード（失敗しても報告自体は止めず続行）。
3. **Gemini AI 名刺OCR・分類**: `gemini-2.5-flash`（既定）で「会社名・部署・氏名・役職・連絡先」を構造化抽出し、「業種」の推定と「分類タグ（`協賛` / `連携` / `助成金`）」の付与を1回のAPI呼び出しで行います。
4. **2段階の重複チェック**: Firestore 既存案件から正規化した会社名・氏名で事前フィルタし、候補がある場合のみ Gemini が同一人物・同一企業かを最終判定します。
5. **Firestore 保存**: 正本データを `card_reports/{docId}` に保存し、サブコレクション `history` に作成履歴を記録します。
6. **外務局チャンネル投稿**: `BUREAU_CHANNEL_ID` に名刺画像・詳細Embed（分類タグ・類似候補・Driveリンク付き）と操作ボタン（`受取` / `連絡` / `着地` / `変更履歴` / `訂正する`）を投稿します。
7. **初回連絡メール下書き生成（NGワード安全網付き）**:
   - 定型テンプレートの空欄部分のみ Gemini で補完し、コピーしやすい通常メッセージとして外務局チャンネルに連投します。
   - **安全網**: JYRACは認定NPO法人ではないため、本文に **`控除` / `損金` / `確約` / `寄付金控除` / `認定NPO`** のいずれかが含まれた場合は投稿を自動中止し、`BUREAU_ROLE_ID` に手動作成を促す警告を出します。
8. **投稿者DMへの控え送信**: 内部情報（分類タグ・類似候補・Driveリンク）を伏せた控えEmbedを投稿者DMに送信します。
9. **Googleスプレッドシート記録**: 指定シート（`GOOGLE_SHEET_ID` / `GOOGLE_SHEET_TAB`）に行を追加し、行番号 `sheetRow` を Firestore に記録します。

### ステータス管理・双方向訂正・自動同期
- **訂正権限のルール**:
  - **投稿者本人（DMから操作）**: ステータスが **🟡 `受取` の間だけ** 名刺情報・メモ・業種を訂正可能（外務局が 🔵 `連絡` や 🟢 `着地` に進めるとDM側の訂正ボタンは自動で消えます）。
  - **外務局メンバー（`BUREAU_ROLE_ID` 保持者）**: どのステータスでも全項目（外務局専用の `分類タグ` を含む）を訂正・ステータス変更可能。
- **3箇所同時更新（Write-through）**: 訂正やステータス変更が行われると、**① Firestore（＋変更差分の `history` 記録） → ② 外務局CHのEmbed → ③ 投稿者DMのEmbed → ④ Googleスプレッドシートの該当行** がすべて自動で上書き同期されます。

### 定期リマインド＆週次まとめ（`/health` 連動スケジューラ）
常駐タイマーではなく、外部 Watchdog 等が `/health` を叩いたタイミングで1日1回判定・実行されます（`utils/cardReportSchedule.js`）。
- **⏰ 3営業日目の未対応リマインド**: 投稿日を0日目として **3営業日目（土日および `HOLIDAYS` 除外）の朝9:00（JST）以降**、ステータスが `受取` のままで外務局メッセージに **`📨` リアクション** が付いていない案件を `REMINDER_CHANNEL_ID` に通知します（1案件につき1回）。
- **📊 月曜日の週次まとめ**: 毎週月曜日の初回 `/health` 受信時に、過去7日間の名刺報告件数・ステータス内訳を `BUREAU_CHANNEL_ID` に投稿します。

---

## 6. Firestore コレクション ＆ Googleスプレッドシート列仕様

### Firestore コレクション一覧

| コレクション名 | ドキュメントID | 用途・主なフィールド |
| :--- | :--- | :--- |
| `google_links` | `{discordId}` | Google Workspace連携済みユーザー台帳（`email`, `discordTag`, `assignedRoleIds`, `departments`, `updatedAt`） |
| `processed_grants` | `{grant.id}` | 処理済みGAS付与書の冪等性管理記録（二重ロール付与防止用） |
| `card_reports` | 自動生成ID | 名刺取次報告の正本データ（OCR結果、ステータス、外務局/DMメッセージID、`sheetRow` 等） |
| `card_reports/{id}/history` | 自動生成ID | 案件ごとの変更履歴サブコレクション（`created`, `status_change`, `correction`, `bureau_correction`, `reminder_sent` と変更前後差分） |
| `scheduler_state` | `card_report` | リマインド・週次まとめの最終実行日記録（`lastReminderDate`, `lastWeeklySummaryDate`） |
| `log_settings` | `{guildId}` | `sendLog()` が参照する監査ログCH設定（※[10章 ① の注意点](#10-重要コード解析で判明した注意点改善ポイント)も参照） |

### Googleスプレッドシート出力列（A〜S列・全19列固定：`utils/cardReportSync.js`）

| 列 | 内容 | 列 | 内容 | 列 | 内容 |
| :-: | :--- | :-: | :--- | :-: | :--- |
| **A** | 作成日時 (ISO8601) | **H** | 会社名 | **O** | 分類タグ（協賛/連携/助成金） |
| **B** | 投稿者 Discord ID | **I** | 部署 | **P** | ステータス（受取/連絡/着地） |
| **C** | 投稿者表示名 | **J** | 氏名 | **Q** | ステータス更新日時 (ISO8601) |
| **D** | イベント名 | **K** | 役職 | **R** | 外務局CHメッセージURL |
| **E** | 相手の興味 | **L** | 連絡先 | **S** | 投稿者DMメッセージURL |
| **F** | メモ | **M** | 類似候補一覧 | | |
| **G** | 名刺画像URL（Drive） | **N** | 業種 | | |

---

## 7. 環境変数・OpenBaoシークレット・GitHub設定一覧

### ① OpenBao KV（`kv/secrets/jyrac-google/config` → `openbao/agent.hcl` が注入）

| OpenBao KV キー名 | 注入される環境変数名 | 必須 | 用途 |
| :--- | :--- | :---: | :--- |
| `firebase_service_account` | `FIREBASE_SERVICE_ACCOUNT` | ✅ | Firebase Admin SDK サービスアカウントJSON文字列 |
| `gemini_api_key` | `GEMINI_API_KEY` | ✅ | Google Gemini API キー（名刺OCR・重複チェック・メール下書き用） |
| `google_oauth_client_id` | `GOOGLE_OAUTH_CLIENT_ID` | ✅ | Google Drive / Sheets 操作用 OAuth クライアントID |
| `google_oauth_client_secret` | `GOOGLE_OAUTH_CLIENT_SECRET` | ✅ | 上記 OAuth クライアントシークレット |
| `google_oauth_refresh_token` | `GOOGLE_OAUTH_REFRESH_TOKEN` | ✅ | Drive・Sheets 権限を持つ専用アカウントのリフレッシュトークン |

### ② Render 環境変数（`render.yaml` および Render Dashboard で設定）

| 環境変数名 | 必須 | 既定値 / 設定方法 | 用途 |
| :--- | :---: | :--- | :--- |
| `NB_SETUP_KEY` | ✅ | GitHub Actions が毎回自動更新 | NetBird 参加用の1回使い捨てキー |
| `OPENBAO_WRAPPED_TOKEN` | ✅ | GitHub Actions が毎回自動更新 | OpenBao 認証用の1回使い捨てラップトークン |
| `DISCORD_TOKEN` | ✅ | GitHub Actions が毎回自動更新 | Discord Broker 用の署名付き資格情報（`sdc1...`） |
| `OPENBAO_NB_ADDR` | ✅ | `render.yaml` で設定済 | NetBird 内の OpenBao アドレス（`https://<IP>:8210`） |
| `BROKER_NB_ADDR` / `BROKER_HOSTNAME` | ✅ | `render.yaml` で設定済 | NetBird 内の Discord Broker アドレスとホスト名 |
| `ADMIN_USER_ID` | 任意 | Render画面で設定 | Bot管理者の Discord ユーザーID |
| `PUBLIC_URL` | 推奨 | Render画面で設定 | 4分ごとの自己 `/health` ping 用URL（未設定時は `RENDER_EXTERNAL_URL`） |
| `TARGET_GUILD_ID` | ✅ | Render画面で設定 | Google Workspace 連携でロールを付与するメインDiscordサーバーID |
| `GAS_SA_EMAIL` | ✅ | Render画面で設定 | 付与書（Grant）の署名者として許可する GAS サービスアカウントメール（カンマ区切り可） |
| `LINK_WS_URL` | 任意 | `wss://discord-verify.jyrac.stki.org/ws` | Google連携用 Cloudflare Worker の WebSocket URL |
| `LINK_BAO_URL` | 任意 | `http://127.0.0.1:8200` | ローカル OpenBao Agent Proxy のURL |
| `RELATED_GUILD_ID` | ✅ | Render画面で設定 | `/card-report` の利用資格（所属確認＆ニックネーム取得）を見るサーバーID |
| `BUREAU_GUILD_ID` | ✅ | Render画面で設定 | 外務局チャンネルがあるサーバーID（シート・リマインドの直リンク生成用） |
| `BUREAU_CHANNEL_ID` | ✅ | Render画面で設定 | 名刺報告・メール下書き・週次まとめの投稿先（外務局チャンネルID） |
| `BUREAU_ROLE_ID` | ✅ | Render画面で設定 | ステータス変更・外務局訂正を許可し、NGワード警告時にメンションする外務局ロールID |
| `REMINDER_CHANNEL_ID` | ✅ | Render画面で設定 | 3営業日経過＆`📨`未リアクション案件のリマインド投稿先チャンネルID |
| `GOOGLE_DRIVE_FOLDER_ID` | ✅ | Render画面で設定 | 名刺画像の保存先 Google Drive（共有ドライブ配下）フォルダID |
| `GOOGLE_SHEET_ID` | ✅ | Render画面で設定 | 名刺台帳スプレッドシートのID |
| `GOOGLE_SHEET_TAB` | 任意 | `card_reports` | 書き込み先シートのタブ名 |
| `GEMINI_MODEL` | 任意 | `gemini-2.5-flash` | 使用する Gemini モデル名 |
| `HOLIDAYS` | 任意 | 空（土日のみ除外） | 3営業日計算から除外する祝日リスト（`YYYY-MM-DD` のカンマ区切り） |
| `REMINDER_THRESHOLD_MINUTES` | テスト用 | 未設定（本番は3営業日後9時） | 設定すると営業日無視で「投稿からN分経過」でリマインド発火（検証後は必ず削除） |
| `REMINDER_CHECK_INTERVAL_MINUTES` | テスト用 | 未設定（本番は1日1回） | 設定すると `/health` 受信時にN分間隔でリマインド判定を再実行（検証後は必ず削除） |

### ③ GitHub Actions Secrets & Variables

> ⚠️ `JyracBOT-Core` とは一部変数名（`NB_GROUP_ID`, `BOT_HEALTH_URL`）が異なるため注意してください。

| 種類 | 名前 | 用途 |
| :--- | :--- | :--- |
| Secret | `NETBIRD_SETUP_KEY_ACTIONS` | GitHub Actions ランナーが閉域網の OpenBao に接続するためのキー |
| Secret | `NETBIRD_API_TOKEN` | コンテナ用の一時 NetBird Setup Key を発行するAPIトークン |
| Secret | `NB_GROUP_ID` | 発行する一時 Setup Key に割り当てる NetBird グループID（※本リポジトリでは **Secrets** に格納） |
| Secret | `RENDER_API_KEY` | Render 環境変数更新・デプロイ発火用APIキー |
| Secret | `RENDER_SERVICE_ID` | `jyrac-google` の Render サービスID |
| Secret | `DISCORD_WEBHOOK_URL` | `trivy.yml` 脆弱性検出通知用の Discord Webhook URL |
| Variable | `BOT_HEALTH_URL` | Watchdog・Canary検証が参照するヘルスチェックURL（例: `https://<service>.onrender.com/health`） |

---

## 8. 【逆引き】やりたいこと別・修正＆運用ガイド

### Q1. 新しい部署（ML）や役職ロールを Google Workspace 連携に追加したい
[`utils/googleLink.js`](utils/googleLink.js) の2箇所を編集します。
1. **`ROLE_IDS`（10〜70行目）**: 英大文字のキー名と、Discordサーバー上のロールIDを追加します。
   - ※Discord側で、**`jyrac-google` Bot自身のロールが付与対象ロールよりも上**に配置されていることを必ず確認してください（下にあると `role.editable === false` となり付与されません）。
2. **`DEPT_TO_KEY`（72〜146行目）**: GAS側から送られてくる部署名・ML名・役職名と、手順1のキー名の対応を追加します。

### Q2. 初回お礼メールの文面・連絡先メアド・NGワードを変更したい
[`utils/gemini.js`](utils/gemini.js) を編集します。
- **禁止ワード（税務用語など）の追加・変更**: 7行目の `NG_WORDS` 配列を編集します。
- **AIへの文章トーン指示**: 189〜208行目の `EMAIL_SYSTEM_INSTRUCTION` を編集します。
- **定型文・署名メールアドレス（`jy.rac.gaimu@gmail.com` 等）の変更**: 255〜277行目の `subject` / `body` テンプレートを編集します。

### Q3. `/card-report` で名刺の裏面など複数枚（最大4枚）を同時添付できるようにしたい
実は [`commands/cardReport.js`](commands/cardReport.js)（146〜151行目）は既に `image2`〜`image4` の読み取りに対応しています。
[`commands.js`](commands.js) の `SlashCommandBuilder`（11行目の直後）に以下の3行を足してデプロイするだけで、最大4枚添付が有効になります。
```js
.addAttachmentOption(o => o.setName('image2').setDescription('名刺の写真2枚目（裏面など・任意）').setRequired(false))
.addAttachmentOption(o => o.setName('image3').setDescription('名刺の写真3枚目（任意）').setRequired(false))
.addAttachmentOption(o => o.setName('image4').setDescription('名刺の写真4枚目（任意）').setRequired(false))
```

### Q4. 祝日を登録して3営業日リマインドの計算から除外したい
- コード修正は不要です。Render ダッシュボードの Environment で `HOLIDAYS` に `2027-01-01,2027-01-11,...` のようにカンマ区切りで日付を設定し、GitHub Actions から再デプロイしてください。

### Q5. OpenBao KV のシークレットキーを追加・削除したい
`openbao/agent.hcl` は `error_on_missing_key = true` になっているため、以下の順序を厳守してください。
- **キー追加時**: ① OpenBao KV (`kv/secrets/jyrac-google/config`) に登録 → ② `openbao/agent.hcl` に追記してデプロイ
- **キー削除時**: ① `openbao/agent.hcl` から削除してデプロイ → ② OpenBao KV から削除

### Q6. Botを手動で再起動・再デプロイしたい
GitHub の **Actions** タブ ＞ **`Deploy jyrac-google secrets`** ＞ **`Run workflow`**（`main`）を実行してください。
（※ `**.md` のみの変更 push では自動デプロイがスキップされる仕様です。）

---

## 9. CI/CD・死活監視（Watchdog）・自動更新（Renovate）

- **`deploy-secrets.yml`**: `main` へのコード push 時または手動実行時に、NetBird一時鍵・OpenBao Wrapped Token（ロール `jyrac-google`）・Discord Broker資格情報（ロール `jyrac-google-cred` / Transit鍵 `discord-broker-cred-jyrac-google`）を発行し、Renderへデプロイします。
- **`watchdog.yml`**: 外部スケジューラ（cron-job.org 等）から数分おきに `workflow_dispatch` で呼び出され、`BOT_HEALTH_URL` が `200` 以外（`000` / `404` / `5xx`）かつ前回デプロイから15分以上経過していれば自動で `deploy-secrets.yml` を発火して復旧させます（同時に `/health` アクセスにより名刺リマインド・週次集計のトリガーと Render 無料プランのスリープ防止も兼ねています）。
- **`verify-update.yml`**: 手動（または定期呼び出し）で起動すると、Renovate が作成した `Dockerfile` 更新PRを検査し、前段カナリア環境（`vaultwarden`）で20時間以上稼働済みのバージョンのみ Render にテストデプロイ → `/health` 4回連続成功で自動 `[skip ci]` マージ、失敗時は即 `main` にロールバックします。
- **`trivy.yml`**: 6時間ごとおよびビルド関連ファイル更新時に Docker イメージをスキャンし、修正版が存在する新規の `HIGH` / `CRITICAL` 脆弱性を Discord に通知します。

---

## 10. 【重要】コード解析で判明した注意点・改善ポイント

今後の運用・改修時に知っておくべき重要なコード上の仕様・注意点が4点あります。

### ① `JYRAC理事` ロールのIDが未設定（空文字）になっている
- **箇所**: [`utils/googleLink.js`](utils/googleLink.js) 33行目
  ```js
  ROLE_JYRAC_RIJI: '', // JYRAC理事（ID未設定）
  ```
- **影響**: GAS 側から `JYRAC理事` が付与書に含まれて送られてきても、ロールIDが空のためスキップされDiscordロールが付与されません。Discord上で該当ロールを作成済みの場合は、この行にロールIDを設定してください。

### ② 監査ログ送信先コレクション名（`log_settings` vs `guild_configs`）の不一致
- **箇所**: [`utils/permissions.js`](utils/permissions.js) 112〜114行目
- **現象**: Google Workspace 初回連携完了時に `sendLog()` が呼ばれますが、本リポジトリの `permissions.js` は旧仕様の **`log_settings/{guildId}`（フィールド `channelId`）** を参照しています。一方、本体 `JyracBOT-Core` の `/log` コマンドは **`guild_configs/{guildId}`（フィールド `logChannelId`）** に保存します。
- **対処法**: サーバーのログチャンネルに Google 連携完了ログを出したい場合は、`utils/permissions.js` 112〜114行目を `db.collection('guild_configs').doc(guild.id)` および `logDoc.data().logChannelId`（または両方対応）に変更してください。

### ③ 名刺重複チェックの事前フィルタが先頭300件（ドキュメントID順）になっている
- **箇所**: [`utils/gemini.js`](utils/gemini.js) 114行目 `db.collection('card_reports').limit(300).get()`
- **現象**: `orderBy` が無いため、Firestore のランダムな自動生成IDの辞書順で最大300件を取得して比較しています。累積の名刺報告数が **300件を超えた時点** から取りこぼしが発生し始めるため、件数が増えてきたら `.orderBy('createdAt', 'desc').limit(500)` 等への変更を推奨します。

### ④ Discord Gateway Intents を変更する際は Broker 側設定も同時変更が必須
- **箇所**: [`index.js`](index.js) 33〜35行目（現在 `GatewayIntentBits.Guilds` のみ）
- **注意**: Discord Secretless Broker 側（`bots.json` の `allowed_intents`）で許可された Intent と完全一致していない場合、Broker が Gateway の `IDENTIFY` を拒否してログインできなくなります。将来メッセージ監視機能などを足して Intent を増やす場合は、必ず Broker 側の設定を先に更新してください。
