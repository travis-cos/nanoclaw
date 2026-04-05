import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import WebSocket from 'ws';
import type { AddressInfo } from 'net';

// Mock logger before any imports that use it
vi.mock('../logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
  },
}));

// Mock env — vi.hoisted ensures the variable exists before vi.mock runs
const mockEnv = vi.hoisted(() => ({}) as Record<string, string>);
vi.mock('../env.js', () => ({
  readEnvFile: vi.fn(() => ({ ...mockEnv })),
}));

// Mock config to use port 0 (OS-assigned) for tests
vi.mock('../config.js', () => ({
  API_PORT: 0,
  API_CORS_ORIGIN: '*',
}));

// Mock db functions
const mockGroups: Record<
  string,
  {
    name: string;
    folder: string;
    trigger: string;
    added_at: string;
    isMain?: boolean;
  }
> = {};
const mockMessages: unknown[] = [];
const mockTasks: unknown[] = [];

vi.mock('../db.js', () => ({
  getAllRegisteredGroups: vi.fn(() => ({ ...mockGroups })),
  getMessagesSince: vi.fn(() => [...mockMessages]),
  getAllTasks: vi.fn(() => [...mockTasks]),
  getTasksForGroup: vi.fn(() => [...mockTasks]),
  getTaskById: vi.fn((id: string) => mockTasks.find((t: any) => t.id === id)),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
}));

// Mock index.ts observer functions
const registeredObservers: Array<
  (jid: string, text: string, event: string) => void
> = [];
vi.mock('../index.js', () => ({
  addOutputObserver: vi.fn((fn: any) => registeredObservers.push(fn)),
  removeOutputObserver: vi.fn((fn: any) => {
    const i = registeredObservers.indexOf(fn);
    if (i >= 0) registeredObservers.splice(i, 1);
  }),
}));

import { ApiChannel } from './api.js';

const TEST_API_KEY = 'test-secret-key-12345';

