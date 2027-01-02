# live-chat-agent

LiveKit ベースのオンラインミーティング AI エージェントです。
Gemini Live API / OpenAI Realtime API / OpenAI Live API と低遅延で音声会話でき、画面共有の読み取りと Cloudflare R2 への録画（MP4）・録音（OGG）に対応します。

## 構成

- **管理画面 (`ADMIN_PORT=8080`, Tailscale 限定)**:
  - 会議室の作成・匿名参加 URL 発行・AI 参加/退出・ミュート・テキスト指示・録画/録音（R2）制御
- **匿名参加画面 (`PUBLIC_PORT=8081`, Cloudflare Tunnel `ai-meet.reta.dev` 公開)**:
  - URL（`/r/<ランダムID>`）を知っている人がアカウント不要で参加し、マイク・カメラ・画面共有・バーチャル背景（デフォルト: ぼかし）を利用可能
- **AI Agent (`src/livekit/agentSession.ts`)**:
  - `@livekit/rtc-node` でルームへ直接参加（ブラウザ・PulseAudio 不要）
  - `gemini`: Gemini Live API（16kHz in / 24kHz out + 画面共有 JPEG フレーム送信）
  - `openai-live`: GPT-Live-1.2（全二重の音声会話、24kHz 入出力）
  - `openai`: OpenAI Realtime API（24kHz in / 24kHz out）
- **録画・録音 (`src/livekit/recordingService.ts`)**:
  - LiveKit Egress (`startRoomCompositeEgress`) で Cloudflare R2 へ MP4 / OGG を直接出力

## 会議室と AI 参加者

「会議室を作成」で招待 URL を発行し、人間だけで会議や録画を始められます。
「＋ AI を追加」から表示名・モデル・声・役割・追加プロンプトを選ぶと、同じ会議室に複数の AI を呼べます。
退出済みを含めて1室4枠までで、使わなくなった枠は退出後に「一覧から削除」できます。
AI ごとに接続・課金されるため、不要な AI はミュートではなく退出させてください。

「モデル・設定変更」は選んだ AI だけを退出させ、新しいセッションで参加させます。
ミュート状態は維持しますが、会話履歴は引き継ぎません。
接続に失敗したときは設定を確認して再参加してください。
他の参加者の接続・招待 URL・録画には影響しません。

「他の AI の発言を聞く」は AI ごとに既定でオフです。
オンにすると、人間のマイクから発話を検出して400ms以上の間が空いた後、最初に話した他の AI 1人の音声だけをそのモデルにも送信します。
人間の発話から20秒以内、最長12秒で、1秒以上の無音でも打ち切ります。
AI の音声では聞き取りを再開しません。
発話の判定は音量によるため、スピーカーの回り込みや環境音を避けるにはヘッドセットを使ってください。

設定画面でプリセット名を付けて保存すると、別の会議室でもその名前のボタンで直接 AI を呼べます。
保存先は管理画面を開いたブラウザのローカルストレージで、別の端末やブラウザとは同期しません。
プロンプトも保存されるので秘密情報を入力しないでください。
同名での上書きやプリセットの削除は、参加中の AI には反映されません。

管理 API では `POST /api/rooms` にタイトルだけを渡すと AI なしで作成します。
既存クライアント向けに `autoJoinAgent: true` または `provider` 指定時は自動参加し、`autoJoinAgent: false` が優先されます。
AI の追加は `POST /api/rooms/:id/agents`、個別操作は `POST /api/rooms/:id/agents/:agentId/:action` に JSON を送ります。
`action` は `join`・`switch`・`leave`・`remove`・`mute`・`listen`・`vision`・`say` です。

### 会話可視化（無発話）モード

AI のモードで「会話可視化（無発話）」を選ぶと、その AI は音声トラックを publish せず、TTS や音声応答も行いません。
会議音声だけを話者ごとに VAD で区切って文字起こしし、本題・ゴール、時系列のトピックフロー、決定事項、論点、未解決事項、脱線インジケーターと本題へ戻る声かけ例をライブ更新します。
可視化 AI は1室1人までで、標準 API モデル（`gemini` または `openai`）を使います。

