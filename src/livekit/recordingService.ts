import {
  EgressClient,
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptionsPreset,
  S3Upload,
} from 'livekit-server-sdk';
import type { AppConfig, RecordingFormat } from '../config.js';

export interface RecordingInfo {
  egressId: string;
  roomName: string;
  format: RecordingFormat;
  filepath: string;
  startedAt: string;
  stoppedAt?: string;
  status: 'recording' | 'stopped';
}

export class RecordingService {
  private readonly config: AppConfig;
  private readonly client: EgressClient | null;

  constructor(config: AppConfig) {
    this.config = config;
    if (config.livekitUrl && config.livekitApiKey && config.livekitApiSecret) {
      const httpUrl = config.livekitUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
      this.client = new EgressClient(httpUrl, config.livekitApiKey, config.livekitApiSecret);
    } else {
      this.client = null;
    }
  }

  isConfigured(): boolean {
    return Boolean(this.client && this.config.r2);
  }

  async startRecording(roomName: string, format: RecordingFormat): Promise<RecordingInfo> {
    if (!this.client || !this.config.r2) {
      throw new Error(
        'Recording requires LIVEKIT_* and R2_ACCOUNT_ID/R2_BUCKET/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY.',
      );
    }

    const r2 = this.config.r2;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ext = format === 'ogg' ? 'ogg' : 'mp4';
    const filepath = `${r2.prefix}/${roomName}/${timestamp}.${ext}`;

    const s3 = new S3Upload({
      accessKey: r2.accessKeyId,
      secret: r2.secretAccessKey,
      bucket: r2.bucket,
      endpoint: `https://${r2.accountId}.r2.cloudflarestorage.com`,
      region: 'auto',
      forcePathStyle: true,
    });

    const output = new EncodedFileOutput({
      fileType: format === 'ogg' ? EncodedFileType.OGG : EncodedFileType.MP4,
      filepath,
      output: {
        case: 's3',
        value: s3,
      },
    });

    const info = await this.client.startRoomCompositeEgress(
      roomName,
      { file: output },
      format === 'ogg'
        ? { audioOnly: true }
        : {
            layout: 'grid',
            audioOnly: false,
            encodingOptions: EncodingOptionsPreset.H264_720P_30,
          },
    );

    return {
      egressId: info.egressId,
      roomName,
      format,
      filepath: `r2://${r2.bucket}/${filepath}`,
      startedAt: new Date().toISOString(),
      status: 'recording',
    };
  }

  async stopRecording(egressId: string): Promise<void> {
    if (!this.client) return;
    await this.client.stopEgress(egressId);
  }
}
