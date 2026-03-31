import http from 'http';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';

import { API_PORT, API_CORS_ORIGIN } from '../config.js';
import { readEnvFile } from '../env.js';
import {
  getAllRegisteredGroups,
  getMessagesSince,
  getAllTasks,
  getTasksForGroup,
  getTaskById,
  createTask,
  updateTask,
  deleteTask,
} from '../db.js';
import { addOutputObserver, removeOutputObserver } from '../index.js';
import type { OutputObserver } from '../index.js';
import { Channel, NewMessage, RegisteredGroup } from '../types.js';
import { registerChannel, ChannelOpts } from './registry.js';
import { logger } from '../logger.js';

// ---------------------------------------------------------------------------
// Zod schemas for input validation
// ---------------------------------------------------------------------------

const SendMessageSchema = z.object({
  groupJid: z.string().min(1),
  content: z.string().min(1).max(50_000),
  senderName: z.string().max(100).optional(),
});

const CreateTaskSchema = z.object({
  groupJid: z.string().min(1),
  prompt: z.string().min(1),
  schedule_type: z.enum(['cron', 'interval', 'once']),
  schedule_value: z.string().min(1),
  context_mode: z.enum(['group', 'isolated']).optional(),
  model: z.string().optional(),
});

const UpdateTaskSchema = z.object({
  prompt: z.string().min(1).optional(),
  schedule_value: z.string().min(1).optional(),
  status: z.enum(['active', 'paused']).optional(),
});

const WsSubscribeSchema = z.object({
  type: z.literal('subscribe'),
  groupJid: z.string().min(1),
});

const WsSendMessageSchema = z.object({
  type: z.literal('send_message'),
  groupJid: z.string().min(1),
  content: z.string().min(1).max(50_000),
  senderName: z.string().max(100).optional(),
});

const WsMessageSchema = z.discriminatedUnion('type', [
  WsSubscribeSchema,
  z.object({ type: z.literal('unsubscribe'), groupJid: z.string().min(1) }),
  WsSendMessageSchema,
  z.object({ type: z.literal('ping') }),
]);

// ---------------------------------------------------------------------------
// Rate limiter (token bucket per IP)
// ---------------------------------------------------------------------------

interface Bucket {
  tokens: number;
  lastRefill: number;
}