ボードは専用ページ `/r/<会議ID>/board` で開けます。
参加者画面 `/r/<会議ID>` の「会話ボード」ボタンから開くサイドパネルにも同じボードが埋め込まれ、どちらも SSE で自動更新されます。
会議中に本題・ゴールを編集したり、「手動更新」で構造化更新を即時実行したりできます。
沈黙中は LLM を呼ばず、新しい発話後にデバウンスして更新します。

使用モデルは環境変数で上書きできます。

- `VISUALIZER_GEMINI_TRANSCRIBE_MODEL` / `VISUALIZER_GEMINI_ANALYSIS_MODEL`（既定: `gemini-2.5-flash`）
- `VISUALIZER_OPENAI_TRANSCRIBE_MODEL`（既定: `gpt-4o-mini-transcribe`）/ `VISUALIZER_OPENAI_ANALYSIS_MODEL`（既定: `gpt-4.1-mini`）
- `VISUALIZER_UPDATE_DEBOUNCE_MS`（既定: `6000`、最小: `1000`）

OpenAI の認証は音声 AI と同じく `OPENAI_API_KEY` または OpenAI Workload Identity Federation を利用でき、WIF では文字起こし・ボード更新のたびに短期トークンを解決します。

## ローカル実行

```bash
cp .env.example .env
# LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET / GEMINI_API_KEY を設定
npm install
npm run dev
```

### Gemini のモデルと認証

管理画面で AI 参加者ごとに Gemini Live 1（既定の `gemini`）と Gemini Live Duplex 1（`gemini-duplex`）を選べます。
通常のモデルは `GEMINI_MODEL` で変更できます。
Duplex は同時発話に対応し、英語に最適化されています。
接続時間に応じて課金され、手動のテキスト指示と割り込み設定には対応しません。

`GEMINI_SECRET_RESOURCE=projects/PROJECT_ID/secrets/SECRET_ID` を設定すると、起動時に Google Application Default Credentials で Secret Manager から最新版を取得します。
Kubernetes では Workload Identity Federation の外部アカウント設定を `GOOGLE_APPLICATION_CREDENTIALS` に指定し、対象シークレットだけに読み取りを許可します。
取得失敗時は起動を中止します。
キーの更新後はプロセスを再起動してください。
ローカルでは `GEMINI_SECRET_RESOURCE` を省略して `GEMINI_API_KEY` を利用できます。

### 深い思考・調査のバックエンドオフロード

`gemini` または `openai` をフロントに選んだ AI では、管理画面の「深い思考・調査をバックエンド LLM へオフロードする」を有効にできます。
フロントの音声モデルは会話を継続し、複雑な推論・比較・調査だけをバックエンドへ非同期で依頼します。
完了結果は会話の切れ目で注入され、話題変更やキャンセル時には古い結果を破棄します。
`openai-live` と `gemini-duplex` では既存どおりこの機能は無効です。

既定値は環境変数で変更でき、管理画面・API・ブラウザプリセットから AI ごとに上書きできます。

- `OFFLOAD_ENABLED`: 既定で有効にするか（既定 `false`）
- `OFFLOAD_PROVIDER`: `auto`（フロントと同じ系統）・`gemini`・`openai`
- `OFFLOAD_GEMINI_MODEL` / `OFFLOAD_OPENAI_MODEL`: バックエンドモデル（既定 `gemini-3.8-flash` / `gpt-6.3-astra`）
- `OFFLOAD_REASONING_EFFORT`: `low`・`medium`・`high`
- `OFFLOAD_WEB_SEARCH`: プロバイダ組み込み Web 検索を使うか（既定 `true`）
- `OFFLOAD_TIMEOUT_MS`: バックエンド応答のタイムアウト（既定 `45000`、最小 `5000`）

バックエンド呼び出しにも各プロバイダの利用料と、有効時は Web 検索料金が発生することがあります。
OpenAI Workload Identity Federation を使う場合、バックエンド呼び出しのたびに短期トークンを再解決します。

