import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { execute, testEnvironment } from "@paperclipai/adapter-openclaw-gateway/server";
import {
  buildOpenClawGatewayConfig,
  parseOpenClawGatewayStdoutLine,
} from "@paperclipai/adapter-openclaw-gateway/ui";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

function buildContext(
  config: Record<string, unknown>,
  overrides?: Partial<AdapterExecutionContext>,
): AdapterExecutionContext {
  return {
    runId: "run-123",
    agent: {
      id: "agent-123",
      companyId: "company-123",
      name: "OpenClaw Gateway Agent",
      adapterType: "openclaw_gateway",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config,
    context: {
      taskId: "task-123",
      issueId: "issue-123",
      wakeReason: "issue_assigned",
      issueIds: ["issue-123"],
    },
    onLog: async () => {},
    ...overrides,
  };
}

async function createMockGatewayServer(options?: {
  waitPayload?: Record<string, unknown>;
}) {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  let agentPayload: Record<string, unknown> | null = null;

  wss.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "nonce-123" },
      }),
    );

    socket.on("message", (raw) => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      const frame = JSON.parse(text) as {
        type: string;
        id: string;
        method: string;
        params?: Record<string, unknown>;
      };

      if (frame.type !== "req") return;

      if (frame.method === "connect") {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              type: "hello-ok",
              protocol: 3,
              server: { version: "test", connId: "conn-1" },
              features: { methods: ["connect", "agent", "agent.wait"], events: ["agent"] },
              snapshot: { version: 1, ts: Date.now() },
              policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 30_000 },
            },
          }),
        );
        return;
      }

      if (frame.method === "agent") {
        agentPayload = frame.params ?? null;
        const runId =
          typeof frame.params?.idempotencyKey === "string"
            ? frame.params.idempotencyKey
            : "run-123";

        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              runId,
              status: "accepted",
              acceptedAt: Date.now(),
            },
          }),
        );

        socket.send(
          JSON.stringify({
            type: "event",
            event: "agent",
            payload: {
              runId,
              seq: 1,
              stream: "assistant",
              ts: Date.now(),
              data: { delta: "cha" },
            },
          }),
        );
        socket.send(
          JSON.stringify({
            type: "event",
            event: "agent",
            payload: {
              runId,
              seq: 2,
              stream: "assistant",
              ts: Date.now(),
              data: { delta: "chacha" },
            },
          }),
        );
        return;
      }

      if (frame.method === "agent.wait") {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: options?.waitPayload ?? {
              runId: frame.params?.runId,
              status: "ok",
              startedAt: 1,
              endedAt: 2,
            },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve test server address");
  }

  return {
    url: `ws://127.0.0.1:${address.port}`,
    getAgentPayload: () => agentPayload,
    close: async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type MockGatewayFrame = {
  type: string;
  id: string;
  method: string;
  params?: Record<string, unknown>;
};

async function createCustomGatewayServer(options?: {
  port?: number;
  waitPayload?: Record<string, unknown>;
  onFrame?: (args: {
    socket: WebSocket;
    frame: MockGatewayFrame;
    connectionNumber: number;
    agentRequestNumber: number;
    agentPayloads: Record<string, unknown>[];
    sendJson: (payload: unknown) => void;
  }) => boolean | void;
}) {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  const agentPayloads: Record<string, unknown>[] = [];
  let connectionNumber = 0;
  let agentRequestNumber = 0;
  let closed = false;
  let listeningClosed = false;

  wss.on("connection", (socket) => {
    connectionNumber += 1;
    const currentConnectionNumber = connectionNumber;

    socket.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "nonce-123" },
      }),
    );

    socket.on("message", (raw) => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      const frame = JSON.parse(text) as MockGatewayFrame;

      if (frame.type !== "req") return;

      const sendJson = (payload: unknown) => {
        socket.send(JSON.stringify(payload));
      };

      if (frame.method === "connect") {
        sendJson({
          type: "res",
          id: frame.id,
          ok: true,
          payload: {
            type: "hello-ok",
            protocol: 3,
            server: { version: "test", connId: `conn-${currentConnectionNumber}` },
            features: { methods: ["connect", "agent", "agent.wait"], events: ["agent", "shutdown"] },
            snapshot: { version: 1, ts: Date.now() },
            policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 30_000 },
          },
        });
        return;
      }

      if (frame.method === "agent") {
        agentRequestNumber += 1;
        if (frame.params) {
          agentPayloads.push(frame.params);
        }
      }

      const handled = options?.onFrame?.({
        socket,
        frame,
        connectionNumber: currentConnectionNumber,
        agentRequestNumber,
        agentPayloads,
        sendJson,
      });
      if (handled) return;

      if (frame.method === "agent") {
        const runId =
          typeof frame.params?.idempotencyKey === "string"
            ? frame.params.idempotencyKey
            : "run-123";

        sendJson({
          type: "res",
          id: frame.id,
          ok: true,
          payload: {
            runId,
            status: "accepted",
            acceptedAt: Date.now(),
          },
        });
        sendJson({
          type: "event",
          event: "agent",
          payload: {
            runId,
            seq: 1,
            stream: "assistant",
            ts: Date.now(),
            data: { delta: "ok" },
          },
        });
        return;
      }

      if (frame.method === "agent.wait") {
        sendJson({
          type: "res",
          id: frame.id,
          ok: true,
          payload: options?.waitPayload ?? {
            runId: frame.params?.runId,
            status: "ok",
            startedAt: 1,
            endedAt: 2,
          },
        });
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(options?.port ?? 0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve test server address");
  }

  return {
    url: `ws://127.0.0.1:${address.port}`,
    port: address.port,
    agentPayloads,
    getConnectionCount: () => connectionNumber,
    getAgentRequestCount: () => agentRequestNumber,
    stopListening: async () => {
      if (listeningClosed) return;
      listeningClosed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      if (!listeningClosed) {
        listeningClosed = true;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}

async function createMockGatewayServerWithPairing() {
  const server = createServer();
  const wss = new WebSocketServer({ server });

  let agentPayload: Record<string, unknown> | null = null;
  let approved = false;
  let pendingRequestId = "req-1";
  let lastSeenDeviceId: string | null = null;

  wss.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "nonce-123" },
      }),
    );

    socket.on("message", (raw) => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      const frame = JSON.parse(text) as {
        type: string;
        id: string;
        method: string;
        params?: Record<string, unknown>;
      };

      if (frame.type !== "req") return;

      if (frame.method === "connect") {
        const device = frame.params?.device as Record<string, unknown> | undefined;
        const deviceId = typeof device?.id === "string" ? device.id : null;
        if (deviceId) {
          lastSeenDeviceId = deviceId;
        }

        if (deviceId && !approved) {
          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: false,
              error: {
                code: "NOT_PAIRED",
                message: "pairing required",
                details: {
                  code: "PAIRING_REQUIRED",
                  requestId: pendingRequestId,
                  reason: "not-paired",
                },
              },
            }),
          );
          socket.close(1008, "pairing required");
          return;
        }

        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              type: "hello-ok",
              protocol: 3,
              server: { version: "test", connId: "conn-1" },
              features: {
                methods: ["connect", "agent", "agent.wait", "device.pair.list", "device.pair.approve"],
                events: ["agent"],
              },
              snapshot: { version: 1, ts: Date.now() },
              policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 30_000 },
            },
          }),
        );
        return;
      }

      if (frame.method === "device.pair.list") {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              pending: approved
                ? []
                : [
                    {
                      requestId: pendingRequestId,
                      deviceId: lastSeenDeviceId ?? "device-unknown",
                    },
                  ],
              paired: approved && lastSeenDeviceId ? [{ deviceId: lastSeenDeviceId }] : [],
            },
          }),
        );
        return;
      }

      if (frame.method === "device.pair.approve") {
        const requestId = frame.params?.requestId;
        if (requestId !== pendingRequestId) {
          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: false,
              error: { code: "INVALID_REQUEST", message: "unknown requestId" },
            }),
          );
          return;
        }
        approved = true;
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              requestId: pendingRequestId,
              device: {
                deviceId: lastSeenDeviceId ?? "device-unknown",
              },
            },
          }),
        );
        return;
      }

      if (frame.method === "agent") {
        agentPayload = frame.params ?? null;
        const runId =
          typeof frame.params?.idempotencyKey === "string"
            ? frame.params.idempotencyKey
            : "run-123";

        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              runId,
              status: "accepted",
              acceptedAt: Date.now(),
            },
          }),
        );
        socket.send(
          JSON.stringify({
            type: "event",
            event: "agent",
            payload: {
              runId,
              seq: 1,
              stream: "assistant",
              ts: Date.now(),
              data: { delta: "ok" },
            },
          }),
        );
        return;
      }

      if (frame.method === "agent.wait") {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              runId: frame.params?.runId,
              status: "ok",
              startedAt: 1,
              endedAt: 2,
            },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve test server address");
  }

  return {
    url: `ws://127.0.0.1:${address.port}`,
    getAgentPayload: () => agentPayload,
    close: async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(() => {
  // no global mocks
});

describe("openclaw gateway ui stdout parser", () => {
  it("parses assistant deltas from gateway event lines", () => {
    const ts = "2026-03-06T15:00:00.000Z";
    const line =
      '[openclaw-gateway:event] run=run-1 stream=assistant data={"delta":"hello"}';

    expect(parseOpenClawGatewayStdoutLine(line, ts)).toEqual([
      {
        kind: "assistant",
        ts,
        text: "hello",
        delta: true,
      },
    ]);
  });

  it("parses terminal gateway events as system metadata", () => {
    const ts = "2026-03-06T15:00:00.000Z";
    const line =
      '[openclaw-gateway:event] run=run-1 stream=terminal data={"terminalEvent":"openclaw_gateway_wait_error","error":"queue full"}';

    expect(parseOpenClawGatewayStdoutLine(line, ts)).toEqual([
      {
        kind: "system",
        ts,
        text: "openclaw_gateway_wait_error: queue full",
      },
    ]);
  });
});

describe("openclaw gateway adapter execute", () => {
  it("runs connect -> agent -> agent.wait and forwards wake payload", async () => {
    const gateway = await createMockGatewayServer();
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            payloadTemplate: {
              message: "wake now",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
            context: {
              taskId: "task-123",
              issueId: "issue-123",
              wakeReason: "issue_assigned",
              issueIds: ["issue-123"],
              paperclipWorkspace: {
                cwd: "/tmp/worktrees/pap-123",
                strategy: "git_worktree",
                branchName: "pap-123-test",
              },
              paperclipWorkspaces: [
                {
                  id: "workspace-1",
                  cwd: "/tmp/project",
                },
              ],
              paperclipRuntimeServiceIntents: [
                {
                  name: "preview",
                  lifecycle: "ephemeral",
                },
              ],
            },
          },
        ),
      );

      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.summary).toContain("chachacha");
      expect(result.provider).toBe("openclaw");

      const payload = gateway.getAgentPayload();
      expect(payload).toBeTruthy();
      expect(payload?.idempotencyKey).toBe("run-123");
      expect(payload?.sessionKey).toBe("agent:main:paperclip:issue:issue-123");
      expect(String(payload?.message ?? "")).toContain("wake now");
      expect(String(payload?.message ?? "")).toContain("PAPERCLIP_RUN_ID=run-123");
      expect(String(payload?.message ?? "")).toContain("PAPERCLIP_TASK_ID=task-123");

      expect(logs.some((entry) => entry.includes("[openclaw-gateway:event] run=run-123 stream=assistant"))).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  it("uses the run-scoped Paperclip API token instead of the shared claimed key file", async () => {
    const gateway = await createMockGatewayServer();
    const logs: string[] = [];
    const paperclipApiAuthToken = "header.payload.signature";

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            payloadTemplate: {
              message: "wake now",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
            paperclipApiAuthToken,
          },
        ),
      );

      expect(result.exitCode).toBe(0);

      const payload = gateway.getAgentPayload();
      expect(payload).toBeTruthy();
      expect(String(payload?.message ?? "")).toContain(`PAPERCLIP_API_KEY=${paperclipApiAuthToken}`);
      expect(String(payload?.message ?? "")).toContain("short-lived token for this run");
      expect(String(payload?.message ?? "")).not.toContain("PAPERCLIP_API_KEY=<token from");
      expect(String(payload?.message ?? "")).not.toContain("Load PAPERCLIP_API_KEY from");
      expect(payload?.paperclip).toEqual(
        expect.objectContaining({
          apiKey: paperclipApiAuthToken,
        }),
      );

      const outboundPayloadLog = logs.find((entry) => entry.includes("[openclaw-gateway] outbound payload (redacted):"));
      expect(outboundPayloadLog).toBeTruthy();
      expect(outboundPayloadLog).not.toContain(paperclipApiAuthToken);
      expect(outboundPayloadLog).toContain("[redacted len=");
    } finally {
      await gateway.close();
    }
  });

  it("routes run-scoped sessions through the configured non-main agent", async () => {
    const gateway = await createMockGatewayServer();

    try {
      const result = await execute(
        buildContext({
          url: gateway.url,
          agentId: "hoe",
          gatewayCode: "infra",
          sessionKeyStrategy: "run",
          headers: {
            "x-openclaw-token": "gateway-token",
          },
          waitTimeoutMs: 2000,
        }),
      );

      expect(result.exitCode).toBe(0);
      expect(result.sessionId).toBe("agent:hoe:gateway:infra:paperclip:run:run-123");

      const payload = gateway.getAgentPayload();
      expect(payload).toBeTruthy();
      expect(payload?.agentId).toBe("hoe");
      expect(payload?.sessionKey).toBe("agent:hoe:gateway:infra:paperclip:run:run-123");
    } finally {
      await gateway.close();
    }
  });

  it("fails fast when outbound agent routing is internally inconsistent", async () => {
    const gateway = await createMockGatewayServer();
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            agentId: "hoe",
            gatewayCode: "infra",
            sessionKeyStrategy: "run",
            payloadTemplate: {
              agentId: "main",
            },
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("openclaw_gateway_session_key_agent_mismatch");
      expect(result.errorMessage).toContain('session key routes to agent "hoe"');
      expect(result.errorMessage).toContain('outbound request targets agent "main"');
      expect(gateway.getAgentPayload()).toBeNull();
      expect(logs.some((entry) => entry.includes("session key routes to agent"))).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  it("fails fast when url is missing", async () => {
    const result = await execute(buildContext({}));
    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("openclaw_gateway_url_missing");
  });

  it("returns adapter-managed runtime services from gateway result meta", async () => {
    const gateway = await createMockGatewayServer({
      waitPayload: {
        runId: "run-123",
        status: "ok",
        startedAt: 1,
        endedAt: 2,
        meta: {
          runtimeServices: [
            {
              name: "preview",
              scopeType: "run",
              url: "https://preview.example/run-123",
              providerRef: "sandbox-123",
              lifecycle: "ephemeral",
            },
          ],
        },
      },
    });

    try {
      const result = await execute(
        buildContext({
          url: gateway.url,
          headers: {
            "x-openclaw-token": "gateway-token",
          },
          waitTimeoutMs: 2000,
        }),
      );

      expect(result.exitCode).toBe(0);
      expect(result.runtimeServices).toEqual([
        expect.objectContaining({
          serviceName: "preview",
          scopeType: "run",
          url: "https://preview.example/run-123",
          providerRef: "sandbox-123",
          lifecycle: "ephemeral",
          status: "running",
        }),
      ]);
    } finally {
      await gateway.close();
    }
  });

  it("scopes session keys by gateway code and persists gateway metadata", async () => {
    const gateway = await createMockGatewayServer({
      waitPayload: {
        runId: "run-123",
        status: "ok",
        startedAt: 1,
        endedAt: 2,
        meta: {
          gatewayCode: "dev",
          gatewayProfile: "paperclip-dev",
          gatewayPort: 18789,
          provider: "openclaw",
          model: "gpt-5.1",
          authProfileId: "auth-prof-1",
          fallbackDepth: 2,
          fallbackReason: "queue overflow",
          queueWaitMs: 44,
          cooldownReason: "cooldown",
          runId: "run-123",
          companyId: "company-123",
        },
      },
    });

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            gatewayCode: "dev",
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
        ),
      );

      expect(result.exitCode).toBe(0);
      expect(result.sessionId).toBe("agent:main:gateway:dev:paperclip:issue:issue-123");
      expect(result.sessionDisplayId).toBe("agent:main:gateway:dev:paperclip:issue:issue-123");
      expect(result.sessionParams).toMatchObject({
        gatewayCode: "dev",
        gatewayProfile: "paperclip-dev",
        gatewayPort: 18789,
        provider: "openclaw",
        model: "gpt-5.1",
        authProfileId: "auth-prof-1",
        fallbackDepth: 2,
        fallbackReason: "queue overflow",
        queueWaitMs: 44,
        cooldownReason: "cooldown",
        sessionKey: "agent:main:gateway:dev:paperclip:issue:issue-123",
        runId: "run-123",
        companyId: "company-123",
      });
      expect(result.resultJson).toMatchObject({
        gatewayCode: "dev",
        gatewayProfile: "paperclip-dev",
        gatewayPort: 18789,
        provider: "openclaw",
        model: "gpt-5.1",
        authProfileId: "auth-prof-1",
        fallbackDepth: 2,
        fallbackReason: "queue overflow",
        queueWaitMs: 44,
        cooldownReason: "cooldown",
        sessionKey: "agent:main:gateway:dev:paperclip:issue:issue-123",
        runId: "run-123",
        companyId: "company-123",
      });
    } finally {
      await gateway.close();
    }
  });

  it("emits terminal wait metadata when the gateway reports an error", async () => {
    const gateway = await createMockGatewayServer({
      waitPayload: {
        runId: "run-123",
        status: "error",
        error: "queue full",
        meta: {
          gatewayCode: "infra",
          gatewayProfile: "paperclip-infra",
          fallbackReason: "queue full",
          queueWaitMs: 88,
        },
      },
    });
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            gatewayCode: "infra",
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("openclaw_gateway_wait_error");
      expect(result.errorMeta).toMatchObject({
        terminalEvent: "openclaw_gateway_wait_error",
        gatewayCode: "infra",
        gatewayProfile: "paperclip-infra",
        fallbackReason: "queue full",
        queueWaitMs: 88,
      });
      expect(logs.some((entry) => entry.includes("stream=terminal"))).toBe(true);
      expect(logs.some((entry) => entry.includes("openclaw_gateway_wait_error"))).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  it("retries GatewayDrainingError responses during a restart window", async () => {
    const gateway = await createCustomGatewayServer({
      onFrame: ({ frame, agentRequestNumber, sendJson }) => {
        if (frame.method === "agent" && agentRequestNumber === 1) {
          sendJson({
            type: "res",
            id: frame.id,
            ok: false,
            error: {
              code: "UNAVAILABLE",
              message: "Gateway is draining for restart; new tasks are not accepted",
            },
          });
          return true;
        }
        return false;
      },
    });
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      expect(result.exitCode).toBe(0);
      expect(gateway.getAgentRequestCount()).toBe(2);
      expect(gateway.agentPayloads).toHaveLength(2);
      expect(gateway.agentPayloads[0]?.idempotencyKey).toBe("run-123");
      expect(gateway.agentPayloads[1]?.idempotencyKey).toBe("run-123");
      expect(gateway.agentPayloads[0]?.sessionKey).toBe(gateway.agentPayloads[1]?.sessionKey);
      expect(
        logs.some((entry) =>
          entry.includes("transient gateway restart failure (gateway draining for restart); retry 1/5 in 2s"),
        ),
      ).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  it("retries websocket close 1012 service restart failures", async () => {
    const gateway = await createCustomGatewayServer({
      onFrame: ({ frame, agentRequestNumber, sendJson, socket }) => {
        if (frame.method === "agent" && agentRequestNumber === 1) {
          sendJson({
            type: "event",
            event: "shutdown",
            payload: { reason: "restart" },
          });
          socket.close(1012, "service restart");
          return true;
        }
        return false;
      },
    });
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      expect(result.exitCode).toBe(0);
      expect(gateway.getConnectionCount()).toBe(2);
      expect(logs.some((entry) => entry.includes("gateway shutdown notice"))).toBe(true);
      expect(
        logs.some((entry) => entry.includes("transient gateway restart failure (gateway restart close); retry 1/5 in 2s")),
      ).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  it("retries ECONNREFUSED when it happens inside an opened restart window", async () => {
    let replacementGateway: Awaited<ReturnType<typeof createCustomGatewayServer>> | null = null;
    let stopPrimaryGateway: (() => Promise<void>) | null = null;
    const primaryGateway = await createCustomGatewayServer({
      onFrame: ({ frame, agentRequestNumber, sendJson, socket }) => {
        if (frame.method === "agent" && agentRequestNumber === 1) {
          sendJson({
            type: "event",
            event: "shutdown",
            payload: { reason: "restart" },
          });
          socket.close(1012, "service restart");
          setTimeout(() => {
            void stopPrimaryGateway?.();
          }, 0);
          return true;
        }
        return false;
      },
    });
    stopPrimaryGateway = primaryGateway.stopListening;
    const restartPort = primaryGateway.port;
    const restartTask = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      replacementGateway = await createCustomGatewayServer({ port: restartPort });
    })();
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: `ws://127.0.0.1:${restartPort}`,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      await restartTask;

      expect(result.exitCode).toBe(0);
      expect(logs.some((entry) => entry.includes("connect ECONNREFUSED"))).toBe(true);
      expect(
        logs.some((entry) => entry.includes("transient gateway restart failure (gateway restart reconnect); retry 2/5 in 5s")),
      ).toBe(true);
      expect(replacementGateway?.getConnectionCount()).toBe(1);
    } finally {
      await restartTask;
      await primaryGateway.close();
      if (replacementGateway) {
        await replacementGateway.close();
      }
    }
  }, 15_000);

  it("does not retry non-restart provider failures", async () => {
    const gateway = await createCustomGatewayServer({
      onFrame: ({ frame, agentRequestNumber, sendJson }) => {
        if (frame.method === "agent" && agentRequestNumber === 1) {
          sendJson({
            type: "res",
            id: frame.id,
            ok: false,
            error: {
              code: "MODEL_PROVIDER_ERROR",
              message: "provider quota exhausted",
            },
          });
          return true;
        }
        return false;
      },
    });
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      expect(result.exitCode).toBe(1);
      expect(result.errorCode).toBe("openclaw_gateway_request_failed");
      expect(gateway.getAgentRequestCount()).toBe(1);
      expect(logs.some((entry) => entry.includes("transient gateway restart failure"))).toBe(false);
    } finally {
      await gateway.close();
    }
  });

  it("auto-approves pairing once and retries the run", async () => {
    const gateway = await createMockGatewayServerWithPairing();
    const logs: string[] = [];

    try {
      const result = await execute(
        buildContext(
          {
            url: gateway.url,
            headers: {
              "x-openclaw-token": "gateway-token",
            },
            payloadTemplate: {
              message: "wake now",
            },
            waitTimeoutMs: 2000,
          },
          {
            onLog: async (_stream, chunk) => {
              logs.push(chunk);
            },
          },
        ),
      );

      expect(result.exitCode).toBe(0);
      expect(result.summary).toContain("ok");
      expect(logs.some((entry) => entry.includes("pairing required; attempting automatic pairing approval"))).toBe(
        true,
      );
      expect(logs.some((entry) => entry.includes("auto-approved pairing request"))).toBe(true);
      expect(gateway.getAgentPayload()).toBeTruthy();
    } finally {
      await gateway.close();
    }
  });
});

