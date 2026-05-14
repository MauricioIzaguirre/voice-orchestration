# Voice Orchestration Service

Real-time AI voice call orchestrator for the local voice AI agent system.

```
Asterisk PBX → AudioSocket → Orchestration → STT → LLM (tools) → TTS → Asterisk
```

## Quick Start (PC2, Windows)

```powershell
# 1. Copy environment file
cp .env.example .env
# Edit .env if your service ports differ

# 2. Install dependencies
npm install

# 3. Verify all services are running
.\scripts\health-check.ps1

# 4. Start in development mode
npm run dev

# 5. Test with a simulated call
.\scripts\test-audiosocket.ps1 -SimulateSpeech
```

## Architecture

```
src/
├── index.ts                     Entry point, graceful shutdown
├── config.ts                    Zod-validated environment config
│
├── server/
│   ├── AudioSocketServer.ts     TCP server — accepts Asterisk connections
│   └── HttpServer.ts            Express — /health /ready /metrics /sessions
│
├── session/
│   ├── SessionState.ts          State machine types and events
│   ├── SessionManager.ts        Manages all concurrent sessions
│   └── CallSession.ts           Per-call lifecycle, VAD loop, barge-in
│
├── audio/
│   ├── AudioSocketProtocol.ts   Wire format parser (TCP fragmentation-safe)
│   ├── Resampler.ts             8kHz↔16kHz linear interpolation + WAV builder
│   └── VadProcessor.ts          Silero VAD v5 wrapper with state tracking
│
├── clients/
│   ├── SttClient.ts             faster-whisper REST client
│   ├── LlmClient.ts             Ollama streaming + tool call accumulation
│   └── TtsClient.ts             VibeVoice WebSocket client with interrupt
│
├── pipeline/
│   └── ConversationPipeline.ts  STT → LLM+tools → TTS, barge-in controller
│
├── tools/
│   ├── definitions.ts           OpenAI-format tool schemas for Ollama
│   ├── ToolExecutor.ts          Safe dispatch with timeout, logging, allowlist
│   └── implementations/
│       ├── GetCurrentDatetime.ts
│       ├── GetWeather.ts         OpenWeatherMap API
│       ├── TriggerN8nWorkflow.ts n8n webhook
│       ├── TransferCall.ts       Asterisk ARI redirect
│       ├── SendSms.ts            Asterisk AMI MessageSend
│       └── SearchBusinessInfo.ts Tenant knowledge base lookup
│
└── utils/
    ├── Logger.ts                 Structured logger with child contexts
    ├── Metrics.ts                Per-turn latency tracking
    └── RetryUtils.ts             withRetry, withTimeout, CircuitBreaker
```

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Liveness probe — always 200 if process is running |
| `GET /ready` | Readiness probe — 200 if STT+LLM+TTS all reachable |
| `GET /metrics` | Aggregate latency stats and session counts |
| `GET /sessions` | List active session summaries |
| `GET /sessions/:id` | Session detail with state and metrics |
| `DELETE /sessions/:id` | Force-terminate a session |
| `GET /config` | Sanitized config snapshot |

## Tools Available to the LLM

| Tool | Description |
|------|-------------|
| `get_current_datetime` | Current date/time in any timezone |
| `get_weather` | Current weather via OpenWeatherMap |
| `trigger_n8n_workflow` | Trigger any n8n business workflow |
| `transfer_call` | Transfer call via Asterisk ARI |
| `send_sms` | Send SMS via Asterisk AMI |
| `search_business_info` | Query tenant knowledge base |

See `docs/TOOLS.md` for how to add new tools.

## Tests

```powershell
npm test                    # All 87 tests
npm run test:unit           # Unit tests only (72)
npm run test:integration    # Integration tests only (15)
```

## Environment Variables

See `.env.example` for full documentation. Key variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `AUDIOSOCKET_PORT` | `9092` | TCP port Asterisk connects to |
| `LLM_MODEL` | `qwen3:4b` | Ollama model name |
| `TTS_VOICE` | `Emma` | VibeVoice voice preset |
| `STT_LANGUAGE` | `es` | Whisper language hint |
| `MAX_CONCURRENT_SESSIONS` | `10` | Call concurrency limit |
| `VAD_SPEECH_THRESHOLD` | `0.5` | Silero speech probability threshold |
| `VAD_BARGE_IN_THRESHOLD` | `0.6` | Higher threshold during TTS playback |

## Docs

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — State machine, data flows, concurrency
- [`docs/INTEGRATION.md`](docs/INTEGRATION.md) — Integration guide for all services
- [`docs/TOOLS.md`](docs/TOOLS.md) — How to add new LLM tools
