import * as net from 'net';
import { SessionManager } from '../../src/session/SessionManager';
import { config } from '../../src/config';
import {
  buildHeader,
  buildAudioFrame,
  buildHangupFrame,
  MSG_UUID,
  FRAME_BYTES,
} from '../../src/audio/AudioSocketProtocol';

function buildUuidFrame(uuid: string): Buffer {
  const payload = Buffer.alloc(16, 0);
  payload.write(uuid.slice(0, 16), 0, 'utf8');
  return Buffer.concat([buildHeader(MSG_UUID, payload.length), payload]);
}

function buildSilenceFrames(count: number): Buffer {
  const frames: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    frames.push(buildAudioFrame(Buffer.alloc(FRAME_BYTES, 0)));
  }
  return Buffer.concat(frames);
}

/**
 * Creates a mock pair of connected sockets (like net.socketpair in Node.js).
 * We use a real TCP loopback server to get actual socket objects.
 */
function createSocketPair(port: number): Promise<[net.Socket, net.Socket]> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(serverSide => {
      server.close();
      const clientSide = net.createConnection({ port, host: '127.0.0.1' });
      clientSide.once('connect', () => resolve([serverSide, clientSide]));
      clientSide.once('error', reject);
    });
    server.listen(port, '127.0.0.1', () => {
      net.createConnection({ port, host: '127.0.0.1' });
    });
    server.once('error', reject);
  });
}

describe('SessionManager', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(async () => {
    await manager.terminateAll('test_cleanup');
  });

  describe('handleConnection', () => {
    it('rejects connection when limit is zero', async () => {
      // Build a manager that starts at-capacity by filling sessions map via reflection
      const limitedManager = new SessionManager();
      // Directly fill the sessions map to simulate being at capacity
      const sessionsMap = (limitedManager as unknown as { sessions: Map<string, unknown> }).sessions;
      for (let i = 0; i < config.MAX_CONCURRENT_SESSIONS; i++) {
        sessionsMap.set(`fake-${i}`, {});
      }

      const destroyed: boolean[] = [];
      const fakeSocket = {
        destroy: () => destroyed.push(true),
        remoteAddress: '127.0.0.1',
        remotePort: 12345,
        on: jest.fn(),
        once: jest.fn(),
        setKeepAlive: jest.fn(),
        setNoDelay: jest.fn(),
        resume: jest.fn(),
      } as unknown as net.Socket;

      limitedManager.handleConnection(fakeSocket);
      await new Promise(r => setTimeout(r, 50));

      expect(destroyed).toHaveLength(1);
      // Clear fake sessions before terminateAll to avoid calling terminate() on plain objects
      sessionsMap.clear();
    });

    it('waits for UUID frame before creating session', (done) => {
      const createSpy = jest.spyOn(manager as any, 'createSession');

      const fakeSocket = new net.Socket();
      const dataHandlers: Array<(d: Buffer) => void> = [];
      const originalOn = fakeSocket.on.bind(fakeSocket);

      jest.spyOn(fakeSocket, 'on').mockImplementation((event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'data') dataHandlers.push(handler as (d: Buffer) => void);
        return originalOn(event as 'timeout', handler as () => void);
      });

      manager.handleConnection(fakeSocket);

      // Simulate UUID frame after 50ms
      setTimeout(() => {
        const uuidFrame = buildUuidFrame('1776111294.5');
        dataHandlers.forEach(h => h(uuidFrame));

        setTimeout(() => {
          expect(createSpy).toHaveBeenCalled();
          fakeSocket.destroy();
          done();
        }, 100);
      }, 50);
    });
  });

  describe('getStats', () => {
    it('returns zero active sessions initially', () => {
      const stats = manager.getStats();
      expect(stats.activeSessions).toBe(0);
      expect(stats.totalSessionsCreated).toBe(0);
    });
  });

  describe('getSessionSummaries', () => {
    it('returns empty array when no sessions', () => {
      expect(manager.getSessionSummaries()).toHaveLength(0);
    });
  });

  describe('terminateAll', () => {
    it('terminates with no active sessions without error', async () => {
      await expect(manager.terminateAll('test')).resolves.toBeUndefined();
    });
  });
});
