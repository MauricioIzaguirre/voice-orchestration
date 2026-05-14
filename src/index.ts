'use strict';

import { AudioSocketServer } from './server/AudioSocketServer';
import { HttpServer, buildHttpApp } from './server/HttpServer';
import { SessionManager } from './session/SessionManager';
import { config } from './config';
import { logger } from './utils/Logger';

const log = logger.child({ module: 'Main' });

async function main(): Promise<void> {
  log.info('Voice Orchestration Service starting', {
    env: config.NODE_ENV,
    audioSocketPort: config.AUDIOSOCKET_PORT,
    httpPort: config.HTTP_PORT,
    llmModel: config.LLM_MODEL,
    ttsVoice: config.TTS_VOICE,
    sttLanguage: config.STT_LANGUAGE,
    maxSessions: config.MAX_CONCURRENT_SESSIONS,
  });

  const sessionManager = new SessionManager();

  // Forward session events to structured logs
  sessionManager.on('session_event', ({ sessionId, event }) => {
    if (event.type === 'error') {
      log.error('Session event: error', {
        sessionId,
        error: event.error.message,
      });
    } else if (event.type === 'turn_complete') {
      log.info('Session event: turn_complete', { sessionId, turnIndex: event.turnIndex });
    }
  });

  const audioServer = new AudioSocketServer(sessionManager);
  const httpApp = buildHttpApp(sessionManager);
  const httpServer = new HttpServer(httpApp);

  // Start both servers concurrently
  await Promise.all([audioServer.listen(), httpServer.listen()]);

  log.info('All servers started — ready for calls');

  // ─── Graceful shutdown ───────────────────────────────────────────────
  const shutdown = async (signal: string): Promise<void> => {
    log.info(`Received ${signal} — starting graceful shutdown`);

    // 1. Stop accepting new AudioSocket connections
    await audioServer.close();

    // 2. Terminate all active sessions cleanly
    await sessionManager.terminateAll('server_shutdown');

    // 3. Stop HTTP server
    await httpServer.close();

    log.info('Graceful shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT',  () => void shutdown('SIGINT'));

  process.on('uncaughtException', (err: Error) => {
    log.error('Uncaught exception', { error: err.message, stack: err.stack });
    // Do not exit — let the process survive transient errors
  });

  process.on('unhandledRejection', (reason: unknown) => {
    log.error('Unhandled rejection', {
      reason: reason instanceof Error ? reason.message : String(reason),
    });
  });
}

main().catch((err: Error) => {
  console.error('Fatal startup error:', err.message);
  process.exit(1);
});
