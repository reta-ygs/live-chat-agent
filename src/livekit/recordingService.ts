import { randomUUID } from 'node:crypto';
import { RecordingAttempt } from './recordingAttempt.js';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  EgressClient,
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptionsPreset,
  S3Upload,
} from 'livekit-server-sdk';
import type { Readable } from 'node:stream';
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

export interface StoredRecording {
  key: string;
  name: string;
  size: number;
  lastModified: string;
  kind: 'video' | 'audio' | 'other';
}

export interface RecordingObjectStream {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  contentLength?: number;
  contentRange?: string;
  statusCode: 200 | 206;
}

export class RecordingService {
  private readonly config: AppConfig;
  private readonly client: EgressClient | null;
  private readonly regional: boolean = false;
  private readonly commandClient: EgressClient | null;
  private readonly s3: S3Client | null;

  constructor(config: AppConfig) {
    this.config = config;
    if (config.livekitUrl && config.livekitApiKey && config.livekitApiSecret) {
      const httpUrl = config.livekitUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
      this.regional = new URL(httpUrl).hostname.endsWith('.livekit.cloud');
      this.client = new EgressClient(httpUrl, config.livekitApiKey, config.livekitApiSecret, {
        failover: this.regional,
      });
      this.commandClient = new EgressClient(httpUrl, config.livekitApiKey, config.livekitApiSecret, { failover: false });
    } else {
      this.client = null;
      this.commandClient = null;
    }

    if (config.r2) {
      this.s3 = new S3Client({
        region: 'auto',
        endpoint: `https://${config.r2.accountId}.r2.cloudflarestorage.com`,
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.r2.accessKeyId,
          secretAccessKey: config.r2.secretAccessKey,
        },
      });
    } else {
      this.s3 = null;
    }
  }

  isConfigured(): boolean {
    return Boolean(this.client && this.config.r2);
  }

  isStorageConfigured(): boolean {
    return Boolean(this.s3 && this.config.r2);
  }

  private assertAllowedKey(key: string): string {
    if (!this.config.r2) {
      throw new Error('R2 storage is not configured.');
    }
    const prefix = `${this.config.r2.prefix}/`;
    if (!key || !key.startsWith(prefix) || key.includes('..')) {
      throw new Error('Invalid recording key.');
    }
    return key;
  }

  startRecording(roomName: string, format: RecordingFormat, history: Map<string, string>): RecordingAttempt {
    if (!this.client || !this.commandClient || !this.config.r2) {
      throw new Error(
        'Recording requires LIVEKIT_* and R2_ACCOUNT_ID/R2_BUCKET/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY.',
      );
    }

    const r2 = this.config.r2;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ext = format === 'ogg' ? 'ogg' : 'mp4';
    const attemptId = randomUUID();
    const filepath = `${r2.prefix}/${roomName}/${timestamp}-${attemptId}.${ext}`;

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

    const started = this.commandClient.startRoomCompositeEgress(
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

    const prefix = `r2://${r2.bucket}/`;
    return new RecordingAttempt(this.client, this.commandClient, roomName, filepath, attemptId, started, {
      format,
      filepath: prefix + filepath,
    }, this.regional, history);
  }

  async isSaved(key: string): Promise<boolean> {
    if (!this.s3 || !this.config.r2) return false;
    const result = await this.s3.send(
      new HeadObjectCommand({ Bucket: this.config.r2.bucket, Key: this.assertAllowedKey(key) }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    return (result.ContentLength ?? 0) > 0;
  }

  async listStoredRecordings(): Promise<StoredRecording[]> {
    if (!this.s3 || !this.config.r2) {
      return [];
    }
    const prefix = `${this.config.r2.prefix}/`;
    const res = await this.s3.send(
      new ListObjectsV2Command({
        Bucket: this.config.r2.bucket,
        Prefix: prefix,
        MaxKeys: 200,
      }),
    );

    const items = (res.Contents ?? [])
      .filter((obj) => Boolean(obj.Key) && (obj.Size ?? 0) > 0)
      .map((obj): StoredRecording => {
        const key = obj.Key!;
        const lower = key.toLowerCase();
        const kind = lower.endsWith('.mp4') || lower.endsWith('.webm')
          ? 'video'
          : lower.endsWith('.ogg') || lower.endsWith('.m4a') || lower.endsWith('.wav')
            ? 'audio'
            : 'other';
        return {
          key,
          name: key.slice(prefix.length),
          size: obj.Size ?? 0,
          lastModified: (obj.LastModified ?? new Date(0)).toISOString(),
          kind,
        };
      })
      .sort((a, b) => b.lastModified.localeCompare(a.lastModified));

    return items;
  }

  async getRecordingObject(key: string, range?: string): Promise<RecordingObjectStream> {
    if (!this.s3 || !this.config.r2) {
      throw new Error('R2 storage is not configured.');
    }
    const safeKey = this.assertAllowedKey(key);
    const res = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.config.r2.bucket,
        Key: safeKey,
        Range: range || undefined,
      }),
    );

    if (!res.Body) {
      throw new Error('Recording object body is empty.');
    }

    const webStream =
      typeof (res.Body as { transformToWebStream?: () => ReadableStream<Uint8Array> })
        .transformToWebStream === 'function'
        ? (res.Body as { transformToWebStream: () => ReadableStream<Uint8Array> }).transformToWebStream()
        : nodeReadableToWebStream(res.Body as Readable);

    const lower = safeKey.toLowerCase();
    const fallbackType = lower.endsWith('.mp4')
      ? 'video/mp4'
      : lower.endsWith('.ogg')
        ? 'audio/ogg'
        : 'application/octet-stream';

    return {
      body: webStream,
      contentType: res.ContentType || fallbackType,
      contentLength: res.ContentLength,
      contentRange: res.ContentRange,
      statusCode: res.ContentRange ? 206 : 200,
    };
  }

  async deleteStoredRecording(key: string): Promise<void> {
    if (!this.s3 || !this.config.r2) {
      throw new Error('R2 storage is not configured.');
    }
    const safeKey = this.assertAllowedKey(key);
    await this.s3.send(
      new DeleteObjectCommand({
        Bucket: this.config.r2.bucket,
        Key: safeKey,
      }),
    );
  }
}

function nodeReadableToWebStream(readable: Readable): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      readable.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
      readable.on('end', () => controller.close());
      readable.on('error', (err) => controller.error(err));
    },
    cancel() {
      readable.destroy();
    },
  });
}