### OpenAI Realtime の相槌・割り込み制御

OpenAI Realtime（`openai`）では、既定の「相槌で止めない」プリセットが `semantic_vad`・`eagerness: low`・`interrupt_response: false` で接続します。
短い「うん」「なるほど」ではモデルの発話を止めず、入力 PCM の有声区間が一定時間（既定 800ms）続いたときだけ、アプリ側が `response.cancel` を送って再生待ちの音声も破棄します。発話終了イベントが遅れても、後続の無音や入力途絶は割り込み時間にカウントしません。
管理画面の AI 設定では OpenAI Realtime 選択時に「相槌で止めない」と「標準（即時割り込み）」を AI ごとに切り替えられます（現在の既定プリセットには「（既定）」と表示されます）。
「標準」は従来どおり `server_vad` の発話開始で即時に割り込みます。

既定プリセットと閾値は環境変数でも調整できます。

- `OPENAI_REALTIME_INTERRUPT_PRESET`: `backchannel`（既定）または `immediate`
- `OPENAI_REALTIME_INTERRUPT_MS`: 相槌で止めないプリセットで割り込むまでの持続発話時間（既定 `800`、200〜5000ms）
- `OPENAI_REALTIME_EAGERNESS`: semantic VAD の応答性（`low` 既定、`medium` / `high` / `auto`）

`ALLOW_INTERRUPTION=false` は引き続き自動割り込み全体を無効にします。
手動のテキスト指示を送った場合は、進行中の応答をキャンセルして新しい指示を優先します。

### GPT-Live-1.2 で日本語の会議に参加する

OpenAI の認証を設定すると、管理画面で AI 参加者ごとに「GPT-Live-1.2」を選べます。
ローカルでは `OPENAI_API_KEY` を使用できます。
Kubernetes では固定キーの代わりに [OpenAI Workload Identity Federation](https://developers.openai.com/api/docs/guides/workload-identity-federation/kubernetes) を利用できます。

- `OPENAI_IDENTITY_PROVIDER_ID`: OpenAI に登録した OIDC プロバイダーの ID
- `OPENAI_SERVICE_ACCOUNT_ID`: マッピング先の OpenAI サービスアカウントの ID
- `OPENAI_IDENTITY_TOKEN_FILE`: OpenAI 用の audience で発行した短期 JWT の読み取り専用マウント先

3 項目をすべて指定し、`OPENAI_API_KEY` は設定しないでください。
OpenAI Realtime と GPT-Live は AI が参加するたびにファイルを読み直し、短期アクセストークンを取得します。
交換に失敗した場合は、その参加を中止します。

Gemini の認証も設定済みの場合、既定は Gemini Live 1 のままです。
日本語の声は `harema`（既定）と `shida` から選択できます。
OpenAI Realtime のモデルや音声の設定は引き継ぎません。

雑談とファシリテーターでは `speech_eagerness` を `medium`、アシスタントでは `low` にして発言を待つ時間を長めに取ります。
参加者が話し始めたら人間に譲り、話題が変わったら古い回答を再開しないようモデルに指示します。
既定ではマイク音声が一定の音量で約80ms続くと、アプリも再生待ちの AI 音声を破棄し、音量が下がって約160ms経つまで新着音声を再生しません。
これは再生側の制御で、モデルの生成やバックエンドの処理をキャンセルするものではありません。
環境音やスピーカーの回り込みで誤検知する場合はヘッドセットを試してください。
`ALLOW_INTERRUPTION=false` でアプリ側の検知を無効にできますが、他のプロバイダーの割り込み設定にも影響します。
参加者の音声はミックスして送信します。
AI による画面共有の読み取りと参加後の手動テキスト指示は利用できません。

[音声セッションの料金](https://developers.openai.com/api/docs/models/gpt-live-1.2)は接続時間に応じて発生し、要約などを委譲した場合はバックエンドの `gpt-6-luna` の利用料もかかります。
ミュート中も接続は続くため、使い終わったら管理画面で AI を退出させてください。
