# live-chat-agent

ブラウザ経由のオンラインミーティング（Gather 1.0 等）にオンデマンドで参加し、Gemini Live API や OpenAI Realtime API とリアルタイム音声会話（＋画面共有の読み取り）を行うエージェントです。

## 構成

- **HTTP API / Web UI**: Hono (`src/server.ts`)
- **会議アダプタ (`src/adapters/`)**: Playwright + Chromium + Xvfb（まずは Gather 1.0 ゲスト参加に対応）
- **仮想オーディオ (`src/audio/pulseAudioBridge.ts`)**: PulseAudio 仮想シンク 2 系統（`call_out` / `bot_in` → `bot_mic`）によるエコーレス双方向 PCM ストリーミング
- **AI プロバイダ (`src/providers/`)**:
  - `gemini`: Gemini Live API (`@google/genai`, 16kHz in / 24kHz out + JPEG 画面読み取り)
  - `openai`: OpenAI Realtime API (`ws`, 24kHz in / 24kHz out)

## ローカル実行

```bash
cp .env.example .env
# .env に GEMINI_API_KEY（および任意で OPENAI_API_KEY）を設定
npm install
npm run dev
```

コンテナで動かす場合：

```bash
docker build -t live-chat-agent:dev .
docker run --rm -p 8080:8080 --shm-size=512m --env-file .env live-chat-agent:dev
```

ブラウザで `http://localhost:8080` を開き、ミーティング URL を入力して参加します。

## API

- `GET /healthz`: ヘルスチェック
- `GET /api/config`: 利用可能なプロバイダ・声・モード一覧
- `GET /api/session`: 現在のセッション状態
- `POST /api/session`: 会議に参加
- `DELETE /api/session`: 会議から退出
- `POST /api/session/mute`: `{ "muted": true | false }`
- `POST /api/session/vision`: `{ "enabled": true | false }`
- `POST /api/session/say`: `{ "text": "..." }`
- `GET /api/session/screenshot`: 現在のブラウザ画面（JPEG）
