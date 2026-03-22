import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  create: vi.fn(),
  resolveByReference: vi.fn(),
  getChainOfCommand: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  canUser: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(),
  resolveAdapterConfigForRuntime: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  accessService: () => mockAccessService,
  approvalService: () => mockApprovalService,
  budgetService: () => mockBudgetService,
  heartbeatService: () => ({}),
  issueApprovalService: () => mockIssueApprovalService,
  issueService: () => ({}),
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
  workspaceOperationService: () => ({}),
}));

vi.mock("../adapters/index.js", () => ({
  findServerAdapter: vi.fn(),
  listAdapterModels: vi.fn(() => []),
}));

vi.mock("@paperclipai/adapter-claude-local/server", () => ({
  runClaudeLogin: vi.fn(),
}));

vi.mock("@paperclipai/adapter-codex-local", () => ({
  DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX: false,
  DEFAULT_CODEX_LOCAL_MODEL: "o4-mini",
}));

vi.mock("@paperclipai/adapter-cursor-local", () => ({
  DEFAULT_CURSOR_LOCAL_MODEL: "cursor-default",
}));

vi.mock("@paperclipai/adapter-gemini-local", () => ({
  DEFAULT_GEMINI_LOCAL_MODEL: "gemini-default",
}));

vi.mock("@paperclipai/adapter-opencode-local/server", () => ({
  ensureOpenCodeModelConfiguredAndAvailable: vi.fn(),
}));

function createDbStub(requireBoardApprovalForNewAgents = false) {
  const where = vi.fn().mockResolvedValue([
    {
      id: "company-1",
      requireBoardApprovalForNewAgents,
    },
  ]);
  const from = vi.fn().mockReturnValue({ where });
  const select = vi.fn().mockReturnValue({ from });
  return { select };
}

function createApp(actor: Record<string, unknown>, db = createDbStub()) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as any;
    next();
  });
  app.use("/api", agentRoutes(db as any));
  app.use(errorHandler);
  return app;
}

const createPayload = {
  name: "Kuma",
  role: "general",
  title: "Executive Assistant to the Board",
  capabilities: "Calendar management, email triage, communication routing, research, meeting prep",
  adapterType: "openclaw_gateway",
  adapterConfig: {
    agentId: "personal",
    gatewayCode: "infra",
    url: "ws://host.docker.internal:18789",
    workingDirectory: "/Users/alexalaniz/claude-cto/agents/personal",
    disableDeviceAuth: true,
  },
};

describe("agent creation route auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      role: "ceo",
      permissions: { canCreateAgents: true },
    });
    mockAgentService.create.mockImplementation(async (companyId: string, input: typeof createPayload & Record<string, unknown>) => ({
      id: "agent-new",
      companyId,
      name: input.name,
      role: input.role,
      title: input.title ?? null,
      status: (input.status as string | undefined) ?? "idle",
      reportsTo: (input.reportsTo as string | null | undefined) ?? null,
      capabilities: input.capabilities ?? null,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig ?? {},
      runtimeConfig: input.runtimeConfig ?? {},
      budgetMonthlyCents: (input.budgetMonthlyCents as number | undefined) ?? 0,
      spentMonthlyCents: (input.spentMonthlyCents as number | undefined) ?? 0,
      lastHeartbeatAt: (input.lastHeartbeatAt as string | null | undefined) ?? null,
      permissions: input.permissions ?? { canCreateAgents: false },
      metadata: input.metadata ?? null,
    }));
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId: string, config: Record<string, unknown>) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockResolvedValue({ config: { env: {} } });
    mockLogActivity.mockResolvedValue(undefined);
    mockBudgetService.upsertPolicy.mockResolvedValue(undefined);
    mockApprovalService.create.mockResolvedValue({
      id: "approval-1",
      type: "hire_agent",
      status: "pending",
    });
    mockIssueApprovalService.linkManyForApproval.mockResolvedValue(undefined);
  });

  it("tells permitted agent callers to use /agent-hires instead of direct /agents create", async () => {
    const app = createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
    });

    const res = await request(app)
      .post("/api/companies/company-1/agents")
      .send(createPayload);

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("/api/companies/:companyId/agent-hires");
    expect(mockAgentService.create).not.toHaveBeenCalled();
  });

  it("allows permitted agent callers to create hires through /agent-hires", async () => {
    const app = createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
    });

    const res = await request(app)
      .post("/api/companies/company-1/agent-hires")
      .send(createPayload);

    expect(res.status).toBe(201);
    expect(res.body.approval).toBeNull();
    expect(res.body.agent).toMatchObject({
      id: "agent-new",
      companyId: "company-1",
      name: "Kuma",
      status: "idle",
      adapterType: "openclaw_gateway",
    });
  });

  it("still allows board callers to create agents directly via /agents", async () => {
    const app = createApp({
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await request(app)
      .post("/api/companies/company-1/agents")
      .send(createPayload);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "agent-new",
      companyId: "company-1",
      name: "Kuma",
      status: "idle",
      adapterType: "openclaw_gateway",
    });
  });
});