function makeRequest(
  port: number,
  options: http.RequestOptions,
  body?: string,
): Promise<{
  statusCode: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { ...options, hostname: '127.0.0.1', port },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode!,
            body: Buffer.concat(chunks).toString(),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function authHeaders(): http.OutgoingHttpHeaders {
  return { authorization: `Bearer ${TEST_API_KEY}` };
}

function connectWs(port: number, token?: string): Promise<WebSocket> {
  const t = token ?? TEST_API_KEY;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${t}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function waitForMessage(ws: WebSocket): Promise<any> {
  return new Promise((resolve) => {
    ws.once('message', (data) => resolve(JSON.parse(data.toString())));
  });
}

describe('ApiChannel', () => {
  let channel: ApiChannel;
  let port: number;
  const capturedMessages: Array<{ jid: string; msg: any }> = [];

  const opts = {
    onMessage: vi.fn((jid: string, msg: any) =>
      capturedMessages.push({ jid, msg }),
    ),
    onChatMetadata: vi.fn(),
    registeredGroups: () => ({ ...mockGroups }),
  };

  beforeEach(async () => {
    capturedMessages.length = 0;
    registeredObservers.length = 0;
    Object.keys(mockGroups).forEach((k) => delete mockGroups[k]);
    mockMessages.length = 0;
    mockTasks.length = 0;
    vi.clearAllMocks();

    // Add a test group
    mockGroups['tg:123'] = {
      name: 'Test Group',
      folder: 'test-group',
      trigger: '@Andy',
      added_at: '2026-01-01T00:00:00Z',
      isMain: true,
    };

    channel = new ApiChannel(opts, TEST_API_KEY);
    await channel.connect();

    // Get the actual port (in case 3002 was in use)
    const server = (channel as any).server as http.Server;
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await channel.disconnect();
  });

  // -----------------------------------------------------------------------
  // Channel interface
  // -----------------------------------------------------------------------

  it('implements Channel interface correctly', () => {
    expect(channel.name).toBe('api');
    expect(channel.isConnected()).toBe(true);
    expect(channel.ownsJid('tg:123')).toBe(false);
    expect(channel.ownsJid('api:123')).toBe(false);
  });

  it('registers output observer on connect', () => {
    expect(registeredObservers.length).toBe(1);
  });

  it('removes output observer on disconnect', async () => {
    await channel.disconnect();
    expect(registeredObservers.length).toBe(0);
  });

  // -----------------------------------------------------------------------
  // Health endpoint (no auth)
  // -----------------------------------------------------------------------

  it('GET /health returns 200 without auth', async () => {
    const res = await makeRequest(port, { method: 'GET', path: '/health' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
  });

  // -----------------------------------------------------------------------
  // Auth
  // -----------------------------------------------------------------------

  it('rejects requests without auth', async () => {
    const res = await makeRequest(port, { method: 'GET', path: '/api/groups' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects requests with wrong token', async () => {
    const res = await makeRequest(port, {
      method: 'GET',
      path: '/api/groups',
      headers: { authorization: 'Bearer wrong-key' },
    });
    expect(res.statusCode).toBe(401);
  });

  // -----------------------------------------------------------------------
  // CORS
  // -----------------------------------------------------------------------

  it('responds to OPTIONS with CORS headers', async () => {
    const res = await makeRequest(port, {
      method: 'OPTIONS',
      path: '/api/groups',
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-methods']).toContain('POST');
  });

  // -----------------------------------------------------------------------
  // Groups
  // -----------------------------------------------------------------------

  it('GET /api/groups returns registered groups', async () => {
    const res = await makeRequest(port, {
      method: 'GET',
      path: '/api/groups',
      headers: authHeaders(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveLength(1);
    expect(body[0].jid).toBe('tg:123');
    expect(body[0].name).toBe('Test Group');
  });

  // -----------------------------------------------------------------------
  // Messages
  // -----------------------------------------------------------------------

  it('GET /api/groups/:jid/messages returns messages', async () => {
    mockMessages.push({
      id: 'msg-1',
      chat_jid: 'tg:123',
      sender: 'user1',
      sender_name: 'User',
      content: 'Hello',
      timestamp: '2026-01-01T00:00:00Z',
    });

    const jid = encodeURIComponent('tg:123');
    const res = await makeRequest(port, {
      method: 'GET',
      path: `/api/groups/${jid}/messages`,
      headers: authHeaders(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toHaveLength(1);
    expect(body[0].content).toBe('Hello');
  });

  it('GET /api/groups/:jid/messages returns 404 for unknown group', async () => {
    const jid = encodeURIComponent('tg:999');
    const res = await makeRequest(port, {
      method: 'GET',
      path: `/api/groups/${jid}/messages`,
      headers: authHeaders(),
    });
    expect(res.statusCode).toBe(404);
  });

  it('POST /api/messages queues a message', async () => {
    const res = await makeRequest(
      port,
      {
        method: 'POST',
        path: '/api/messages',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
      },
      JSON.stringify({ groupJid: 'tg:123', content: 'Hello from API' }),
    );
    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('queued');
    expect(body.messageId).toMatch(/^api-/);
    expect(capturedMessages).toHaveLength(1);
    expect(capturedMessages[0].msg.content).toBe('Hello from API');
  });

  it('POST /api/messages validates input', async () => {
    const res = await makeRequest(
      port,
      {
        method: 'POST',
        path: '/api/messages',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
      },
      JSON.stringify({ groupJid: 'tg:123' }), // missing content
    );
    expect(res.statusCode).toBe(400);
  });

  it('POST /api/messages rejects unknown group', async () => {
    const res = await makeRequest(
      port,
      {
        method: 'POST',
        path: '/api/messages',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
      },
      JSON.stringify({ groupJid: 'tg:999', content: 'Hello' }),
    );
    expect(res.statusCode).toBe(404);
  });

  // -----------------------------------------------------------------------
  // 404
  // -----------------------------------------------------------------------

  it('returns 404 for unknown routes', async () => {
    const res = await makeRequest(port, {
      method: 'GET',
      path: '/api/nonexistent',
      headers: authHeaders(),
    });
    expect(res.statusCode).toBe(404);
  });

  // -----------------------------------------------------------------------
  // WebSocket auth
  // -----------------------------------------------------------------------

  it('WS rejects invalid token', async () => {
    await expect(connectWs(port, 'bad-token')).rejects.toThrow();
  });

  it('WS accepts valid token', async () => {
    const ws = await connectWs(port);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  // -----------------------------------------------------------------------
  // WebSocket subscribe + output observer
  // -----------------------------------------------------------------------

  it('WS subscribe/unsubscribe', async () => {
    const ws = await connectWs(port);

    // Subscribe
    ws.send(JSON.stringify({ type: 'subscribe', groupJid: 'tg:123' }));
    const subMsg = await waitForMessage(ws);
    expect(subMsg.type).toBe('subscribed');
    expect(subMsg.groupJid).toBe('tg:123');

    // Unsubscribe
    ws.send(JSON.stringify({ type: 'unsubscribe', groupJid: 'tg:123' }));
    const unsubMsg = await waitForMessage(ws);
    expect(unsubMsg.type).toBe('unsubscribed');

    ws.close();
  });

  it('WS receives agent output via observer', async () => {
    const ws = await connectWs(port);

    // Subscribe to group
    ws.send(JSON.stringify({ type: 'subscribe', groupJid: 'tg:123' }));
    await waitForMessage(ws); // subscribed ack

    // Simulate agent output via the observer
    expect(registeredObservers.length).toBeGreaterThan(0);
    registeredObservers[0]('tg:123', 'Agent says hello', 'output');

    const outputMsg = await waitForMessage(ws);
    expect(outputMsg.type).toBe('agent_output');
    expect(outputMsg.groupJid).toBe('tg:123');
    expect(outputMsg.text).toBe('Agent says hello');
    expect(outputMsg.timestamp).toBeDefined();

    ws.close();
  });

  it('WS receives typing and done events', async () => {
    const ws = await connectWs(port);

    ws.send(JSON.stringify({ type: 'subscribe', groupJid: 'tg:123' }));
    await waitForMessage(ws); // subscribed ack

    registeredObservers[0]('tg:123', '', 'typing_start');
    const typingMsg = await waitForMessage(ws);
    expect(typingMsg.type).toBe('typing');
    expect(typingMsg.isTyping).toBe(true);

    registeredObservers[0]('tg:123', '', 'done');
    const doneMsg = await waitForMessage(ws);
    expect(doneMsg.type).toBe('agent_done');

    ws.close();
  });

  it('WS does not receive events for unsubscribed groups', async () => {
    const ws = await connectWs(port);

    // Don't subscribe to anything
    registeredObservers[0]('tg:123', 'Should not arrive', 'output');

    // Send a ping to verify the connection is alive and no output arrived
    ws.send(JSON.stringify({ type: 'ping' }));
    const msg = await waitForMessage(ws);
    expect(msg.type).toBe('pong');

    ws.close();
  });

  // -----------------------------------------------------------------------
  // WebSocket send_message
  // -----------------------------------------------------------------------

  it('WS send_message queues a message', async () => {
    const ws = await connectWs(port);

    ws.send(
      JSON.stringify({
        type: 'send_message',
        groupJid: 'tg:123',
        content: 'WS message',
      }),
    );

    const ack = await waitForMessage(ws);
    expect(ack.type).toBe('message_queued');
    expect(ack.messageId).toMatch(/^api-/);
    expect(capturedMessages).toHaveLength(1);
    expect(capturedMessages[0].msg.content).toBe('WS message');

    ws.close();
  });

  it('WS send_message rejects unknown group', async () => {
    const ws = await connectWs(port);

    ws.send(
      JSON.stringify({
        type: 'send_message',
        groupJid: 'tg:999',
        content: 'Should fail',
      }),
    );

    const errMsg = await waitForMessage(ws);
    expect(errMsg.type).toBe('error');

    ws.close();
  });

  // -----------------------------------------------------------------------
  // WebSocket ping/pong
  // -----------------------------------------------------------------------

  it('WS ping returns pong', async () => {
    const ws = await connectWs(port);

    ws.send(JSON.stringify({ type: 'ping' }));
    const msg = await waitForMessage(ws);
    expect(msg.type).toBe('pong');

    ws.close();
  });

  // -----------------------------------------------------------------------
  // WebSocket invalid messages
  // -----------------------------------------------------------------------

  it('WS rejects invalid JSON', async () => {
    const ws = await connectWs(port);

    ws.send('not json');
    const msg = await waitForMessage(ws);
    expect(msg.type).toBe('error');
    expect(msg.message).toBe('Invalid JSON');

    ws.close();
  });

  it('WS rejects unknown message types', async () => {
    const ws = await connectWs(port);

    ws.send(JSON.stringify({ type: 'unknown_type' }));
    const msg = await waitForMessage(ws);
    expect(msg.type).toBe('error');

    ws.close();
  });
});
