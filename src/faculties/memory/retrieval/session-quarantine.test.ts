import { describe, expect, it, vi } from 'vitest';
import {
  isMemoryQuarantined,
  snapshotSessionQuarantineFilter,
  type MemorySessionQuarantineFilter,
} from './session-quarantine.js';

describe('one look at the retired conversations', () => {
  it('answers from the look it took, and a new look sees what was withdrawn meanwhile', () => {
    const retired = new Set(['talk-old']);
    const live: MemorySessionQuarantineFilter = {
      isSessionRetiredOrQuarantined: vi.fn(sessionId => retired.has(sessionId)),
      getRetiredLogicalSessionIds: vi.fn(() => retired),
    };
    const look = snapshotSessionQuarantineFilter(live);
    retired.add('talk-new');
    const later = snapshotSessionQuarantineFilter(live);
    const inSession = { id: 'by-session', sourceRef: 'test:1', provenance: { sessionId: ' talk-old ' } };
    const byReference = { id: 'by-reference', sourceRef: 'room:extract|session:talk-old|operation:extract' };
    const withdrawnMeanwhile = { id: 'meanwhile', sourceRef: 'talk-new' };

    expect([inSession, byReference, withdrawnMeanwhile].map(memory => isMemoryQuarantined(look, memory)))
      .toEqual([true, true, false]);
    expect(isMemoryQuarantined(later, withdrawnMeanwhile)).toBe(true);
    expect(live.isSessionRetiredOrQuarantined).not.toHaveBeenCalled();
    expect(live.getRetiredLogicalSessionIds).toHaveBeenCalledTimes(2);
  });

  it('keeps asking a filter that cannot list its conversations, and needs no filter at all', () => {
    const live = { isSessionRetiredOrQuarantined: vi.fn(() => true) };

    expect(snapshotSessionQuarantineFilter(live)).toBe(live);
    expect(snapshotSessionQuarantineFilter(null)).toBeNull();
  });
});
