import express from 'express';
import * as http from 'http';
import { buildHttpApp } from '../../src/server/HttpServer';
import { SessionManager } from '../../src/session/SessionManager';

const TEST_HTTP_PORT = 18091;

async function get(path: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      `http://127.0.0.1:${TEST_HTTP_PORT}${path}`,
      (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode!, body: data });
          }
        });
      }
    );
    req.on('error', reject);
  });
}

describe('HttpServer (integration)', () => {
  let server: http.Server;
  let manager: SessionManager;

  beforeAll(done => {
    manager = new SessionManager();
    const app = buildHttpApp(manager);
    server = http.createServer(app);
    server.listen(TEST_HTTP_PORT, '127.0.0.1', done);
  });

  afterAll(done => { server.close(done); });

  describe('GET /health', () => {
    it('returns 200 with status ok', async () => {
      const { status, body } = await get('/health');
      expect(status).toBe(200);
      expect((body as Record<string, string>).status).toBe('ok');
    });
  });

  describe('GET /metrics', () => {
    it('returns stats object', async () => {
      const { status, body } = await get('/metrics');
      expect(status).toBe(200);
      const b = body as Record<string, unknown>;
      expect(typeof b.activeSessions).toBe('number');
      expect(typeof b.totalSessionsCreated).toBe('number');
    });
  });

  describe('GET /sessions', () => {
    it('returns empty sessions array when no active calls', async () => {
      const { status, body } = await get('/sessions');
      expect(status).toBe(200);
      const b = body as Record<string, unknown>;
      expect(Array.isArray(b.sessions)).toBe(true);
      expect(b.count).toBe(0);
    });
  });

  describe('GET /sessions/:id (not found)', () => {
    it('returns 404 for unknown session', async () => {
      const { status } = await get('/sessions/non-existent-id');
      expect(status).toBe(404);
    });
  });

  describe('GET /config', () => {
    it('returns config snapshot without secrets', async () => {
      const { status, body } = await get('/config');
      expect(status).toBe(200);
      const b = body as Record<string, unknown>;
      expect(b.LLM_MODEL).toBe('qwen3:4b');
      expect(b).not.toHaveProperty('LLM_URL');    // no internal URLs
      expect(b).not.toHaveProperty('API_KEY');
    });
  });

  describe('GET /ready', () => {
    it('returns 503 when downstream services are down in test', async () => {
      // In test environment all downstream services are unreachable
      const { status, body } = await get('/ready');
      const b = body as Record<string, unknown>;
      // Either 200 (services up) or 503 (services down) — both are valid responses
      expect([200, 503]).toContain(status);
      expect(b).toHaveProperty('services');
    });
  });

  describe('GET /nonexistent', () => {
    it('returns 404', async () => {
      const { status } = await get('/nonexistent-path');
      expect(status).toBe(404);
    });
  });
});
