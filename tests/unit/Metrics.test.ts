import {
  createSessionMetrics,
  getSessionMetrics,
  finalizeSessionMetrics,
  getAggregateStats,
  TurnMetrics,
} from '../../src/utils/Metrics';

describe('Metrics', () => {
  const sid = `test-${Date.now()}`;

  it('creates a session metrics record', () => {
    const m = createSessionMetrics(sid, 'tenant_a');
    expect(m.sessionId).toBe(sid);
    expect(m.tenantId).toBe('tenant_a');
    expect(m.callEndMs).toBe(0);
    expect(m.turns).toHaveLength(0);
  });

  it('retrieves created metrics by sessionId', () => {
    const m = getSessionMetrics(sid);
    expect(m).toBeDefined();
    expect(m!.sessionId).toBe(sid);
  });

  it('returns undefined for unknown sessionId', () => {
    expect(getSessionMetrics('non-existent-id')).toBeUndefined();
  });

  it('sets callEndMs on finalize', () => {
    const before = Date.now();
    const m = finalizeSessionMetrics(sid);
    expect(m!.callEndMs).toBeGreaterThanOrEqual(before);
  });

  it('counts barge-ins correctly in aggregate', () => {
    const sid2 = `test-barge-${Date.now()}`;
    const m = createSessionMetrics(sid2, 'tenant_b');
    const now = Date.now();

    const turn: TurnMetrics = {
      sessionId: sid2,
      turnIndex: 0,
      vadSpeechStartMs: now,
      vadSpeechEndMs: now + 500,
      sttStartMs: now + 500,
      sttEndMs: now + 900,
      llmStartMs: now + 900,
      llmFirstTokenMs: now + 1200,
      llmEndMs: now + 2000,
      toolIterations: 0,
      toolTotalMs: 0,
      ttsStartMs: now + 2000,
      ttsFirstAudioMs: now + 2200,
      ttsEndMs: now + 4000,
      bargedIn: true,
    };
    m.turns.push(turn);
    m.totalTurns = 1;

    finalizeSessionMetrics(sid2);
    expect(m.bargedInCount).toBe(1);
  });

  describe('getAggregateStats', () => {
    it('returns numeric stats object', () => {
      const stats = getAggregateStats();
      expect(typeof stats.activeSessions).toBe('number');
      expect(typeof stats.avgSttMs).toBe('number');
      expect(typeof stats.avgLlmMs).toBe('number');
    });
  });
});
