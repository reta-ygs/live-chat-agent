import { describe, expect, it } from 'vitest';
import { encodeWavPcm16 } from '../src/visualizer/audio.js';
import {
  BoardAnalysisError,
  ConversationBoard,
  extractJsonObject,
  validateBoardAnalysis,
} from '../src/visualizer/board.js';

describe('ConversationBoard', () => {
  it('stores transcript entries and notifies subscribers with snapshots', () => {
    const board = new ConversationBoard();
    const versions: number[] = [];
    const unsubscribe = board.subscribe(snapshot => versions.push(snapshot.version));

    expect(board.addTranscript('田中', '最初の発話')).toBe(true);
    expect(board.addTranscript('田中', '最初の発話')).toBe(false);

    const snapshot = board.snapshot();
    expect(snapshot.transcript).toHaveLength(1);
    expect(snapshot.transcript[0]).toMatchObject({ speaker: '田中', text: '最初の発話' });
    expect(versions).toEqual([1]);
    snapshot.transcript[0].text = 'mutated';
    expect(board.snapshot().transcript[0].text).toBe('最初の発話');
    unsubscribe();
  });

  it('keeps refining an automatically inferred topic until a user edits it', () => {
    const board = new ConversationBoard();
    board.applyAnalysis({ topic: '最初の推定テーマ', decisions: [] });
    expect(board.snapshot().topic).toBe('最初の推定テーマ');
    board.applyAnalysis({ topic: 'より正確な本題', decisions: [] });
    expect(board.snapshot().topic).toBe('より正確な本題');
    board.setTopic('参加者が決めた本題');
    board.applyAnalysis({ topic: 'モデルの別推定', decisions: [] });
    expect(board.snapshot().topic).toBe('参加者が決めた本題');
    board.setGoal('参加者が決めたゴール');
    board.applyAnalysis({ goal: 'モデルの別ゴール', decisions: [] });
    expect(board.snapshot().goal).toBe('参加者が決めたゴール');
  });



  it('keeps manually confirmed values locked and distinguishes same-named speakers by key', () => {
    const board = new ConversationBoard();
    board.applyAnalysis({ topic: '推定された本題', goal: '推定されたゴール' });
    board.setTopic('推定された本題');
    board.setGoal('推定されたゴール');
    board.applyAnalysis({ topic: '上書き後の本題', goal: '上書き後のゴール' });
    expect(board.snapshot().topic).toBe('推定された本題');
    expect(board.snapshot().goal).toBe('推定されたゴール');

    expect(board.addTranscript('Guest', '同意です', undefined, 'guest-1')).toBe(true);
    expect(board.addTranscript('Guest', '同意です', undefined, 'guest-1')).toBe(false);
    expect(board.addTranscript('Guest', '同意です', undefined, 'guest-2')).toBe(true);
    const snapshot = board.snapshot();
    expect(snapshot.transcript).toHaveLength(2);
    expect(snapshot.transcript[0]).not.toHaveProperty('speakerKey');
  });

  it('applies validated analysis while preserving a manually edited topic', () => {
    const board = new ConversationBoard();
    board.setTopic('新機能の設計を決める');
    board.applyAnalysis({
      topic: 'LLM が推定した別題',
      goal: '仕様と実装方針を合意する',
      deviation: { status: 'off_track', reason: '雑談が続いている', hint: '本題の確認に戻りましょう' },
      topics: [
        { id: 't1', title: '設計', summary: 'API 方針を確認', status: 'done', speakers: ['田中'] },
        { title: '雑談', summary: '週末の話', status: 'offtrack', speakers: ['佐藤'] },
      ],
      decisions: ['JSON で更新する'],
      questions: ['誰が実装するか'],
      unresolved: ['コスト確認'],
    });

    const snapshot = board.snapshot();
    expect(snapshot.topic).toBe('新機能の設計を決める');
    expect(snapshot.goal).toBe('仕様と実装方針を合意する');
    expect(snapshot.deviation).toEqual({
      status: 'off_track', reason: '雑談が続いている', hint: '本題の確認に戻りましょう',
    });
    expect(snapshot.topics).toHaveLength(2);
    expect(snapshot.topics[1]).toMatchObject({ title: '雑談', status: 'offtrack' });
    expect(snapshot.decisions).toEqual(['JSON で更新する']);
  });

  it('preserves existing structured sections when model output omits them', () => {
    const board = new ConversationBoard();
    board.applyAnalysis({
      topic: '最初の本題',
      decisions: ['最初の決定'],
      questions: ['最初の論点'],
      unresolved: ['最初の宿題'],
      topics: [{ id: 't1', title: '最初のトピック', summary: '', status: 'active', speakers: [] }],
    });
    board.applyAnalysis({ topic: '更新された本題' });
    const snapshot = board.snapshot();
    expect(snapshot.topic).toBe('更新された本題');
    expect(snapshot.decisions).toEqual(['最初の決定']);
    expect(snapshot.questions).toEqual(['最初の論点']);
    expect(snapshot.unresolved).toEqual(['最初の宿題']);
    expect(snapshot.topics).toHaveLength(1);
  });

  it('sanitizes and caps analysis data instead of trusting model output', () => {
    const analysis = validateBoardAnalysis({
      topic: `  ${'題'.repeat(400)}  `,
      deviation: { status: 'invalid', reason: 'a\n\nb', hint: '<script>alert(1)</script>' },
      topics: [{ title: `<b>${'x'.repeat(300)}</b>`, summary: '  many   spaces ', speakers: ['A', 'A', ''] }],
      decisions: [' one ', 'one', null, 'two'],
    });
    expect(analysis.topic).toHaveLength(240);
    expect(analysis.deviation?.status).toBe('on_track');
    expect(analysis.deviation?.reason).toBe('a b');
    expect(analysis.topics?.[0].summary).toBe('many spaces');
    expect(analysis.topics?.[0].speakers).toEqual(['A']);
    expect(analysis.decisions).toEqual(['one', 'two']);
  });

  it('rejects malformed model output', () => {
    expect(() => validateBoardAnalysis(null)).toThrow(BoardAnalysisError);
    expect(() => extractJsonObject('not json')).toThrow(BoardAnalysisError);
    expect(extractJsonObject('```json\n{"topic":"test"}\n```')).toEqual({ topic: 'test' });
  });

  it('closes active state and clears subscribers', () => {
    const board = new ConversationBoard();
    let calls = 0;
    board.subscribe(() => calls++);
    board.setActive(true);
    board.close();
    board.setActive(true);
    expect(calls).toBe(2);
    expect(board.snapshot().active).toBe(false);
  });
});

describe('encodeWavPcm16', () => {
  it('writes a mono 16-bit PCM WAV header', () => {
    const pcm = Buffer.alloc(320 * 2);
    const wav = encodeWavPcm16(pcm, 16000);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    expect(wav.length).toBe(44 + pcm.length);
  });
});
