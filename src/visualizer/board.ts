export type DeviationStatus = 'on_track' | 'slightly_off' | 'off_track';
export type TopicStatus = 'active' | 'done' | 'offtrack';

export interface TranscriptEntry {
  speaker: string;
  text: string;
  at: string;
}

type StoredTranscriptEntry = TranscriptEntry & { speakerKey: string };

export interface TopicItem {
  id: string;
  title: string;
  summary: string;
  status: TopicStatus;
  speakers: string[];
}

export interface BoardSnapshot {
  version: number;
  topic: string;
  goal: string;
  deviation: {
    status: DeviationStatus;
    reason: string;
    hint: string;
  };
  topics: TopicItem[];
  decisions: string[];
  questions: string[];
  unresolved: string[];
  transcript: TranscriptEntry[];
  active: boolean;
  pending: boolean;
  closed: boolean;
  error?: string;
  updatedAt: string;
}

export interface BoardAnalysis {
  topic?: string;
  goal?: string;
  deviation?: {
    status?: DeviationStatus;
    reason?: string;
    hint?: string;
  };
  topics?: Array<Partial<TopicItem>>;
  decisions?: string[];
  questions?: string[];
  unresolved?: string[];
}

type Listener = (snapshot: BoardSnapshot) => void;

const MAX_TRANSCRIPT_ENTRIES = 200;
const MAX_LIST_ITEMS = 12;
const MAX_TOPICS = 24;
const MAX_TEXT = 700;
const MAX_SPEAKER = 80;
const MAX_TRANSCRIPT_TEXT = 1200;

function cleanText(value: unknown, max = MAX_TEXT): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function cleanMultiline(value: unknown, max = MAX_TRANSCRIPT_TEXT): string {
  return typeof value === 'string' ? value.replace(/\r/g, '').trim().slice(0, max) : '';
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const text = cleanText(item, 300);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= MAX_LIST_ITEMS) break;
  }
  return result;
}

function cleanSpeakers(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(v => cleanText(v, MAX_SPEAKER)).filter(Boolean))].slice(0, 8);
}

function topicStatus(value: unknown): TopicStatus {
  return value === 'done' || value === 'offtrack' ? value : 'active';
}

export class BoardAnalysisError extends Error {
  constructor(message = 'Invalid board analysis.') {
    super(message);
  }
}

export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new BoardAnalysisError();
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    throw new BoardAnalysisError();
  }
}

export function validateBoardAnalysis(value: unknown): BoardAnalysis {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BoardAnalysisError();
  const input = value as Record<string, unknown>;
  const deviationInput = input.deviation && typeof input.deviation === 'object' && !Array.isArray(input.deviation)
    ? input.deviation as Record<string, unknown>
    : {};
  const status = deviationInput.status;
  const topics = Array.isArray(input.topics) ? input.topics.flatMap((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const raw = item as Record<string, unknown>;
    const title = cleanText(raw.title, 160);
    if (!title) return [];
    return [{
      id: cleanText(raw.id, 80) || `topic-${index + 1}`,
      title,
      summary: cleanText(raw.summary, 500),
      status: topicStatus(raw.status),
      speakers: cleanSpeakers(raw.speakers),
    }];
  }).slice(0, MAX_TOPICS) : [];

  return {
    topic: cleanText(input.topic, 240) || undefined,
    goal: cleanText(input.goal, 500) || undefined,
    deviation: input.deviation === undefined ? undefined : {
      status: status === 'slightly_off' || status === 'off_track' ? status : 'on_track',
      reason: cleanText(deviationInput.reason, 400),
      hint: cleanText(deviationInput.hint, 400),
    },
    topics: Array.isArray(input.topics) ? topics : undefined,
    decisions: Array.isArray(input.decisions) ? cleanList(input.decisions) : undefined,
    questions: Array.isArray(input.questions) ? cleanList(input.questions) : undefined,
    unresolved: Array.isArray(input.unresolved) ? cleanList(input.unresolved) : undefined,
  };
}

export class ConversationBoard {
  private version = 0;
  private topic = '';
  private topicManuallyEdited = false;
  private goal = '';
  private goalManuallyEdited = false;
  private deviation: BoardSnapshot['deviation'] = { status: 'on_track', reason: '', hint: '' };
  private topics: TopicItem[] = [];
  private decisions: string[] = [];
  private questions: string[] = [];
  private unresolved: string[] = [];
  private transcriptEntries: StoredTranscriptEntry[] = [];
  private active = false;
  private pending = false;
  private closed = false;
  private error: string | undefined;
  private updatedAt = new Date().toISOString();
  private readonly listeners = new Set<Listener>();

