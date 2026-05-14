import * as net from 'net';
import { AudioSocketServer } from '../../src/server/AudioSocketServer';
import { SessionManager } from '../../src/session/SessionManager';
import {
  buildHeader,
  buildAudioFrame,
  MSG_UUID,
  FRAME_BYTES,
} from '../../src/audio/AudioSocketProtocol';

const TEST_PORT = 19093; // distinct from main port

function connectClient(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => resolve(socket));
    socket.once('error', reject);
  });
}

function sendUuidFrame(socket: net.Socket, uuid: string): void {
  const payload = Buffer.alloc(16, 0);
  payload.write(uuid.slice(0, 16), 0, 'utf8');
  const header = buildHeader(MSG_UUID, payload.length);
  socket.write(Buffer.concat([header, payload]));
}

describe('AudioSocketServer (integration)', () => {
  let server: AudioSocketServer;
  let manager: SessionManager;

  beforeAll(async () => {
    manager = new SessionManager();

    // Spy on handleConnection to avoid real session startup (VAD/TTS init)
    jest.spyOn(manager, 'handleConnection').mockImplementation((socket: net.Socket) => {
      // Read and discard data, close after 100ms
      socket.resume();
      setTimeout(() => socket.destroy(), 100);
    });

    // Override port for tests
    process.env.AUDIOSOCKET_PORT = String(TEST_PORT);
    // Re-import config after env change — we need a fresh instance
    jest.resetModules();
    const { AudioSocketServer: AS } = await import('../../src/server/AudioSocketServer');
    server = new AS(manager);
    await server.listen();
  });

  afterAll(async () => {
    await server.close();
    jest.restoreAllMocks();
  });

  it('accepts TCP connections', async () => {
    const socket = await connectClient(TEST_PORT);
    expect(socket.connecting).toBe(false);
    socket.destroy();
  });

  it('calls SessionManager.handleConnection for each connection', async () => {
    const handleSpy = manager.handleConnection as jest.Mock;
    const before = handleSpy.mock.calls.length;

    const socket = await connectClient(TEST_PORT);
    await new Promise(r => setTimeout(r, 50));
    socket.destroy();

    expect(handleSpy.mock.calls.length).toBeGreaterThan(before);
  });

  it('handles multiple simultaneous connections', async () => {
    const sockets = await Promise.all([
      connectClient(TEST_PORT),
      connectClient(TEST_PORT),
      connectClient(TEST_PORT),
    ]);

    await new Promise(r => setTimeout(r, 50));
    sockets.forEach(s => s.destroy());
  });
});
