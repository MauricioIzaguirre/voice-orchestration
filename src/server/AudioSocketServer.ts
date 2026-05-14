'use strict';

import * as net from 'net';
import { EventEmitter } from 'events';
import { SessionManager } from '../session/SessionManager';
import { config } from '../config';
import { logger } from '../utils/Logger';

/**
 * AudioSocketServer listens for inbound TCP connections from Asterisk.
 *
 * Asterisk connects here whenever a call enters the `ai-voice-agent`
 * dialplan context. Each connection is handed to SessionManager which
 * parses the UUID frame and spins up a CallSession.
 */
export class AudioSocketServer extends EventEmitter {
  private server: net.Server;
  private readonly log = logger.child({ module: 'AudioSocketServer' });
  private isShuttingDown = false;

  constructor(private readonly sessionManager: SessionManager) {
    super();
    this.server = net.createServer();
    this.setupServerHandlers();
  }

  private setupServerHandlers(): void {
    this.server.on('connection', (socket: net.Socket) => {
      if (this.isShuttingDown) {
        socket.destroy();
        return;
      }
      this.sessionManager.handleConnection(socket);
    });

    this.server.on('error', (err: Error) => {
      this.log.error('AudioSocket server error', { error: err.message });
      this.emit('error', err);
    });

    this.server.on('close', () => {
      this.log.info('AudioSocket server closed');
      this.emit('closed');
    });
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.listen(
        config.AUDIOSOCKET_PORT,
        config.AUDIOSOCKET_HOST,
        () => {
          const addr = this.server.address();
          this.log.info('AudioSocket server listening', {
            address: typeof addr === 'string' ? addr : `${addr?.address}:${addr?.port}`,
          });
          resolve();
        }
      );
      this.server.once('error', reject);
    });
  }

  async close(): Promise<void> {
    this.isShuttingDown = true;
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  getListeningAddress(): net.AddressInfo | string | null {
    return this.server.address();
  }
}
