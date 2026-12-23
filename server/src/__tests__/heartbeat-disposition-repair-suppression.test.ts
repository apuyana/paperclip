import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb,
  heartbeatRuns, issueRecoveryActions, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { recoveryService } from "../services/recovery/service.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const ADAPTER = "repair_suppression_test";
const REPAIR_REASON = "issue_disposition_repair";

// paperclipai/paperclip#16816: accepting a card must not end with a blocked task.
describeEmbeddedPostgres("disposition repair after an accepted card", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let onExecute: () => Promise<void> = async () => {};
  const execute = vi.fn(async () => {
    await onExecute();
    return { exitCode: 0, signal: null, timedOut: false };
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-repair-suppression-");
    db = createDb(tempDb.connectionString);
    registerServerAdapter({
      type: ADAPTER,
      execute,
      testEnvironment: async () => ({ adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 30_000);

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER);
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
  });

  /** A run that left the task with no visible disposition once its card is accepted. */
  async function acceptedCardFixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Repair suppression", issuePrefix: `R${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: "fixture-owner" });
    await db.insert(authUsers).values({ id: "fixture-owner", name: "Fixture owner", email: "fixture-owner@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalId: "fixture-owner", principalType: "user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle",
      adapterType: ADAPTER, adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship the change", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId, invocationSource: "on_demand",
      status: "succeeded", runtimeMode: "legacy", createdAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 50_000),
      contextSnapshot: { issueId }, livenessState: "blocked", resultJson: { summary: "Waiting for approval." } });
    await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation", status: "accepted",
      continuationPolicy: "wake_assignee", sourceRunId, payload: { version: 1, prompt: "Approve the plan?" } });
    const fileNewCard = async () => {
      await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "request_confirmation", status: "pending",
        payload: { version: 1, prompt: "Approve the push?" } });
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, issueId));
    };
    const expectStillInReview = async () => {
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue!.status).toBe("in_review");
      const holds = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
      expect(holds.filter(action => action.cause === "legacy_execution_requires_reconciliation")).toHaveLength(0);
      expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();
    };
    return { companyId, agentId, issueId, sourceRunId, fileNewCard, expectStillInReview };
  }

  it("does not queue a repair when the accepted card's run is admitted first", async () => {
    const f = await acceptedCardFixture();
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    let finishContinuation!: () => void;
    const continuationMayFinish = new Promise<void>(resolve => { finishContinuation = resolve; });
    onExecute = async () => {
      await continuationMayFinish;
      await f.fileNewCard();
    };

    // The reconciler has already judged the old run. Admit the continuation
    // before its repair wake reaches the issue lock, as the live race does.
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => {
        await heartbeat.wakeup(targetAgentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
          payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, wakeReason: "issue_assigned" } });
        return heartbeat.wakeup(targetAgentId, opts);
      },
    });
    const outcome = await recovery.reconcileLegacyContinuation(f.sourceRunId);
    finishContinuation();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.reconcileStrandedAssignedIssues();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    expect(outcome).toBe("skipped");
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(runs.filter(run => run.contextSnapshot?.wakeReason === REPAIR_REASON)).toHaveLength(0);
    await f.expectStillInReview();
  }, 60_000);

  it("keeps the task in review when a queued repair is suppressed after the new card", async () => {
    const f = await acceptedCardFixture();
    const heartbeat = heartbeatService(db, { runtimeEnv: {} });
    onExecute = async () => {};
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: targetAgentId,
          source: "automation", reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey,
          status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: targetAgentId,
          invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake!.id,
          contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run!.id }).where(eq(agentWakeupRequests.id, wake!.id));
        return run!;
      }),
    });
    expect(await recovery.reconcileLegacyContinuation(f.sourceRunId)).toBe("queued");
    await f.fileNewCard();
    execute.mockClear();

    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await heartbeat.reconcileStrandedAssignedIssues();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(runs.find(run => run.contextSnapshot?.wakeReason === REPAIR_REASON)).toMatchObject({
      status: "cancelled", errorCode: "legacy_disposition_repair_suppressed" });
    expect(execute).not.toHaveBeenCalled();
    await f.expectStillInReview();
  }, 60_000);
});