describe("openclaw gateway ui build config", () => {
  it("parses payload template and runtime services json", () => {
    const config = buildOpenClawGatewayConfig({
      adapterType: "openclaw_gateway",
      cwd: "",
      promptTemplate: "",
      model: "",
      thinkingEffort: "",
      chrome: false,
      dangerouslySkipPermissions: false,
      search: false,
      dangerouslyBypassSandbox: false,
      command: "",
      args: "",
      extraArgs: "",
      envVars: "",
      envBindings: {},
      url: "wss://gateway.example/ws",
      payloadTemplateJson: JSON.stringify({
        agentId: "remote-agent-123",
        metadata: { team: "platform" },
      }),
      runtimeServicesJson: JSON.stringify({
        services: [
          {
            name: "preview",
            lifecycle: "shared",
          },
        ],
      }),
      bootstrapPrompt: "",
      maxTurnsPerRun: 0,
      heartbeatEnabled: true,
      intervalSec: 300,
    });

    expect(config).toEqual(
      expect.objectContaining({
        url: "wss://gateway.example/ws",
        payloadTemplate: {
          agentId: "remote-agent-123",
          metadata: { team: "platform" },
        },
        workspaceRuntime: {
          services: [
            {
              name: "preview",
              lifecycle: "shared",
            },
          ],
        },
      }),
    );
  });
});

describe("openclaw gateway testEnvironment", () => {
  it("reports missing url as failure", async () => {
    const result = await testEnvironment({
      companyId: "company-123",
      adapterType: "openclaw_gateway",
      config: {},
    });

    expect(result.status).toBe("fail");
    expect(result.checks.some((check) => check.code === "openclaw_gateway_url_missing")).toBe(true);
  });
});
