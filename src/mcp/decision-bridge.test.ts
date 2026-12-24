/**
 * Tests for the decision bridge — real sockets, both halves.
 */

import { describe, it, expect, mock } from 'bun:test';
import {
  DecisionBridgeServer,
  requestBridgeDecision,
  requestAgentAction,
  sendPromptNotice,
  bridgeSocketPath,
  type BridgeRequest,
  type BridgeResponse,
  type AgentActionRequest,
} from './decision-bridge.js';

const PLAN_REQUEST: BridgeRequest = {
  kind: 'plan_approval',
  toolName: 'ExitPlanMode',
  input: { plan: 'Step 1: do the thing' },
};

describe('DecisionBridge', () => {
  it('round-trips an approval decision over a real socket', async () => {
    const seen: BridgeRequest[] = [];
    const server = await DecisionBridgeServer.create(async (req) => {
      seen.push(req as BridgeRequest);
      return { behavior: 'allow', updatedInput: req.input };
    });
    try {
      const decision = await requestBridgeDecision(server.path, PLAN_REQUEST, 5000);
      expect(decision).toEqual({ behavior: 'allow', updatedInput: { plan: 'Step 1: do the thing' } });
      expect(seen).toEqual([PLAN_REQUEST]);
    } finally {
      await server.close();
    }
  });

  it('round-trips a question decision with answers in updatedInput', async () => {
    const server = await DecisionBridgeServer.create(async (req) => ({
      behavior: 'allow',
      updatedInput: { ...req.input, answers: { 'Red or blue?': 'Blue' } },
    }));
    try {
      const decision = await requestBridgeDecision(
        server.path,
        { kind: 'question', toolName: 'AskUserQuestion', input: { questions: [] } },
        5000
      );
      expect(decision.behavior).toBe('allow');
      expect((decision.updatedInput as { answers: unknown }).answers).toEqual({ 'Red or blue?': 'Blue' });
    } finally {
      await server.close();
    }
  });

  it('serves multiple sequential requests', async () => {
    let n = 0;
    const server = await DecisionBridgeServer.create(async () => ({
      behavior: (++n % 2 ? 'allow' : 'deny') as BridgeResponse['behavior'],
    }));
    try {
      expect((await requestBridgeDecision(server.path, PLAN_REQUEST, 5000)).behavior).toBe('allow');
      expect((await requestBridgeDecision(server.path, PLAN_REQUEST, 5000)).behavior).toBe('deny');
      expect((await requestBridgeDecision(server.path, PLAN_REQUEST, 5000)).behavior).toBe('allow');
    } finally {
      await server.close();
    }
  });

  it('client times out when the handler never answers', async () => {
    const server = await DecisionBridgeServer.create(
      () => new Promise<BridgeResponse>(() => {}) // never resolves
    );
    try {
      await expect(requestBridgeDecision(server.path, PLAN_REQUEST, 150)).rejects.toThrow(/timed out/);
    } finally {
      await server.close();
    }
  });

  it('client rejects when nothing listens on the path', async () => {
    await expect(
      requestBridgeDecision(bridgeSocketPath(), PLAN_REQUEST, 1000)
    ).rejects.toThrow();
  });

  it('turns a throwing handler into a deny with the error message', async () => {
    const server = await DecisionBridgeServer.create(async () => {
      throw new Error('handler exploded');
    });
    try {
      const decision = await requestBridgeDecision(server.path, PLAN_REQUEST, 5000);
      expect(decision.behavior).toBe('deny');
      expect(decision.message).toContain('handler exploded');
    } finally {
      await server.close();
    }
  });

  it('denies malformed requests instead of crashing', async () => {
    const server = await DecisionBridgeServer.create(async () => ({ behavior: 'allow' }));
    try {
      const { createConnection } = await import('node:net');
      const decision = await new Promise<BridgeResponse>((resolve, reject) => {
        const socket = createConnection(server.path, () => {
          socket.write('this is not json\n');
        });
        let buf = '';
        socket.on('data', (c) => {
          buf += c.toString();
          if (buf.includes('\n')) {
            socket.destroy();
            resolve(JSON.parse(buf.slice(0, buf.indexOf('\n'))) as BridgeResponse);
          }
        });
        socket.on('error', reject);
      });
      expect(decision.behavior).toBe('deny');
      expect(decision.message).toContain('Malformed');
    } finally {
      await server.close();
    }
  });

  it('close() releases the socket path for reuse', async () => {
    const server = await DecisionBridgeServer.create(async () => ({ behavior: 'allow' }));
    const path = server.path;
    await server.close();
    await expect(requestBridgeDecision(path, PLAN_REQUEST, 500)).rejects.toThrow();
  });

});

