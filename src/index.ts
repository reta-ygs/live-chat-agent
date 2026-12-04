import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { createApp } from './server.js';
import { SessionManager } from './sessionManager.js';

const config = loadConfig();
const sessions = new SessionManager(config);
const app = createApp(config, sessions);

const server = serve({
  fetch: app.fetch,
  port: config.port,
  hostname: '0.0.0.0',
});

console.log(
  `[live-chat-agent] Listening on http://0.0.0.0:${config.port} (defaultProvider=${config.defaultProvider})`,
);

async function shutdown(signal: string): Promise<void> {
  console.log(`[live-chat-agent] Received ${signal}, shutting down...`);
  await sessions.stop();
  server.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
