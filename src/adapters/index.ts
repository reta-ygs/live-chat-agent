import type { MeetingAdapterKind } from '../config.js';
import { GatherAdapter } from './gatherAdapter.js';
import type { MeetingAdapter } from './types.js';

export function createMeetingAdapter(kind: MeetingAdapterKind): MeetingAdapter {
  switch (kind) {
    case 'gather':
      return new GatherAdapter();
  }
}

export { detectAdapterKind } from './types.js';
export type { MeetingAdapter, MeetingJoinOptions } from './types.js';
