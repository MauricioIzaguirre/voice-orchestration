# Voice Orchestration — Architecture Reference

## System Overview

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                           PHYSICAL TOPOLOGY                                    │
│                                                                                │
│  PSTN / Mobile Network                                                         │
│         │                                                                      │
│         ▼                                                                      │
│  GSM Gateway (192.168.1.30)                                                    │
│         │  SIP UDP 5060                                                        │
│         ▼                                                                      │
│  PC1: Asterisk 22 (192.168.1.10)  ◄── SSH :2222 / ARI :8088 / AMI :5038     │
│         │  AudioSocket TCP 9092                                                │
│         ▼                                                                      │
│  PC2: Orchestration Service (192.168.1.20:9092)  ◄── HTTP :8090              │
│         │                                                                      │
│         ├── localhost:8001  →  faster-whisper (STT)                           │
│         ├── localhost:11434 →  Ollama / qwen3:4b (LLM)                        │
│         └── localhost:8000  →  VibeVoice (TTS WebSocket)                      │
└──────────────────────────────────────────────────────────────────────────────┘
```

## Session State Machine

```
IDLE
  │  session.start() called after UUID frame received
  ▼
LISTENING  ◄──────────────────────────────────────────────────────────┐
  │  VAD accumulates speech audio.                                     │
  │  After VAD_SILENCE_FRAMES_FOR_END silence frames → trigger STT    │
  ▼                                                                    │
TRANSCRIBING                                                           │
  │  faster-whisper processes buffered PCM WAV                         │
  │  Returns { text, confidence }                                      │
  ▼                                                                    │
THINKING                                                               │
  │  LLM resolves tools (non-streaming, reliable tool_calls JSON)      │
  │  → Tool execution loop (up to LLM_MAX_TOOL_ITERATIONS)            │
  │  → Final streaming response                                        │
  ▼                                                                    │
SPEAKING                                                               │
  │  TTS WebSocket streams PCM8 chunks → Asterisk AudioSocket          │
  │  VAD runs simultaneously on incoming caller audio                  │
  │  N consecutive speech frames above barge-in threshold →            │
  │  pipeline.bargeIn() → TTS interrupted → state = LISTENING ──────►┘
  │
  │  TTS reports "done" (interrupted=false) → state = LISTENING ─────►┘
  │
  ▼
TERMINATED
  Any state → TERMINATED on: socket close/error, hangup frame, error.
  Cleans up: VAD, pipeline, socket, metrics finalized.
```

## Barge-In Flow

```
Caller speaks during TTS playback
         │
         ▼ (every 20ms frame)
VadProcessor.processStateful(frame, VAD_BARGE_IN_THRESHOLD=0.6)
         │
         │  consecutiveSpeechFrames >= VAD_BARGE_IN_CONSECUTIVE_FRAMES (4)
         ▼
CallSession._handleSpeakingFrame() → pipeline.bargeIn()
         │
         ├── bargeInController.abort()          [cancels LLM streaming generator]
         └── activeTtsClient.interrupt()         [sends "interrupt" over WS]
                  │
                  ▼  TTS WebSocket receives any text → sets interrupt_event
                  ▼  ChunkManager stops within 1 chunk (~85ms at 24kHz/4096 bytes)
                  ▼  TTS sends {"type":"done","interrupted":true}
                  ▼  TTS WebSocket closes

         state → LISTENING
         VAD resets, audio buffer = incoming frame
```

## Tool-Calling Flow

```
User: "What time is it in Kingston?"
         │
         ▼
LLM.resolveTools(history + tools)  [stream=false for reliable tool_calls]
         │
         │  Response: { tool_calls: [{ function: { name: "get_current_datetime",
         │                               arguments: '{"timezone":"America/Jamaica"}' } }] }
         ▼
ToolExecutor.executeAll(toolCalls)
  → validate tool name against allowlist
  → parse JSON arguments
  → withTimeout(dispatch(name, args), LLM_TOOL_TIMEOUT_MS)
  → dispatch("get_current_datetime", { timezone: "America/Jamaica" })
  → getCurrentDatetime({ timezone: "America/Jamaica" })
  → "Thursday, May 8, 2026 at 10:30 AM EDT"
         │
         ▼
history.push({ role: "tool", content: result, tool_call_id: ... })
         │
         ▼  if no more tool calls:
LLM.streamFinalResponse(history)  [stream=true, no tools in this call]
  yields tokens → extractCompleteSentences()
  → sentence: "It's currently 10:30 AM in Kingston."
         │
         ▼
TtsClient.stream({ text: sentence })
  → VibeVoice WebSocket → PCM8 chunks
  → CallSession.writeAudio(chunk) → Asterisk AudioSocket
```

## Multi-Tenant Architecture

Each Asterisk endpoint has a native `tenantid` set in `pjsip.conf`:

```ini
[negocio-a]
type = endpoint
tenantid = negocio_a
```

`SessionManager.resolveTenant()` queries ARI at call start:

```
GET /asterisk/ari/channels/{callUuid}
→ { "tenantid": "negocio_a" }
```

The `tenantId` propagates through the entire pipeline:
- `CallSession.ctx.tenantId` — system prompt injection
- `ToolExecutionContext.tenantId` — tool allowlist enforcement
- `searchBusinessInfo(args, tenantId)` — per-tenant knowledge lookup
- `triggerN8nWorkflow(args, sessionId, tenantId)` — workflow metadata

## Audio Pipeline

```
Asterisk (G.711 μ-law 8kHz)
    │
    │  AudioSocket: raw PCM16 8kHz, 320 bytes/frame, 50fps
    ▼
CallSession.processAudioFrame(pcm8kFrame)
    │
    ├── [LISTENING]
    │     upsample8kTo16k() + pcm16ToFloat32()  →  Silero VAD
    │     accumulate in audioBuffer on speech
    │     trigger STT when silence confirmed
    │
    └── [SPEAKING]
          same VAD pipeline with higher barge-in threshold

STT:  upsampleBufferToWav(audioBuffer)  →  POST /transcribe (WAV 16kHz)
TTS:  VibeVoice produces PCM8 8kHz  →  writeAudio(chunk)  →  Asterisk
```

## Concurrency Model

- **One event loop** — Node.js single-threaded async I/O
- **One VadProcessor per session** — stateful, not shared
- **`pipelineRunning` guard** — prevents two STT/LLM/TTS runs overlapping in one session
- **`bargeInController: AbortController`** — fresh per turn, aborts LLM stream on barge-in
- **`activeTtsClient`** — reference held during TTS streaming; nullable, checked before interrupt
- **Sessions map** — `Map<sessionId, CallSession>`, checked against `MAX_CONCURRENT_SESSIONS` per connection

## Security Model

| Concern | Mitigation |
|---------|-----------|
| Tool injection | Tool names validated in `dispatch()` switch; never `eval()`'d |
| Path traversal in workflow_id | Regex `/^[a-zA-Z0-9-_]{1,64}$/` enforced |
| AMI credentials | Not logged; AMI socket opened per-SMS-request and immediately closed |
| ARI credentials | Base64 encoded per-request; not stored in memory |
| API key for HTTP admin | Optional `Bearer` token; all secrets via `.env` |
| Session isolation | Each session has its own VadProcessor, history, and AbortController |
| Tool allowlist | `TENANT_TOOL_ALLOWLIST` per tenant; empty = all allowed |
| PII in logs | Tool argument values not logged; only tool names and duration |
