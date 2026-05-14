'use strict';

import * as net from 'net';
import { EventEmitter } from 'events';
import { CallSession } from './CallSession';
import { SessionState } from './SessionState';
import { AudioSocketParser } from '../audio/AudioSocketProtocol';
import { config } from '../config';
import { logger } from '../utils/Logger';
import { getAggregateStats } from '../utils/Metrics';

export interface SessionManagerStats {
  activeSessions: number;
  totalSessionsCreated: number;
  completedSessions: number;
  maxConcurrent: number;
}

/**
 * SessionManager creates and tracks all active CallSession instances.
 *
 * Flow for each new TCP connection from Asterisk:
 *   1. Parse the 19-byte UUID frame to identify the call
 *   2. Check capacity (MAX_CONCURRENT_SESSIONS)
 *   3. Instantiate CallSession and call start()
 *   4. Listen for 'terminated' event to remove from map
 *
 * Tenant resolution:
 *   The tenantId and channelId are not available in the AudioSocket UUID frame.
 *   Two strategies are supported:
 *     A) ARI lookup (recommended production): query Asterisk ARI using the
 *        channelId (same as callUuid) to get pjsip endpoint tenantid.
 *     B) Static mapping (fallback): use a tenantId derived from
 *        the call UUID or default to 'default'.
 *   This implementation uses strategy B by default and documents strategy A
 *   for production use.
 */
export class SessionManager extends EventEmitter {
  private readonly sessions = new Map<string, CallSession>();
  private totalCreated = 0;
  private readonly log = logger.child({ module: 'SessionManager' });

  /** Handle a new inbound TCP connection from Asterisk AudioSocket. */
  handleConnection(socket: net.Socket): void {
    const remote = `${socket.remoteAddress}:${socket.remotePort}`;
    this.log.info('New AudioSocket connection', { remote });

    // Enforce concurrency limit
    if (this.sessions.size >= config.MAX_CONCURRENT_SESSIONS) {
      this.log.warn('Session limit reached — rejecting connection', {
        current: this.sessions.size,
        limit: config.MAX_CONCURRENT_SESSIONS,
      });
      socket.destroy();
      return;
    }

    // The first data on an AudioSocket connection is always the UUID frame.
    // We need to buffer until we have the full 19 bytes before creating the session.
    const parser = new AudioSocketParser();
    let sessionCreated = false;

    const onData = (data: Buffer): void => {
      if (sessionCreated) return;

      const frames = parser.feed(data);
      for (const frame of frames) {
        if (frame.type === 0x00 && frame.payload.length > 0) {
          // UUID frame received
          socket.removeListener('data', onData);
          sessionCreated = true;

          const callUuid = AudioSocketParser.parseUuid(frame.payload);
          this.log.info('UUID frame received', { callUuid, remote });

          void this.createSession(socket, callUuid, remote);
          return;
        }
      }
    };

    socket.on('data', onData);

    // If no UUID frame within 5 seconds, close the connection
    const uuidTimeout = setTimeout(() => {
      if (!sessionCreated) {
        this.log.warn('No UUID frame received — closing stale connection', { remote });
        socket.destroy();
      }
    }, 5000);

    socket.once('close', () => clearTimeout(uuidTimeout));
  }

  private async createSession(
    socket: net.Socket,
    callUuid: string,
    remote: string
  ): Promise<void> {
    // Resolve tenant from ARI (async, non-blocking).
    // Falls back to 'default' if ARI is unreachable or channel not found.
    const { tenantId, channelId } = await this.resolveTenant(callUuid);

    const session = new CallSession({
      socket,
      callUuid,
      tenantId,
      remoteAddress: remote,
      channelId,
    });

    this.sessions.set(session.getSessionId(), session);
    this.totalCreated++;

    this.log.info('Session created', {
      sessionId: session.getSessionId(),
      callUuid,
      tenantId,
      total: this.sessions.size,
    });

    session.on('terminated', (sessionId: string) => {
      this.sessions.delete(sessionId);
      this.log.info('Session removed', {
        sessionId,
        remaining: this.sessions.size,
      });
      this.emit('session_terminated', sessionId);
    });

    session.on('event', (evt) => {
      this.emit('session_event', { sessionId: session.getSessionId(), event: evt });
    });

    try {
      await session.start();
    } catch (err) {
      this.log.error('Session start failed', {
        sessionId: session.getSessionId(),
        error: err instanceof Error ? err.message : String(err),
      });
      this.sessions.delete(session.getSessionId());
    }
  }

  /**
   * Resolve the tenant ID by querying Asterisk ARI.
   *
   * Strategy A (production): GET /channels/{callUuid}
   * Returns the pjsip endpoint's native tenantid field.
   *
   * Falls back to 'default' on any error.
   */
  private async resolveTenant(callUuid: string): Promise<{
    tenantId: string;
    channelId: string;
  }> {
    const ariUrl = config.ASTERISK_ARI_URL;
    const creds = Buffer.from(
      `${config.ASTERISK_ARI_USER}:${config.ASTERISK_ARI_PASS}`
    ).toString('base64');

    try {
      const res = await fetch(`${ariUrl}/channels/${callUuid}`, {
        headers: { Authorization: `Basic ${creds}` },
        signal: AbortSignal.timeout(2000),
      });

      if (res.ok) {
        const channel = await res.json() as {
          id?: string;
          tenantid?: string;
          connected?: { number?: string };
        };
        return {
          tenantId: channel.tenantid ?? 'default',
          channelId: channel.id ?? callUuid,
        };
      }
    } catch {
      // ARI unreachable or channel not found — use fallback
    }

    this.log.warn('ARI tenant lookup failed — using default', { callUuid });
    return { tenantId: 'default', channelId: callUuid };
  }

  // ─────────────────────────────────────────────────────────────────────
  // Public query API (used by HTTP health/stats endpoints)
  // ─────────────────────────────────────────────────────────────────────

  getSession(sessionId: string): CallSession | undefined {
    return this.sessions.get(sessionId);
  }

  getActiveSessions(): CallSession[] {
    return Array.from(this.sessions.values());
  }

  getStats(): SessionManagerStats & ReturnType<typeof getAggregateStats> {
    const aggregate = getAggregateStats();
    return {
      ...aggregate,
      activeSessions: this.sessions.size,
      totalSessionsCreated: this.totalCreated,
      maxConcurrent: config.MAX_CONCURRENT_SESSIONS,
    };
  }

  async terminateAll(reason = 'server_shutdown'): Promise<void> {
    const promises = Array.from(this.sessions.values()).map(s =>
      s.terminate(reason)
    );
    await Promise.allSettled(promises);
    this.sessions.clear();
    this.log.info('All sessions terminated');
  }

  /** Returns a snapshot of all active sessions for the health endpoint. */
  getSessionSummaries(): Array<{
    sessionId: string;
    callUuid: string;
    tenantId: string;
    state: SessionState;
    connectedAt: string;
    turnIndex: number;
  }> {
    return Array.from(this.sessions.values()).map(s => ({
      sessionId: s.getSessionId(),
      callUuid: s.ctx.callUuid,
      tenantId: s.ctx.tenantId,
      state: s.getState(),
      connectedAt: s.ctx.connectedAt.toISOString(),
      turnIndex: s.getMetrics().totalTurns,
    }));
  }
}