class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly maxTokens: number;
  private readonly refillRate: number; // tokens per second

  constructor(maxTokens: number, refillRate: number) {
    this.maxTokens = maxTokens;
    this.refillRate = refillRate;
    // Cleanup stale buckets every 5 minutes
    setInterval(() => {
      const cutoff = Date.now() - 300_000;
      for (const [ip, bucket] of this.buckets) {
        if (bucket.lastRefill < cutoff) this.buckets.delete(ip);
      }
    }, 300_000).unref();
  }

  consume(ip: string): boolean {
    const now = Date.now();
    let bucket = this.buckets.get(ip);
    if (!bucket) {
      bucket = { tokens: this.maxTokens, lastRefill: now };
      this.buckets.set(ip, bucket);
    }
    // Refill
    const elapsed = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(
      this.maxTokens,
      bucket.tokens + elapsed * this.refillRate,
    );
    bucket.lastRefill = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

// ---------------------------------------------------------------------------
// ApiChannel
// ---------------------------------------------------------------------------

interface ClientState {
  subscribedGroups: Set<string>;
  alive: boolean;
}

const startTime = Date.now();

export class ApiChannel implements Channel {
  name = 'api';

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private clients = new Map<WebSocket, ClientState>();
  private subscriptions = new Map<string, Set<WebSocket>>();
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private observer: OutputObserver | null = null;
  private apiKey: string;
  private opts: ChannelOpts;
  private restLimiter = new RateLimiter(60, 1); // 60 req/min
  private wsLimiter = new RateLimiter(60, 1); // 60 msg/min

  constructor(opts: ChannelOpts, apiKey: string) {
    this.opts = opts;
    this.apiKey = apiKey;
  }

  async connect(): Promise<void> {
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    this.server = server;

    this.wss = new WebSocketServer({ noServer: true });

    // Handle WebSocket upgrade manually for auth
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(
        req.url || '/',
        `http://${req.headers.host || 'localhost'}`,
      );

      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      const token = url.searchParams.get('token');
      if (!token || !this.verifyToken(token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.wss!.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (ws) => this.handleWsConnection(ws));

    // Heartbeat: ping every 30s, terminate if no pong in 10s
    this.heartbeatInterval = setInterval(() => {
      for (const [ws, state] of this.clients) {
        if (!state.alive) {
          this.removeClient(ws);
          ws.terminate();
          continue;
        }
        state.alive = false;
        ws.ping();
      }
    }, 30_000);
    this.heartbeatInterval.unref();

    // Subscribe to output observer
    this.observer = (groupJid, text, event) => {
      const subs = this.subscriptions.get(groupJid);
      if (!subs || subs.size === 0) return;

      let msg: object;
      switch (event) {
        case 'output':
          msg = {
            type: 'agent_output',
            groupJid,
            text,
            timestamp: new Date().toISOString(),
          };
          break;
        case 'done':
          msg = { type: 'agent_done', groupJid };
          break;
        case 'error':
          msg = { type: 'agent_error', groupJid, error: text };
          break;
        case 'typing_start':
          msg = { type: 'typing', groupJid, isTyping: true };
          break;
        case 'typing_stop':
          msg = { type: 'typing', groupJid, isTyping: false };
          break;
        default:
          return;
      }

      const payload = JSON.stringify(msg);
      for (const ws of subs) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(payload);
        }
      }
    };
    addOutputObserver(this.observer);

    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      server.listen(API_PORT, () => {
        logger.info({ port: API_PORT }, 'API server listening');
        resolve();
      });
    });
  }

  async sendMessage(_jid: string, _text: string): Promise<void> {
    // No-op: output reaches WS clients via the output observer, not channel routing.
  }

  isConnected(): boolean {
    return this.server?.listening === true;
  }

  ownsJid(_jid: string): boolean {
    return false; // Observer-only channel — does not own any JIDs.
  }

  async disconnect(): Promise<void> {
    if (this.observer) {
      removeOutputObserver(this.observer);
      this.observer = null;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    // Close all WebSocket connections gracefully
    for (const [ws] of this.clients) {
      ws.close(1001, 'Server shutting down');
    }
    this.clients.clear();
    this.subscriptions.clear();
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    logger.info('API server stopped');
  }

  // -------------------------------------------------------------------------
  // HTTP handling
  // -------------------------------------------------------------------------

  private handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const url = new URL(
      req.url || '/',
      `http://${req.headers.host || 'localhost'}`,
    );
    const method = req.method || 'GET';
    const path = url.pathname;

    // CORS headers on every response
    this.setCors(res);
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health — no auth required
    if (method === 'GET' && path === '/health') {
      this.json(res, 200, {
        status: 'ok',
        uptime: Math.floor((Date.now() - startTime) / 1000),
        wsClients: this.clients.size,
      });
      return;
    }

    // Auth check
    if (!this.checkHttpAuth(req)) {
      this.json(res, 401, { error: 'Unauthorized' });
      return;
    }

    // Rate limit
    const ip = (req.socket.remoteAddress || '127.0.0.1').replace('::ffff:', '');
    if (!this.restLimiter.consume(ip)) {
      this.json(res, 429, { error: 'Rate limit exceeded' });
      return;
    }

    // Route
    try {
      if (method === 'GET' && path === '/api/groups') {
        return this.handleListGroups(res);
      }
      // GET /api/groups/:jid/messages — jid is URL-encoded
      const messagesMatch = path.match(/^\/api\/groups\/([^/]+)\/messages$/);
      if (method === 'GET' && messagesMatch) {
        return this.handleGetMessages(
          decodeURIComponent(messagesMatch[1]),
          url,
          res,
        );
      }
      if (method === 'POST' && path === '/api/messages') {
        return this.handleSendMessage(req, res);
      }
      if (method === 'GET' && path === '/api/tasks') {
        return this.handleListTasks(url, res);
      }
      if (method === 'POST' && path === '/api/tasks') {
        return this.handleCreateTask(req, res);
      }
      const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        if (method === 'PATCH') return this.handleUpdateTask(taskId, req, res);
        if (method === 'DELETE') return this.handleDeleteTask(taskId, res);
      }

      this.json(res, 404, { error: 'Not found' });
    } catch (err) {
      logger.error({ err, path }, 'API handler error');
      this.json(res, 500, { error: 'Internal server error' });
    }
  }

  private handleListGroups(res: http.ServerResponse): void {
    const groups = getAllRegisteredGroups();
    const result = Object.entries(groups).map(([jid, g]) => ({
      jid,
      name: g.name,
      folder: g.folder,
      isMain: g.isMain || false,
    }));
    this.json(res, 200, result);
  }

  private handleGetMessages(
    jid: string,
    url: URL,
    res: http.ServerResponse,
  ): void {
    const groups = getAllRegisteredGroups();
    if (!groups[jid]) {
      this.json(res, 404, { error: 'Group not found' });
      return;
    }
    const since = url.searchParams.get('since') || '';
    const limit = Math.min(
      parseInt(url.searchParams.get('limit') || '100', 10) || 100,
      500,
    );
    const messages = getMessagesSince(jid, since, '', limit);
    this.json(res, 200, messages);
  }

  private handleSendMessage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(
      req,
      (body) => {
        const parsed = SendMessageSchema.safeParse(body);
        if (!parsed.success) {
          this.json(res, 400, {
            error: 'Validation failed',
            details: parsed.error.issues,
          });
          return;
        }
        const { groupJid, content, senderName } = parsed.data;

        const groups = getAllRegisteredGroups();
        if (!groups[groupJid]) {
          this.json(res, 404, { error: 'Group not found' });
          return;
        }

        const msgId = `api-${crypto.randomUUID()}`;
        const msg: NewMessage = {
          id: msgId,
          chat_jid: groupJid,
          sender: 'api-user',
          sender_name: senderName || 'API',
          content,
          timestamp: new Date().toISOString(),
          is_from_me: false,
          is_bot_message: false,
        };

        this.opts.onMessage(groupJid, msg);
        this.json(res, 202, { messageId: msgId, status: 'queued' });
      },
      res,
    );
  }

  private handleListTasks(url: URL, res: http.ServerResponse): void {
    const groupFolder = url.searchParams.get('groupFolder');
    const tasks = groupFolder ? getTasksForGroup(groupFolder) : getAllTasks();
    this.json(res, 200, tasks);
  }

  private handleCreateTask(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(
      req,
      (body) => {
        const parsed = CreateTaskSchema.safeParse(body);
        if (!parsed.success) {
          this.json(res, 400, {
            error: 'Validation failed',
            details: parsed.error.issues,
          });
          return;
        }
        const {
          groupJid,
          prompt,
          schedule_type,
          schedule_value,
          context_mode,
          model,
        } = parsed.data;

        const groups = getAllRegisteredGroups();
        if (!groups[groupJid]) {
          this.json(res, 404, { error: 'Group not found' });
          return;
        }
        const group = groups[groupJid];

        const taskId = crypto.randomUUID();
        const now = new Date().toISOString();

        createTask({
          id: taskId,
          group_folder: group.folder,
          chat_jid: groupJid,
          prompt,
          schedule_type,
          schedule_value,
          context_mode: context_mode || 'isolated',
          next_run: now,
          status: 'active',
          created_at: now,
          model,
        });

        this.json(res, 201, { taskId, status: 'created' });
      },
      res,
    );
  }

  private handleUpdateTask(
    taskId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(
      req,
      (body) => {
        const parsed = UpdateTaskSchema.safeParse(body);
        if (!parsed.success) {
          this.json(res, 400, {
            error: 'Validation failed',
            details: parsed.error.issues,
          });
          return;
        }

        const task = getTaskById(taskId);
        if (!task) {
          this.json(res, 404, { error: 'Task not found' });
          return;
        }

        const updates: Record<string, string> = {};
        if (parsed.data.prompt) updates.prompt = parsed.data.prompt;
        if (parsed.data.schedule_value)
          updates.schedule_value = parsed.data.schedule_value;
        if (parsed.data.status) updates.status = parsed.data.status;
        updateTask(taskId, updates);

        this.json(res, 200, { taskId, status: 'updated' });
      },
      res,
    );
  }

  private handleDeleteTask(taskId: string, res: http.ServerResponse): void {
    const task = getTaskById(taskId);
    if (!task) {
      this.json(res, 404, { error: 'Task not found' });
      return;
    }
    deleteTask(taskId);
    this.json(res, 200, { taskId, status: 'deleted' });
  }

  // -------------------------------------------------------------------------
  // WebSocket handling
  // -------------------------------------------------------------------------

  private handleWsConnection(ws: WebSocket): void {
    const state: ClientState = { subscribedGroups: new Set(), alive: true };
    this.clients.set(ws, state);
    logger.info({ clients: this.clients.size }, 'WS client connected');

    ws.on('pong', () => {
      state.alive = true;
    });

    ws.on('message', (raw) => {
      let data: unknown;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        this.wsSend(ws, { type: 'error', message: 'Invalid JSON' });
        return;
      }

      const parsed = WsMessageSchema.safeParse(data);
      if (!parsed.success) {
        this.wsSend(ws, {
          type: 'error',
          message: 'Invalid message',
          details: parsed.error.issues,
        });
        return;
      }

      const msg = parsed.data;
      switch (msg.type) {
        case 'ping':
          this.wsSend(ws, { type: 'pong' });
          break;

        case 'subscribe': {
          const groups = getAllRegisteredGroups();
          if (!groups[msg.groupJid]) {
            this.wsSend(ws, {
              type: 'error',
              message: `Unknown group: ${msg.groupJid}`,
            });
            return;
          }
          state.subscribedGroups.add(msg.groupJid);
          if (!this.subscriptions.has(msg.groupJid)) {
            this.subscriptions.set(msg.groupJid, new Set());
          }
          this.subscriptions.get(msg.groupJid)!.add(ws);
          this.wsSend(ws, { type: 'subscribed', groupJid: msg.groupJid });
          break;
        }

        case 'unsubscribe':
          state.subscribedGroups.delete(msg.groupJid);
          this.subscriptions.get(msg.groupJid)?.delete(ws);
          this.wsSend(ws, { type: 'unsubscribed', groupJid: msg.groupJid });
          break;

        case 'send_message': {
          // Rate limit WS sends
          const ip =
            (ws as unknown as { _socket?: { remoteAddress?: string } })._socket
              ?.remoteAddress || '127.0.0.1';
          if (!this.wsLimiter.consume(ip.replace('::ffff:', ''))) {
            this.wsSend(ws, { type: 'error', message: 'Rate limit exceeded' });
            return;
          }

          const groups = getAllRegisteredGroups();
          if (!groups[msg.groupJid]) {
            this.wsSend(ws, {
              type: 'error',
              message: `Unknown group: ${msg.groupJid}`,
            });
            return;
          }

          const msgId = `api-${crypto.randomUUID()}`;
          const newMsg: NewMessage = {
            id: msgId,
            chat_jid: msg.groupJid,
            sender: 'api-user',
            sender_name: msg.senderName || 'API',
            content: msg.content,
            timestamp: new Date().toISOString(),
            is_from_me: false,
            is_bot_message: false,
          };
          this.opts.onMessage(msg.groupJid, newMsg);
          this.wsSend(ws, {
            type: 'message_queued',
            groupJid: msg.groupJid,
            messageId: msgId,
          });
          break;
        }
      }
    });

    ws.on('close', () => {
      this.removeClient(ws);
      logger.info({ clients: this.clients.size }, 'WS client disconnected');
    });

    ws.on('error', (err) => {
      logger.error({ err }, 'WS client error');
      this.removeClient(ws);
    });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private removeClient(ws: WebSocket): void {
    const state = this.clients.get(ws);
    if (state) {
      for (const jid of state.subscribedGroups) {
        this.subscriptions.get(jid)?.delete(ws);
      }
    }
    this.clients.delete(ws);
  }

  private verifyToken(token: string): boolean {
    // Constant-time comparison to prevent timing attacks
    if (token.length !== this.apiKey.length) return false;
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(this.apiKey));
  }

  private checkHttpAuth(req: http.IncomingMessage): boolean {
    const header = req.headers['authorization'];
    if (!header) return false;
    const parts = header.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') return false;
    return this.verifyToken(parts[1]);
  }

  private setCors(res: http.ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', API_CORS_ORIGIN);
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PATCH, DELETE, OPTIONS',
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type',
    );
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  private json(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  private wsSend(ws: WebSocket, data: object): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  private readBody(
    req: http.IncomingMessage,
    cb: (body: unknown) => void,
    res: http.ServerResponse,
  ): void {
    const chunks: Buffer[] = [];
    let size = 0;
    const maxSize = 1_048_576; // 1MB

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxSize) {
        this.json(res, 413, { error: 'Request body too large' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        cb(body);
      } catch {
        this.json(res, 400, { error: 'Invalid JSON body' });
      }
    });

    req.on('error', (err) => {
      logger.error({ err }, 'Request body read error');
      this.json(res, 500, { error: 'Internal server error' });
    });
  }
}

// ---------------------------------------------------------------------------
// Self-registration
// ---------------------------------------------------------------------------

registerChannel('api', (opts: ChannelOpts) => {
  const envVars = readEnvFile(['API_KEY']);
  const apiKey = process.env.API_KEY || envVars.API_KEY || '';
  if (!apiKey) {
    logger.info('API channel: API_KEY not set — HTTP/WS server disabled');
    return null;
  }
  return new ApiChannel(opts, apiKey);
});
