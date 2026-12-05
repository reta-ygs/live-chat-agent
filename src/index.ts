import { serve } from '@hono/node-server';
import { dispose } from '@livekit/rtc-node';
import { loadConfig } from './config.js';
import { RoomManager } from './roomManager.js';
import { createAdminApp, createPublicApp } from './server.js';

const config = loadConfig();
const rooms = new RoomManager(config);

const adminApp = createAdminApp(config, rooms);
const publicApp = createPublicApp(rooms);

const adminServer = serve({
  fetch: adminApp.fetch,
  port: config.adminPort,
  hostname: '0.0.0.0',
});

const publicServer = serve({
  fetch: publicApp.fetch,
  port: config.publicPort,
  hostname: '127.0.0.1',
});

console.log(
  `[live-chat-agent] Admin on http://0.0.0.0:${config.adminPort}, Public on http://127.0.0.1:${config.publicPort} (publicBaseUrl=${config.publicBaseUrl}, livekit=${rooms.isLiveKitConfigured()}, r2=${rooms.isRecordingConfigured()})`,
);

async function shutdown(signal: string): Promise<void> {
  console.log(`[live-chat-agent] Received ${signal}, shutting down...`);
  await rooms.stopAll();
  adminServer.close();
  publicServer.close();
  await dispose().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
