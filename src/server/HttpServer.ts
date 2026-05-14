'use strict';

import express, { Request, Response, NextFunction, RequestHandler } from 'express';
import * as http from 'http';
import { SessionManager } from '../session/SessionManager';
import { SttClient } from '../clients/SttClient';
import { LlmClient } from '../clients/LlmClient';
import { TtsClient } from '../clients/TtsClient';
import { config } from '../config';
import { logger } from '../utils/Logger';

const log = logger.child({ module: 'HttpServer' });

/** Optional Bearer token auth middleware */
function apiKeyAuth(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.API_KEY) { next(); return; }
    const auth = req.headers.authorization;
    if (!auth || auth !== `Bearer ${config.API_KEY}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };
}

export function buildHttpApp(sessionManager: SessionManager): express.Application {
  const app = express();
  app.use(express.json());

  const stt = new SttClient(log);
  const llm = new LlmClient(log);
  const tts = new TtsClient(log);

  // ─── Liveness probe ─────────────────────────────────────────────────
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // ─── Readiness probe (checks all downstream services) ───────────────
  app.get('/ready', async (_req, res) => {
    const [sttOk, llmOk, ttsOk] = await Promise.all([
      stt.healthCheck(),
      llm.healthCheck(),
      tts.healthCheck(),
    ]);

    const ready = sttOk && llmOk && ttsOk;

    res.status(ready ? 200 : 503).json({
      ready,
      services: {
        stt: sttOk ? 'up' : 'down',
        llm: llmOk ? 'up' : 'down',
        tts: ttsOk ? 'up' : 'down',
      },
      timestamp: new Date().toISOString(),
    });
  });

  // ─── Aggregate metrics ──────────────────────────────────────────────
  app.get('/metrics', apiKeyAuth(), (_req, res) => {
    const stats = sessionManager.getStats();
    res.json({ ...stats, timestamp: new Date().toISOString() });
  });

  // ─── Active session list ────────────────────────────────────────────
  app.get('/sessions', apiKeyAuth(), (_req, res) => {
    res.json({
      sessions: sessionManager.getSessionSummaries(),
      count: sessionManager.getActiveSessions().length,
    });
  });

  // ─── Session detail ─────────────────────────────────────────────────
  app.get('/sessions/:sessionId', apiKeyAuth(), (req, res) => {
    const session = sessionManager.getSession(req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({
      sessionId: session.getSessionId(),
      state: session.getState(),
      context: session.ctx,
      metrics: session.getMetrics(),
    });
  });

  // ─── Force-terminate a session (admin) ──────────────────────────────
  app.delete('/sessions/:sessionId', apiKeyAuth(), async (req, res) => {
    const session = sessionManager.getSession(req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    await session.terminate('admin_request');
    res.json({ terminated: true });
  });

  // ─── Config snapshot (sanitized) ────────────────────────────────────
  app.get('/config', apiKeyAuth(), (_req, res) => {
    res.json({
      NODE_ENV: config.NODE_ENV,
      LLM_MODEL: config.LLM_MODEL,
      TTS_VOICE: config.TTS_VOICE,
      STT_LANGUAGE: config.STT_LANGUAGE,
      MAX_CONCURRENT_SESSIONS: config.MAX_CONCURRENT_SESSIONS,
      AUDIOSOCKET_PORT: config.AUDIOSOCKET_PORT,
    });
  });

  // ─── 404 handler ────────────────────────────────────────────────────
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  return app;
}

export class HttpServer {
  private server: http.Server;
  private readonly log = logger.child({ module: 'HttpServer' });

  constructor(app: express.Application) {
    this.server = http.createServer(app);
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.listen(config.HTTP_PORT, config.HTTP_HOST, () => {
        const addr = this.server.address();
        this.log.info('HTTP server listening', {
          address: typeof addr === 'string' ? addr : `${addr?.address}:${addr?.port}`,
        });
        resolve();
      });
      this.server.once('error', reject);
    });
  }

  async close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}
