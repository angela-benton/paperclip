import { createHash, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, goals, issues, projects,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companyRoutes } from "../routes/companies.js";
import { goalRoutes } from "../routes/goals.js";
import { projectRoutes } from "../routes/projects.js";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/index.js";
import { actorMiddleware } from "../middleware/auth.js";
import type { AuthorizationActor } from "../services/authorization.js";

// Synthetic data in a disposable PostgreSQL instance. Inject only the resolved
// authentication context; exercise real HTTP routes, services and authorization.
// No production credentials, scheduled workers or agent runtime are started.
describe("company context routes with scoped agent keys", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let actor: AuthorizationActor;
  let companyId: string, otherCompanyId: string, goalId: string, otherGoalId: string;
  let agentId: string, peerId: string, projectId: string, parentId: string;
  const ownerId = `scope-owner-${randomUUID()}`;
  const viewerId = `scope-viewer-${randomUUID()}`;

  function board(role: "owner" | "viewer" = "owner"): AuthorizationActor {
    return {
      type: "board", source: "session", userId: role === "owner" ? ownerId : viewerId,
      companyIds: [companyId], isInstanceAdmin: false,
      memberships: [{ companyId, membershipRole: role, status: "active" }],
    };
  }

  function agent(kind: "standard" | "task_bridge" | "skill_test"): AuthorizationActor {
    return {
      type: "agent", source: "agent_key", agentId, companyId, keyId: randomUUID(),
      onBehalfOfUserId: ownerId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
      keyScope: kind === "task_bridge"
        ? { kind, parentIssueId: parentId, allowedAssigneeAgentIds: [agentId] }
        : kind === "skill_test" ? { kind, issueId: parentId } : { kind },
    };
  }

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("company-goals-key-scope-");
    db = createDb(temporary.connectionString);
    const [company] = await db.insert(companies).values({ name: "Synthetic scope company", issuePrefix: "SCP" }).returning();
    const [other] = await db.insert(companies).values({ name: "Unrelated synthetic company", issuePrefix: "OTH" }).returning();
    companyId = company!.id; otherCompanyId = other!.id;
    await db.insert(authUsers).values([
      { id: ownerId, name: "Synthetic owner", email: `${ownerId}@example.invalid`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
      { id: viewerId, name: "Synthetic viewer", email: `${viewerId}@example.invalid`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: viewerId, membershipRole: "viewer", status: "active" },
    ]);
    const rows = await db.insert(agents).values([
      { companyId, name: "Synthetic GM", role: "ceo", adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
      { companyId, name: "Synthetic peer", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: {} },
    ]).returning();
    agentId = rows[0]!.id; peerId = rows[1]!.id;
    const [project] = await db.insert(projects).values({ companyId, name: "Synthetic project", visibility: "open" }).returning();
    projectId = project!.id;
    const [parent] = await db.insert(issues).values({ companyId, title: "Synthetic parent", assigneeAgentId: agentId, status: "backlog" }).returning();
    parentId = parent!.id;
    const [goal] = await db.insert(goals).values({ companyId, title: "Protected synthetic goal", level: "company", status: "active" }).returning();
    const [otherGoal] = await db.insert(goals).values({ companyId: otherCompanyId, title: "Other company goal" }).returning();
    goalId = goal!.id; otherGoalId = otherGoal!.id;
    app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor as typeof req.actor; next(); });
    app.use("/api/companies", companyRoutes(db));
    app.use("/api", goalRoutes(db));
    app.use("/api", projectRoutes(db));
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    try { await db?.$client.end({ timeout: 1 }); }
    finally { await temporary?.cleanup(); }
  });

  it.each(["task_bridge", "skill_test"] as const)("denies %s company and goal reads", async (kind) => {
    actor = agent(kind);
    for (const path of [`/companies/${companyId}`, `/companies/${companyId}/goals`, `/goals/${goalId}`]) {
      const result = await request(app).get(`/api${path}`).expect(403);
      expect(result.body).toHaveProperty("error");
      expect(JSON.stringify(result.body)).not.toContain("Protected synthetic goal");
    }
  });

  it.each(["task_bridge", "skill_test"] as const)("denies %s goal mutations without changing stored data", async (kind) => {
    actor = agent(kind);
    await request(app).post(`/api/companies/${companyId}/goals`).send({ title: "Denied goal" }).expect(403);
    await request(app).patch(`/api/goals/${goalId}`).send({ title: "Denied edit" }).expect(403);
    await request(app).delete(`/api/goals/${goalId}`).expect(403);
    const stored = await db.select().from(goals).where(eq(goals.companyId, companyId));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: goalId, title: "Protected synthetic goal" });
  });

  it.each(["task_bridge", "skill_test"] as const)("does not widen %s keys through CEO company-management routes", async (kind) => {
    actor = agent(kind);
    await request(app).patch(`/api/companies/${companyId}`).send({ name: "Denied rename" }).expect(403);
    await request(app).patch(`/api/companies/${companyId}/branding`).send({ name: "Denied branding" }).expect(403);
    await request(app).post(`/api/companies/${companyId}/export`).send({}).expect(403);
    await request(app).get(`/api/companies/${companyId}/export/fidelity`).expect(403);
    const [stored] = await db.select().from(companies).where(eq(companies.id, companyId));
    expect(stored!.name).toBe("Synthetic scope company");
  });

  it.each(["task_bridge", "skill_test"] as const)("returns no authorized project or agent rows for %s", async (kind) => {
    actor = agent(kind);
    const projectResult = await request(app).get(`/api/companies/${companyId}/projects`).expect(200);
    const agentResult = await request(app).get(`/api/companies/${companyId}/agents`).expect(200);
    expect(projectResult.body).toEqual([]);
    expect(agentResult.body).toEqual([]);
  });

  it.each(["owner", "standard"] as const)("preserves %s company context and exact visible record counts", async (kind) => {
    actor = kind === "owner" ? board() : agent("standard");
    const company = await request(app).get(`/api/companies/${companyId}`).expect(200);
    const goalList = await request(app).get(`/api/companies/${companyId}/goals`).expect(200);
    const goal = await request(app).get(`/api/goals/${goalId}`).expect(200);
    const projectList = await request(app).get(`/api/companies/${companyId}/projects`).expect(200);
    const agentList = await request(app).get(`/api/companies/${companyId}/agents`).expect(200);
    expect(company.body.id).toBe(companyId);
    expect(goal.body.id).toBe(goalId);
    expect(goalList.body.map((row: { id: string }) => row.id)).toEqual([goalId]);
    expect(projectList.body.map((row: { id: string }) => row.id)).toEqual([projectId]);
    expect(agentList.body.map((row: { id: string }) => row.id).sort()).toEqual([agentId, peerId].sort());
  });

  it.each(["owner", "standard"] as const)("preserves authorized %s goal create/update/delete", async (kind) => {
    actor = kind === "owner" ? board() : agent("standard");
    const created = await request(app).post(`/api/companies/${companyId}/goals`).send({ title: "Permitted goal" }).expect(201);
    const edited = await request(app).patch(`/api/goals/${created.body.id}`).send({ title: "Permitted edit" }).expect(200);
    expect(edited.body.title).toBe("Permitted edit");
    await request(app).delete(`/api/goals/${created.body.id}`).expect(200);
  });

  it("keeps viewer writes forbidden while allowing reads", async () => {
    actor = board("viewer");
    await request(app).get(`/api/companies/${companyId}/goals`).expect(200);
    await request(app).post(`/api/companies/${companyId}/goals`).send({ title: "Viewer write" }).expect(403);
    await request(app).patch(`/api/goals/${goalId}`).send({ title: "Viewer write" }).expect(403);
    await request(app).delete(`/api/goals/${goalId}`).expect(403);
  });

  it.each(["owner", "standard", "task_bridge"] as const)("preserves %s cross-company denial", async (kind) => {
    actor = kind === "owner" ? board() : agent(kind);
    await request(app).get(`/api/companies/${otherCompanyId}`).expect(403);
    await request(app).get(`/api/companies/${otherCompanyId}/goals`).expect(403);
    await request(app).get(`/api/goals/${otherGoalId}`).expect(404);
  });

  it.each(["task_bridge", "standard"] as const)("enforces %s scope through real bearer authentication and revocation", async (kind) => {
    const token = randomBytes(32).toString("hex");
    const scope = agent(kind).keyScope;
    const [key] = await db.insert(agentApiKeys).values({
      agentId, companyId, name: "Disposable scope regression key",
      keyHash: createHash("sha256").update(token).digest("hex"),
      responsibleUserId: ownerId, scopeConfig: scope,
    }).returning();
    const authenticated = express();
    authenticated.use(express.json());
    authenticated.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    authenticated.use("/api/companies", companyRoutes(db));
    authenticated.use("/api", goalRoutes(db));
    authenticated.use("/api", projectRoutes(db));
    authenticated.use("/api", agentRoutes(db));
    authenticated.use(errorHandler);
    try {
      const auth = { Authorization: `Bearer ${token}` };
      const expected = kind === "task_bridge" ? 403 : 200;
      await request(authenticated).get(`/api/companies/${companyId}`).set(auth).expect(expected);
      await request(authenticated).get(`/api/companies/${companyId}/goals`).set(auth).expect(expected);
      await request(authenticated).get(`/api/goals/${goalId}`).set(auth).expect(expected);
      const projectList = await request(authenticated).get(`/api/companies/${companyId}/projects`).set(auth).expect(200);
      const agentList = await request(authenticated).get(`/api/companies/${companyId}/agents`).set(auth).expect(200);
      expect(projectList.body.map((row: { id: string }) => row.id)).toEqual(kind === "task_bridge" ? [] : [projectId]);
      expect(agentList.body.map((row: { id: string }) => row.id).sort()).toEqual(kind === "task_bridge" ? [] : [agentId, peerId].sort());
      // Standard CEO keys retain the existing branding-only mutation surface.
      await request(authenticated).patch(`/api/companies/${companyId}`).set(auth)
        .send({ name: "Synthetic scope company" }).expect(kind === "task_bridge" ? 403 : 200);
    } finally {
      await db.update(agentApiKeys).set({ revokedAt: new Date() }).where(eq(agentApiKeys.id, key!.id));
    }
    await request(authenticated).get(`/api/companies/${companyId}`).set("Authorization", `Bearer ${token}`).expect(401);
  });
});
