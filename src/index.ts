import { loadRuntimeEnv } from './geminiSecret.js';
import { serve } from '@hono/node-server';
import { dispose } from '@livekit/rtc-node';
import { loadConfig } from './config.js';
import { KubernetesLeaseLeaderElection } from './leaderElection.js';
import { RoomManager } from './roomManager.js';
import { createAdminApp, createPublicApp } from './server.js';

const config = loadConfig(await loadRuntimeEnv());
const rooms = new RoomManager(config);
const leaderElection = new KubernetesLeaseLeaderElection({
  ...config.leaderElection,
  onLoseLeadership: async () => {
    await rooms.stopAll();
  },
});

const recordingPoll = setInterval(() => {
  if (!leaderElection.isLeader()) return;
  const term = leaderElection.term;
  void rooms.reconcileRecordings(() => leaderElection.isLeader() && leaderElection.term === term);
}, 3000);
recordingPoll.unref();

const adminApp = createAdminApp(config, rooms, leaderElection, process.env.RECORDING_RECOVERY_TOKEN);
const publicApp = createPublicApp(rooms, leaderElection);

const adminServer = serve({
  fetch: adminApp.fetch,
  port: config.adminPort,
  hostname: '0.0.0.0',
});

const publicServer = serve({
  fetch: publicApp.fetch,
  port: config.publicPort,
  hostname: config.publicHost,
});

console.log(
  `[live-chat-agent] Admin on http://0.0.0.0:${config.adminPort}, Public on http://${config.publicHost}:${config.publicPort} (publicBaseUrl=${config.publicBaseUrl}, livekit=${rooms.isLiveKitConfigured()}, r2=${rooms.isRecordingConfigured()}, leaderElection=${config.leaderElection.enabled}, identity=${leaderElection.identity})`,
);

if (config.leaderElection.enabled) {
  leaderElection.start().catch((err) => {
    console.error('[live-chat-agent] Leader election failed to start:', err);
    process.exit(1);
  });
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(recordingPoll);
  console.log(`[live-chat-agent] Received ${signal}, shutting down...`);
  const unresolved = await rooms.shutdown((signal) => leaderElection.stop(signal));
  adminServer.close();
  publicServer.close();
  await dispose().catch(() => {});
  process.exit(unresolved.length ? 1 : 0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
