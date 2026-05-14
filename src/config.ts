'use strict';

import { z } from 'zod';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // AudioSocket server
  AUDIOSOCKET_HOST: z.string().default('0.0.0.0'),
  AUDIOSOCKET_PORT: z.coerce.number().int().min(1024).max(65535).default(9092),

  // HTTP server
  HTTP_HOST: z.string().default('0.0.0.0'),
  HTTP_PORT: z.coerce.number().int().min(1024).max(65535).default(8090),

  // Downstream services
  STT_URL: z.string().url().default('http://localhost:8001'),
  LLM_URL: z.string().url().default('http://localhost:11434'),
  TTS_WS_URL: z.string().default('ws://localhost:8000/stream/tts'),

  // STT
  STT_LANGUAGE: z.string().default('es'),
  STT_MODEL: z.string().default('base'),
  // Path to the transcribe endpoint — varies by STT implementation
  STT_TRANSCRIBE_PATH: z.string().default('/transcribe'),

  // LLM
  LLM_MODEL: z.string().default('qwen3:4b'),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.7),
  LLM_MAX_TOKENS: z.coerce.number().int().min(1).max(4096).default(256),
  // 4096 = ~3.1 GB RAM with qwen3:4b-q4_K_M; tool definitions need ~1245 tokens alone
  LLM_NUM_CTX: z.coerce.number().int().min(512).max(8192).default(4096),
  LLM_THINK: z.coerce.boolean().default(false),
  LLM_TOOL_TIMEOUT_MS: z.coerce.number().int().default(30000),
  LLM_MAX_TOOL_ITERATIONS: z.coerce.number().int().min(1).max(10).default(5),
  LLM_REQUEST_TIMEOUT_MS: z.coerce.number().int().default(90000),

  // TTS
  TTS_VOICE: z.string().default('Emma'),
  TTS_AUDIO_FORMAT: z.enum(['pcm8', 'ulaw', 'pcm16', 'alaw', 'wav']).default('pcm8'),
  TTS_DDPM_STEPS: z.coerce.number().int().min(1).max(50).default(5),
  TTS_CHUNK_CONNECT_TIMEOUT_MS: z.coerce.number().int().default(5000),

  // VAD
  VAD_SPEECH_THRESHOLD: z.coerce.number().min(0).max(1).default(0.5),
  VAD_CONSECUTIVE_SPEECH_FRAMES: z.coerce.number().int().default(3),
  VAD_SILENCE_FRAMES_FOR_END: z.coerce.number().int().default(40),
  VAD_BARGE_IN_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),
  VAD_BARGE_IN_CONSECUTIVE_FRAMES: z.coerce.number().int().default(4),

  // Asterisk ARI
  ASTERISK_ARI_URL: z.string().url().default('http://192.168.1.10:8088/asterisk/ari'),
  ASTERISK_ARI_USER: z.string().default('vapi_ai'),
  ASTERISK_ARI_PASS: z.string().default(''),

  // Asterisk AMI
  ASTERISK_AMI_HOST: z.string().default('192.168.1.10'),
  ASTERISK_AMI_PORT: z.coerce.number().int().default(5038),
  ASTERISK_AMI_USER: z.string().default('vapi_ami'),
  ASTERISK_AMI_PASS: z.string().default(''),

  // n8n
  N8N_WEBHOOK_BASE_URL: z.string().url().default('http://192.168.1.20:5678/webhook'),

  // External APIs
  OPENWEATHER_API_KEY: z.string().default(''),

  // Security
  API_KEY: z.string().default(''),

  // Concurrency
  MAX_CONCURRENT_SESSIONS: z.coerce.number().int().min(1).default(10),

  // System prompt
  SYSTEM_PROMPT: z.string().default(
    'You are a helpful AI voice assistant answering phone calls. ' +
    'Be concise, friendly, and professional. ' +
    'Keep responses short — 1-3 sentences — since this is a phone call. ' +
    'You have access to tools to help callers with real-time information and actions.'
  ),
});

export type Config = z.infer<typeof ConfigSchema>;

let _config: Config | null = null;

export function getConfig(): Config {
  if (!_config) {
    const result = ConfigSchema.safeParse(process.env);
    if (!result.success) {
      console.error('❌ Invalid configuration:');
      result.error.errors.forEach(e => {
        console.error(`   ${e.path.join('.')}: ${e.message}`);
      });
      process.exit(1);
    }
    _config = result.data;
  }
  return _config;
}

export const config = getConfig();
