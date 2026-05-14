# Integration Guide

## Prerequisites

All four services must be reachable from PC2 (`192.168.1.20`) before starting
the orchestration service.

| Service | Check |
|---------|-------|
| faster-whisper | `curl http://localhost:8001/health` |
| Ollama | `curl http://localhost:11434/api/tags` |
| VibeVoice TTS | `curl http://localhost:8000/health` |
| Asterisk ARI | `curl -u vapi_ai:PASS http://192.168.1.10:8088/asterisk/ari/asterisk/ping` |

## 1. Asterisk Configuration

The orchestration service listens on TCP port 9092. Asterisk must connect to it:

```ini
; /etc/asterisk/extensions.conf  (already configured on PC1)
[globals]
AI_HOST = 192.168.1.20
AI_PORT = 9092

[ai-voice-agent]
exten => s,1,AudioSocket(${CALL_UUID},${AI_HOST}:${AI_PORT})
```

Verify AudioSocket module is loaded:
```bash
asterisk -rx "module show like audiosocket"
```

## 2. STT (faster-whisper)

**Endpoint:** `POST /transcribe`  
**Content-Type:** `audio/wav`  
**Body:** 16kHz PCM16 mono WAV  
**Response:** `{ "text": "...", "confidence": 0.95 }`

The orchestration service handles upsampling from 8kHz → 16kHz automatically.

## 3. LLM (Ollama + qwen3:4b)

**Phase 1 — Tool resolution:** `POST /api/chat` with `stream: false`  
Returns `message.tool_calls` array if LLM wants to call tools.

**Phase 2 — Final response:** `POST /api/chat` with `stream: true`  
Streams NDJSON lines: `{"message":{"content":"token"}}`

Pull the model before first use:
```bash
ollama pull qwen3:4b
```

## 4. TTS (VibeVoice)

**WebSocket:** `ws://localhost:8000/stream/tts`

Request (JSON text frame):
```json
{
  "text": "Hello, how can I help you?",
  "speaker": "Emma",
  "audio_format": "pcm8",
  "ddpm_steps": 5
}
```

Response sequence:
1. Binary frames — PCM8 at 8kHz (ready to send directly to Asterisk)
2. `{"type":"first_chunk","latency_ms":287.3,...}` (JSON text)
3. `{"type":"done","total_ms":1240,...,"interrupted":false}` (JSON text)

**Barge-in:** Send any text message after the initial request.
TTS stops within ~85ms.

## 5. n8n Workflows

The `trigger_n8n_workflow` tool POSTs to:
```
POST http://192.168.1.20:5678/webhook/{workflow_id}
Content-Type: application/json

{
  "...payload fields...",
  "_meta": { "session_id": "...", "tenant_id": "...", "triggered_at": "..." }
}
```

Create n8n webhooks with these IDs as needed:
- `create-reservation`
- `send-confirmation-sms`
- `escalate-to-human`
- `log-callback`

## 6. Asterisk ARI Tenant Resolution

On each new call, the service queries:
```
GET http://192.168.1.10:8088/asterisk/ari/channels/{callUuid}
Authorization: Basic <base64(user:pass)>
```

Response includes `tenantid` from the PJSIP endpoint's `tenantid =` config.

Falls back to `"default"` if ARI is unreachable or the channel is not found.

## Health Check Sequence

```bash
# 1. Start the service
npm run dev

# 2. Check liveness
curl http://localhost:8090/health
# {"status":"ok","timestamp":"..."}

# 3. Check readiness (all downstream services)
curl http://localhost:8090/ready
# {"ready":true,"services":{"stt":"up","llm":"up","tts":"up"},...}

# 4. Active sessions
curl http://localhost:8090/sessions

# 5. Metrics
curl http://localhost:8090/metrics
```

## Testing with Zoiper

1. Register Zoiper on PC2 with extension `zoiper-test` / pass `ZoiperTest2024`
2. Dial extension `2000` — routes to `AudioSocket` on PC2:9092
3. You should hear the greeting within ~2 seconds of answer
4. Speak — VAD will detect speech, trigger STT → LLM → TTS cycle
5. Interrupt while AI is speaking to test barge-in

## Latency Budget (CPU inference, dev phase)

| Stage | Expected |
|-------|----------|
| STT (faster-whisper, base model) | 800–1500ms |
| LLM first token (qwen3:4b, CPU) | 1500–3000ms |
| TTS first audio (VibeVoice, CPU) | 400–900ms |
| **Total turn latency** | **3–6 seconds** |

GPU inference targets: STT ~200ms, LLM ~300ms, TTS ~200ms → **<1 second total**.
