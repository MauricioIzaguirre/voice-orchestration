'use strict';

/**
 * Session state machine for a single voice call.
 *
 * ┌──────────────────────────────────────────────────────────────────┐
 * │                                                                  │
 * │  IDLE ──► LISTENING ──► TRANSCRIBING ──► THINKING ──► SPEAKING  │
 * │              ▲                                          │   │    │
 * │              │                   barge-in              │   │    │
 * │              └──────────────────────────────────────────┘   │    │
 * │                                                          │    │
 * │              ◄─────────────────────────────── TTS done ──┘    │
 * │                                                               │
 * │  TERMINATED (hangup or error) ◄──────────────────────────────┘  │
 * └──────────────────────────────────────────────────────────────────┘
 */
export enum SessionState {
  /** Connection accepted, VAD not yet started (greeting not played yet) */
  IDLE = 'IDLE',

  /** VAD running — collecting caller audio, waiting for silence to trigger STT */
  LISTENING = 'LISTENING',

  /** STT running on buffered caller audio */
  TRANSCRIBING = 'TRANSCRIBING',

  /**
   * LLM generating response, possibly executing tools.
   * VAD still running on incoming audio but barge-in is ignored
   * (can't interrupt thinking — the user is not hearing anything yet).
   */
  THINKING = 'THINKING',

  /**
   * TTS streaming audio to Asterisk.
   * VAD running with barge-in threshold — speech triggers interruption.
   */
  SPEAKING = 'SPEAKING',

  /** Call terminated — cleanup in progress */
  TERMINATED = 'TERMINATED',
}

export type StateTransition = {
  from: SessionState;
  to: SessionState;
  reason: string;
  timestampMs: number;
};

/** Events emitted by the session state machine */
export type SessionEvent =
  | { type: 'state_changed'; from: SessionState; to: SessionState; reason: string }
  | { type: 'speech_detected' }
  | { type: 'speech_ended'; durationMs: number }
  | { type: 'transcript_ready'; text: string; confidence: number }
  | { type: 'response_ready'; text: string }
  | { type: 'barge_in'; timestamp: number }
  | { type: 'turn_complete'; turnIndex: number }
  | { type: 'tool_called'; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; name: string; durationMs: number; success: boolean }
  | { type: 'hangup'; reason: string }
  | { type: 'error'; error: Error };

export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Present when role = 'assistant' and LLM called tools */
  tool_calls?: ToolCall[];
  /** Present when role = 'tool' */
  tool_call_id?: string;
  /** Present when role = 'tool' */
  name?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string; // JSON string
  };
}

export interface SessionContext {
  sessionId: string;
  callUuid: string;
  tenantId: string;
  remoteAddress: string;
  connectedAt: Date;
}
