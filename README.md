# live-chat-agent

LiveKit ベースのオンラインミーティング AI エージェントです。Gemini Live API / OpenAI Realtime API と低遅延で音声会話でき、画面共有の読み取りと Cloudflare R2 への録画（MP4）・録音（OGG）に対応します。

## 構成

- **管理画面 (`ADMIN_PORT=8080`, Tailscale 限定)**:
  - 会議室の作成・匿名参加 URL 発行・AI 参加/退出・ミュート・テキスト指示・録画/録音（R2）制御
- **匿名参加画面 (`PUBLIC_PORT=8081`, Cloudflare Tunnel `ai-meet.reta.dev` 公開)**:
  - URL（`/r/<ランダムID>`）を知っている人がアカウント不要で参加し、マイク・カメラ・画面共有を利用可能
  - バーチャル背景（`@livekit/track-processors`、デフォルト: 背景ぼかし / なし / プリセット / ローカル画像）に対応
  - **プライバシー設計（意図的な fail-closed）**: 背景エフェクト選択中にプロセッサの読み込み・初期化が失敗した場合は、ぼかし前の映像が意図せず映るのを防ぐため生カメラへ自動フォールバックせずカメラ OFF のままエラー表示とし、必要に応じてユーザーが明示的に「背景: なし」を選択して開始する仕様としています
- **AI Agent (`src/livekit/agentSession.ts`)**:
  - `@livekit/rtc-node` でルームへ直接参加（ブラウザ・PulseAudio 不要）
  - `gemini`: Gemini Live API（16kHz in / 24kHz out + 画面共有 JPEG フレーム送信）
  - `openai`: OpenAI Realtime API（24kHz in / 24kHz out）
- **録画・録音 (`src/livekit/recordingService.ts`)**:
  - LiveKit Egress (`startRoomCompositeEgress`) で Cloudflare R2 へ MP4 / OGG を直接出力

## ローカル実行

```bash
cp .env.example .env
# LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET / GEMINI_API_KEY を設定
npm install
npm run dev
```