  snapshot(): BoardSnapshot {
    return {
      version: this.version,
      topic: this.topic,
      goal: this.goal,
      deviation: { ...this.deviation },
      topics: this.topics.map(t => ({ ...t, speakers: [...t.speakers] })),
      decisions: [...this.decisions],
      questions: [...this.questions],
      unresolved: [...this.unresolved],
      transcript: this.transcriptEntries.map(({ speakerKey: _speakerKey, ...entry }) => entry),
      active: this.active,
      pending: this.pending,
      closed: this.closed,
      error: this.error,
      updatedAt: this.updatedAt,
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.active = false;
    this.pending = false;
    this.closed = true;
    this.version += 1;
    this.updatedAt = new Date().toISOString();
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
    this.listeners.clear();
  }

  private changed(): void {
    this.version += 1;
    this.updatedAt = new Date().toISOString();
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  setActive(active: boolean): void {
    if (this.closed || this.active === active) return;
    this.active = active;
    this.changed();
  }

  setPending(pending: boolean): void {
    if (this.closed || this.pending === pending) return;
    this.pending = pending;
    this.changed();
  }

  setError(message?: string): void {
    if (this.closed) return;
    const next = message ? cleanText(message, 180) : undefined;
    if (this.error === next) return;
    this.error = next;
    this.changed();
  }

  setTopic(topic: string): void {
    if (this.closed) return;
    const next = cleanText(topic, 240);
    if (!next || (this.topicManuallyEdited && next === this.topic)) return;
    this.topic = next;
    this.topicManuallyEdited = true;
    this.changed();
  }

  setGoal(goal: string): void {
    if (this.closed) return;
    const next = cleanText(goal, 500);
    if (!next || (this.goalManuallyEdited && next === this.goal)) return;
    this.goal = next;
    this.goalManuallyEdited = true;
    this.changed();
  }

  addTranscript(
    speaker: string,
    text: string,
    at = new Date().toISOString(),
    speakerKey = cleanText(speaker, MAX_SPEAKER) || '参加者',
  ): boolean {
    if (this.closed) return false;
    const cleanSpeaker = cleanText(speaker, MAX_SPEAKER) || '参加者';
    const cleanSpeakerKey = cleanText(speakerKey, MAX_SPEAKER) || cleanSpeaker;
    const clean = cleanMultiline(text);
    if (!clean) return false;
    const last = this.transcriptEntries[this.transcriptEntries.length - 1];
    if (last?.speakerKey === cleanSpeakerKey && last.text === clean) return false;
    this.transcriptEntries.push({ speaker: cleanSpeaker, text: clean, at, speakerKey: cleanSpeakerKey });
    if (this.transcriptEntries.length > MAX_TRANSCRIPT_ENTRIES) {
      this.transcriptEntries.splice(0, this.transcriptEntries.length - MAX_TRANSCRIPT_ENTRIES);
    }
    this.changed();
    return true;
  }

  applyAnalysis(raw: unknown): void {
    if (this.closed) return;
    const analysis = validateBoardAnalysis(raw);
    if (!this.topicManuallyEdited && analysis.topic) this.topic = analysis.topic;
    if (!this.goalManuallyEdited && analysis.goal) this.goal = analysis.goal;
    if (analysis.deviation) {
      this.deviation = {
        status: analysis.deviation.status ?? 'on_track',
        reason: analysis.deviation.reason ?? '',
        hint: analysis.deviation.hint ?? '',
      };
    }
    if (analysis.topics) {
      this.topics = analysis.topics.map(t => ({
        id: t.id ?? '',
        title: t.title ?? '',
        summary: t.summary ?? '',
        status: t.status ?? 'active',
        speakers: t.speakers ?? [],
      }));
    }
    if (analysis.decisions) this.decisions = analysis.decisions;
    if (analysis.questions) this.questions = analysis.questions;
    if (analysis.unresolved) this.unresolved = analysis.unresolved;
    this.error = undefined;
    this.changed();
  }

  recentTranscript(limit = 40): TranscriptEntry[] {
    return this.transcriptEntries.slice(-limit).map(({ speakerKey: _speakerKey, ...entry }) => entry);
  }
}
