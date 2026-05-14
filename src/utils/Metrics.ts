'use strict';

export interface TurnMetrics {
  sessionId: string;
  turnIndex: number;
  vadSpeechStartMs: number;
  vadSpeechEndMs: number;
  sttStartMs: number;
  sttEndMs: number;
  llmStartMs: number;
  llmFirstTokenMs: number;
  llmEndMs: number;
  toolIterations: number;
  toolTotalMs: number;
  ttsStartMs: number;
  ttsFirstAudioMs: number;
  ttsEndMs: number;
  bargedIn: boolean;
}

export interface SessionMetrics {
  sessionId: string;
  tenantId: string;
  callStartMs: number;
  callEndMs: number;
  totalTurns: number;
  bargedInCount: number;
  turns: TurnMetrics[];
}

// In-memory store — a real deployment would ship these to Prometheus/InfluxDB
const sessionMetrics = new Map<string, SessionMetrics>();

export function createSessionMetrics(sessionId: string, tenantId: string): SessionMetrics {
  const m: SessionMetrics = {
    sessionId,
    tenantId,
    callStartMs: Date.now(),
    callEndMs: 0,
    totalTurns: 0,
    bargedInCount: 0,
    turns: [],
  };
  sessionMetrics.set(sessionId, m);
  return m;
}

export function getSessionMetrics(sessionId: string): SessionMetrics | undefined {
  return sessionMetrics.get(sessionId);
}

export function finalizeSessionMetrics(sessionId: string): SessionMetrics | undefined {
  const m = sessionMetrics.get(sessionId);
  if (m) {
    m.callEndMs = Date.now();
    m.bargedInCount = m.turns.filter(t => t.bargedIn).length;
  }
  return m;
}

export function getAggregateStats(): {
  activeSessions: number;
  completedSessions: number;
  avgSttMs: number;
  avgLlmMs: number;
  avgTtsMs: number;
  avgTotalTurnMs: number;
} {
  let completed = 0;
  let totalStt = 0;
  let totalLlm = 0;
  let totalTts = 0;
  let totalTurn = 0;
  let turnCount = 0;
  let active = 0;

  for (const s of sessionMetrics.values()) {
    if (s.callEndMs > 0) completed++;
    else active++;

    for (const t of s.turns) {
      if (t.sttEndMs && t.ttsEndMs) {
        totalStt += t.sttEndMs - t.sttStartMs;
        totalLlm += t.llmEndMs - t.llmStartMs;
        totalTts += t.ttsFirstAudioMs - t.ttsStartMs;
        totalTurn += t.ttsEndMs - t.sttStartMs;
        turnCount++;
      }
    }
  }

  return {
    activeSessions: active,
    completedSessions: completed,
    avgSttMs: turnCount ? Math.round(totalStt / turnCount) : 0,
    avgLlmMs: turnCount ? Math.round(totalLlm / turnCount) : 0,
    avgTtsMs: turnCount ? Math.round(totalTts / turnCount) : 0,
    avgTotalTurnMs: turnCount ? Math.round(totalTurn / turnCount) : 0,
  };
}