describe('DecisionBridge - agent actions', () => {
  it('round-trips an agent_action request/response over the same wire', async () => {
    const seen: AgentActionRequest[] = [];
    const server = await DecisionBridgeServer.create(async (req) => {
      seen.push(req as AgentActionRequest);
      return { ok: true, result: { status: 'saved', echoed: req.input } };
    });
    try {
      const response = await requestAgentAction(
        server.path,
        { kind: 'agent_action', action: 'remember_fact', input: { text: 'a fact' } },
        5000,
      );
      expect(response).toEqual({ ok: true, result: { status: 'saved', echoed: { text: 'a fact' } } });
      expect(seen).toEqual([{ kind: 'agent_action', action: 'remember_fact', input: { text: 'a fact' } }]);
    } finally {
      await server.close();
    }
  });

  it('a handler failure surfaces as a response, and a dead path rejects', async () => {
    const server = await DecisionBridgeServer.create(async () => {
      throw new Error('store exploded');
    });
    try {
      // Thrown handler errors ride the server's deny-shaped fallback; the
      // agent client must map that onto the tool contract so the model
      // always sees { ok: false, reason } — never an ok-less object.
      const response = await requestAgentAction(
        server.path,
        { kind: 'agent_action', action: 'list_memory', input: {} },
        5000,
      );
      expect(response.ok).toBe(false);
      expect(response.reason).toContain('store exploded');
    } finally {
      await server.close();
    }
    await expect(
      requestAgentAction(bridgeSocketPath(), { kind: 'agent_action', action: 'list_memory', input: {} }, 300),
    ).rejects.toThrow();
  });
});

describe('DecisionBridge - client disconnect aborts the handler', () => {
  it('signals abort when the client times out before a decision', async () => {
    let aborted = false;
    let sawSignal: AbortSignal | null = null;
    const server = await DecisionBridgeServer.create(
      (_req, signal) =>
        new Promise<BridgeResponse>(() => {
          sawSignal = signal;
          signal.addEventListener('abort', () => { aborted = true; });
        })
    );
    try {
      await expect(requestBridgeDecision(server.path, PLAN_REQUEST, 150)).rejects.toThrow(/timed out/);
      // The client destroyed its socket; the server must abort the parked handler
      await new Promise(r => setTimeout(r, 100));
      expect(sawSignal).not.toBeNull();
      expect(aborted).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('does not abort when the handler already responded', async () => {
    let aborted = false;
    const server = await DecisionBridgeServer.create(async (_req, signal) => {
      signal.addEventListener('abort', () => { aborted = true; });
      return { behavior: 'allow' };
    });
    try {
      await requestBridgeDecision(server.path, PLAN_REQUEST, 5000);
      await new Promise(r => setTimeout(r, 100));
      expect(aborted).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('keeps the socket path under the unix sun_path limit', async () => {
    // macOS caps sun_path at 104 bytes and silently truncates over-long
    // paths on bind/connect — cleanup then misses the real file.
    const path = bridgeSocketPath();
    expect(path.length).toBeLessThan(104);
    if (process.platform !== 'win32') {
      const { rm } = await import('node:fs/promises');
      const { join } = await import('node:path');
      await rm(join(path, '..'), { recursive: true, force: true });
    }
  });
});

describe('DecisionBridge - oversize request cap', () => {
  it('drops a connection that streams more than the request cap without a newline', async () => {
    const handler = mock(async () => ({ behavior: 'allow' as const }));
    const server = await DecisionBridgeServer.create(handler);
    try {
      const { createConnection } = await import('node:net');
      // Flood past MAX_BRIDGE_REQUEST_BYTES with no newline, THEN a newline.
      // With the cap the server severs the connection mid-flood, so no
      // response can ever arrive; without it the completed giant line would
      // come back as a "Malformed bridge request" deny. (Bun's client does
      // not reliably surface the peer destroy while its own write buffer is
      // full, so the assertion is response-silence, not a close event.)
      const gotResponse = await new Promise<boolean>((resolve) => {
        const socket = createConnection(server.path, () => {
          socket.write('x'.repeat(2 * 1024 * 1024));
          socket.write('\n');
        });
        const timer = setTimeout(() => {
          socket.destroy();
          resolve(false);
        }, 2000);
        socket.on('data', () => {
          clearTimeout(timer);
          socket.destroy();
          resolve(true);
        });
        socket.on('error', () => {});
      });
      expect(gotResponse).toBe(false);
      expect(handler).not.toHaveBeenCalled();

      // The server survives the flood: a well-formed request on a fresh
      // connection still round-trips.
      const decision = await requestBridgeDecision(server.path, PLAN_REQUEST, 2000);
      expect(decision.behavior).toBe('allow');
    } finally {
      await server.close();
    }
  });
});

describe('sendPromptNotice', () => {
  const notice = { kind: 'prompt_closed' as const, input: { postId: 'p1', text: 'done', outcome: 'allowed' as const } };

  it('delivers the notice and resolves on acknowledgement', async () => {
    const seen: unknown[] = [];
    const server = await DecisionBridgeServer.create(async (req) => {
      seen.push(req);
      return { ok: true };
    });
    try {
      await sendPromptNotice(server.path, notice);
      expect(seen).toEqual([notice]);
    } finally {
      await server.close();
    }
  });

  it('never throws when the bot is not listening', async () => {
    await expect(sendPromptNotice('/tmp/no-such-bridge.sock', notice)).resolves.toBeUndefined();
  });
});
