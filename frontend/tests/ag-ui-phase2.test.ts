import assert from "node:assert/strict";
import test from "node:test";
import { resolveInitialMode, runAgUiRequest } from "../app/ag-ui-client";
import { demoIncidentList, nextWindow, previousWindow } from "../app/demo";
import {
  canResumeApprovedExecution,
  canSendPrompt,
  canSubmitDecision,
  createInitialState,
  workspaceReducer,
  type WorkspaceAction,
} from "../app/workspace-state";

const activeIncident = demoIncidentList[0];

test("reducer handles streaming text, steps, tool calls, replan, and incident isolation", () => {
  let state = createInitialState(activeIncident);

  state = workspaceReducer(state, { type: "RUN_STARTED" });
  assert.equal(state.busy, true);

  state = workspaceReducer(state, { type: "STEP_STARTED", stepName: "execute" });
  assert.equal(state.activeStep, "워커 에이전트 실행");

  state = workspaceReducer(state, {
    type: "TOOL_CALL_START",
    toolCallId: "tc-1",
    toolCallName: "log-analyzer-agent",
  });
  state = workspaceReducer(state, {
    type: "TOOL_CALL_RESULT",
    toolCallId: "tc-1",
    messageId: "msg-tc-1",
    content: JSON.stringify({ ok: true, pulledCount: 2, chunkIds: ["LOG-104", "RUNBOOK-01"] }),
  });
  assert.equal(state.entries.at(-1)?.label, "로그 분석 에이전트");
  assert.match(state.entries.at(-1)?.text ?? "", /LOG-104/);

  state = workspaceReducer(state, {
    type: "CUSTOM_REPLAN",
    value: {
      reason: "변경 금지 시간과 겹칩니다.",
      previousWindow,
      nextWindow,
    },
  });
  assert.equal(state.replan?.nextWindow.start, nextWindow.start);

  // Snapshot for a different incident must be ignored
  state = workspaceReducer(state, {
    type: "STATE_SNAPSHOT",
    snapshot: {
      incidentCode: "INC-2026-999",
      workflowStatus: "RESOLVED",
      plan: null,
      approval: null,
      replanHistory: [],
    },
  });
  assert.equal(state.snapshot.incidentCode, activeIncident.incidentCode);
  assert.equal(state.snapshot.workflowStatus, "IDLE");

  // Streaming assistant text deltas concatenate cleanly
  state = workspaceReducer(state, { type: "TEXT_MESSAGE_START", messageId: "m-1", role: "assistant" });
  state = workspaceReducer(state, { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "롤백 계획을 " });
  state = workspaceReducer(state, { type: "TEXT_MESSAGE_CONTENT", messageId: "m-1", delta: "등록했습니다." });
  state = workspaceReducer(state, { type: "TEXT_MESSAGE_END", messageId: "m-1" });
  assert.equal(state.entries.at(-1)?.text, "롤백 계획을 등록했습니다.");
  assert.equal(state.entries.at(-1)?.streaming, false);

  state = workspaceReducer(state, { type: "RUN_FINISHED" });
  assert.equal(state.busy, false);
  assert.equal(state.activeStep, null);
});

test("canSendPrompt allows IDLE, REJECTED, BLOCKED, EXECUTION_FAILED and blocks AWAITING_APPROVAL/RESOLVED", () => {
  assert.equal(canSendPrompt("IDLE", false), true);
  assert.equal(canSendPrompt("REJECTED", false), true);
  assert.equal(canSendPrompt("BLOCKED", false), true);
  assert.equal(canSendPrompt("EXECUTION_FAILED", false), true);
  assert.equal(canSendPrompt("PLANNING", false), false);
  assert.equal(canSendPrompt("AWAITING_APPROVAL", false), false);
  assert.equal(canSendPrompt("RESOLVED", false), false);
  assert.equal(canSendPrompt("IDLE", true), false);
});

test("resuming interrupted approved execution allows APPROVED only and blocks REJECTED", () => {
  const awaitingApproval = {
    incidentCode: activeIncident.incidentCode,
    workflowStatus: "AWAITING_APPROVAL" as const,
    plan: null,
    approval: { approvalId: "APR-1", planId: "PLAN-1", stepNo: 1, decision: "PENDING" as const },
    replanHistory: [],
  };
  assert.equal(canResumeApprovedExecution(awaitingApproval), false);
  assert.equal(canSubmitDecision(awaitingApproval, "APPROVED"), true);
  assert.equal(canSubmitDecision(awaitingApproval, "REJECTED"), true);

  const interrupted = {
    ...awaitingApproval,
    workflowStatus: "AWAITING_EXECUTION_RESULT" as const,
    approval: { ...awaitingApproval.approval, decision: "APPROVED" as const },
  };
  assert.equal(canResumeApprovedExecution(interrupted), true);
  assert.equal(canSubmitDecision(interrupted, "APPROVED"), true);
  assert.equal(canSubmitDecision(interrupted, "REJECTED"), false);

  const resolved = { ...interrupted, workflowStatus: "RESOLVED" as const };
  assert.equal(canResumeApprovedExecution(resolved), false);
  assert.equal(canSubmitDecision(resolved, "APPROVED"), false);
});

test("resolveInitialMode honors explicit live/mock URL param over env default", () => {
  assert.equal(resolveInitialMode("live", "mock"), "live");
  assert.equal(resolveInitialMode("mock", "live"), "mock");
  assert.equal(resolveInitialMode(undefined, "mock"), "mock");
  assert.equal(resolveInitialMode(undefined, undefined), "live");
});

test("STATE_SNAPSHOT normalizes Spring-hydrated plans that omit evidence and workWindow", () => {
  let state = createInitialState(activeIncident);
  state = workspaceReducer(state, {
    type: "STATE_SNAPSHOT",
    snapshot: {
      incidentCode: activeIncident.incidentCode,
      workflowStatus: "AWAITING_EXECUTION_RESULT",
      plan: {
        id: 1,
        planId: "PLAN-2026-001",
        incidentCode: activeIncident.incidentCode,
        steps: [
          {
            stepNo: 1,
            description: "커넥션 획득 타임아웃과 누수 로그를 대조한다.",
            actionCommand: null,
            evidenceChunkIds: ["LOG-104", "LOG-105"],
          },
          {
            stepNo: 2,
            description: "결제 서비스 배포를 직전 안정 버전으로 되돌린다.",
            actionCommand: "kubectl rollout undo deployment/payment-service",
            evidenceChunkIds: ["RUNBOOK-01", "LOG-104"],
          },
        ],
        verificationCriteria: "롤백 후 2분 내 502 오류율이 0%로 복귀한다.",
      },
      approval: {
        approvalId: "APR-2026-001",
        planId: "PLAN-2026-001",
        stepNo: 2,
        decision: "APPROVED",
      },
      replanHistory: [],
    },
  });

  assert.ok(state.snapshot.plan);
  assert.deepEqual(
    state.snapshot.plan.evidence.map((e) => e.chunkId),
    ["LOG-104", "LOG-105", "RUNBOOK-01"],
  );
  assert.equal(state.snapshot.plan.workWindow, null);
  assert.equal(canResumeApprovedExecution(state.snapshot), true);
});

test("RESOLVED does not regress to a delayed AWAITING_EXECUTION_RESULT snapshot", () => {
  const state = createInitialState(activeIncident);
  const resolved = workspaceReducer(state, {
    type: "STATE_SNAPSHOT",
    snapshot: { ...state.snapshot, workflowStatus: "RESOLVED", eventSeq: 4 },
  });
  const delayed = { ...state.snapshot, workflowStatus: "AWAITING_EXECUTION_RESULT" };
  for (const eventSeq of [undefined, 3, 5]) {
    assert.strictEqual(workspaceReducer(resolved, {
      type: "STATE_SNAPSHOT",
      snapshot: { ...delayed, eventSeq },
    }), resolved);
  }
  assert.strictEqual(workspaceReducer(resolved, { type: "RUN_FINISHED" }).snapshot, resolved.snapshot);
});

test("CANCELLED yields to a ledger approval that still needs the operator", () => {
  const initial = createInitialState(activeIncident);
  const cancelled = workspaceReducer(initial, {
    type: "STATE_SNAPSHOT",
    snapshot: { ...initial.snapshot, workflowStatus: "CANCELLED", eventSeq: 2 },
  });
  const detail = (approvals: Array<Record<string, unknown>>) => ({
    incident: { incidentCode: initial.incidentCode, status: "WAITING_APPROVAL" },
    plans: [],
    approvals,
    executions: [],
    postMortem: null,
  });
  const sync = (approvals: Array<Record<string, unknown>>) =>
    workspaceReducer(cancelled, {
      type: "BACKEND_DETAIL_SYNCED",
      detail: detail(approvals) as unknown as Extract<
        Parameters<typeof workspaceReducer>[1],
        { type: "BACKEND_DETAIL_SYNCED" }
      >["detail"],
    }).snapshot.workflowStatus;

  assert.equal(sync([{ approvalId: "APR-1", planId: "PLAN-1", stepNo: 2, decision: "PENDING" }]), "AWAITING_APPROVAL");
  assert.equal(sync([]), "CANCELLED");
});

test("a snapshot below lastEventSeq is ignored, but the same checkpoint cursor can supply its snapshot", () => {
  const state = createInitialState(activeIncident);
  const synced = workspaceReducer(state, {
    type: "CHECKPOINT_SYNC",
    value: { incidentCode: state.incidentCode, lastEventSeq: 8, lastCompletedStep: "evaluate" },
  });
  assert.strictEqual(workspaceReducer(synced, {
    type: "STATE_SNAPSHOT",
    snapshot: { ...state.snapshot, workflowStatus: "PLANNING", eventSeq: 7 },
  }), synced);
  const updated = workspaceReducer(synced, {
    type: "STATE_SNAPSHOT",
    snapshot: { ...state.snapshot, workflowStatus: "AWAITING_APPROVAL", snapshotSeq: 8 },
  });
  assert.equal(updated.snapshot.workflowStatus, "AWAITING_APPROVAL");
  assert.equal(updated.lastEventSeq, 8);
});

test("HttpAgent sends resume/cancel with the cursor and consumes progress, checkpoint sync, and CANCELLED", async (t) => {
  let state = createInitialState(activeIncident);
  const incidentCode = state.incidentCode;
  const requestBodies: unknown[] = [];
  const threadId = "thread-phase7";
  const progress = {
    version: 1, incidentCode, runId: "original-run", worker: "log_agent", taskId: "server-task-1",
    state: "working", stage: "pulling_chunks", elapsedMs: 9,
  };
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { runId, forwardedProps } = JSON.parse(String(init.body));
    requestBodies.push(forwardedProps);
    const eventSeq = forwardedProps.explicitCancel ? 10 : 9;
    const workflowStatus = forwardedProps.explicitCancel ? "CANCELLED" : "AWAITING_APPROVAL";
    const events = [
      { type: "RUN_STARTED", threadId, runId },
      ...(forwardedProps.resume ? [{ type: "CUSTOM", name: "a2a_progress", value: progress }] : []),
      { type: "STATE_SNAPSHOT", snapshot: { incidentCode, workflowStatus, eventSeq } },
      {
        type: "CUSTOM", name: "checkpoint_sync",
        value: { incidentCode, lastEventSeq: eventSeq, snapshotSeq: eventSeq, lastCompletedStep: "evaluate" },
      },
      { type: "RUN_FINISHED", threadId, runId },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const request = {
    url: "http://ag-ui.invalid/",
    threadId,
    signal: new AbortController().signal,
    dispatch: (action: WorkspaceAction) => {
      state = workspaceReducer(state, action);
    },
  };
  assert.deepEqual(await runAgUiRequest({
    ...request,
    runId: "resume-run",
    forwardedProps: { incidentCode, resume: true, lastEventSeq: 8 },
  }), { ok: true });
  assert.deepEqual(state.a2aProgress, progress);
  assert.equal(state.lastEventSeq, 9);
  assert.equal(state.lastCompletedStep, "evaluate");
  assert.deepEqual(await runAgUiRequest({
    ...request,
    runId: "cancel-run",
    forwardedProps: { incidentCode, explicitCancel: true, lastEventSeq: state.lastEventSeq },
  }), { ok: true });
  assert.deepEqual(requestBodies, [
    { incidentCode, resume: true, lastEventSeq: 8 },
    { incidentCode, explicitCancel: true, lastEventSeq: 9 },
  ]);
  assert.equal(state.snapshot.workflowStatus, "CANCELLED");
  assert.equal(state.busy, false);
  assert.equal(state.lastEventSeq, 10);
});

for (const committed of [true, false]) {
  test(`an interrupted resume restores once and recognizes ${committed ? "new" : "unchanged"} ledger state`, async (t) => {
    let state = createInitialState(activeIncident);
    const incidentCode = state.incidentCode;
    const threadId = "resume-thread";
    const requests: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { runId, forwardedProps, messages } = JSON.parse(String(init?.body));
      requests.push({ runId, forwardedProps, messages: messages.length });
      const events: object[] = [{ type: "RUN_STARTED", threadId, runId }];
      if (forwardedProps.restore) {
        const snapshot = {
          ...state.snapshot,
          workflowStatus: committed ? "AWAITING_APPROVAL" : "IDLE",
          eventSeq: committed ? 9 : 8,
        };
        events.push({ type: "STATE_SNAPSHOT", snapshot }, { type: "RUN_FINISHED", threadId, runId });
      }
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const outcome = await runAgUiRequest({
      url: "http://ag-ui.invalid/",
      threadId,
      runId: "r2",
      userMessage: { id: "r2", content: "계획 재개" },
      forwardedProps: { incidentCode, resume: true, resumeRunId: "r1", lastEventSeq: 8 },
      signal: new AbortController().signal,
      dispatch: (action) => { state = workspaceReducer(state, action); },
    });

    assert.deepEqual(requests, [
      { runId: "r2", forwardedProps: { incidentCode, resume: true, resumeRunId: "r1", lastEventSeq: 8 }, messages: 1 },
      { runId: "r2-restore", forwardedProps: { incidentCode, lastEventSeq: 8, restore: true }, messages: 0 },
    ]);
    assert.equal(outcome.ok, committed);
    assert.equal(state.needsResync, !committed);
    assert.equal(state.snapshot.workflowStatus, committed ? "AWAITING_APPROVAL" : "IDLE");
    assert.equal(state.busy, false);
    assert.equal(state.restoring, false);
  });
}

test("HttpAgent SSE end-to-end against /api/mock-ag-ui (plan, restore, approve, 409, reject, error, abort)", async (t) => {
  const baseUrl = process.env.TEST_AG_UI_BASE_URL;
  if (!baseUrl) {
    t.skip("Set TEST_AG_UI_BASE_URL to run live SSE integration test");
    return;
  }
  const url = `${baseUrl}/bff/mock-ag-ui`;

  // 1) Planning request
  let state = createInitialState(activeIncident);
  const dispatch = (action: WorkspaceAction) => {
    state = workspaceReducer(state, action);
  };
  const threadId = `test-thread-${Date.now()}`;
  const ac1 = new AbortController();

  const planOutcome = await runAgUiRequest({
    url,
    threadId,
    runId: "run-1",
    userMessage: { id: "u-1", content: "이전 버전 502 비율 확인 후 롤백 계획 제안해줘" },
    forwardedProps: { incidentCode: activeIncident.incidentCode, incidentStartedAt: activeIncident.startedAt ?? undefined },
    signal: ac1.signal,
    dispatch,
  });
  assert.equal(planOutcome.ok, true);
  assert.equal(state.busy, false);
  assert.equal(state.snapshot.workflowStatus, "AWAITING_APPROVAL");
  assert.equal(state.snapshot.approval?.decision, "PENDING");
  assert.equal(state.replan?.nextWindow.start, nextWindow.start);
  assert.ok(state.entries.some((e) => e.kind === "assistant" && e.text.includes("v41")));

  // 2) Reload restore (restore: true)
  let restoredState = createInitialState(activeIncident);
  const restoreOutcome = await runAgUiRequest({
    url,
    threadId,
    runId: "run-restore",
    forwardedProps: { incidentCode: activeIncident.incidentCode, restore: true },
    signal: new AbortController().signal,
    dispatch: (a) => {
      restoredState = workspaceReducer(restoredState, a);
    },
  });
  assert.equal(restoreOutcome.ok, true);
  assert.equal(restoredState.snapshot.workflowStatus, "AWAITING_APPROVAL");
  assert.ok(restoredState.entries.some((e) => e.kind === "assistant"));

  // 3) Approve -> RESOLVED
  const approvalId = state.snapshot.approval!.approvalId;
  const approveOutcome = await runAgUiRequest({
    url,
    threadId,
    runId: "run-approve",
    forwardedProps: {
      incidentCode: activeIncident.incidentCode,
      approvalDecision: { approvalId, decision: "APPROVED" },
    },
    signal: new AbortController().signal,
    dispatch,
  });
  assert.equal(approveOutcome.ok, true);
  assert.equal(state.snapshot.workflowStatus, "RESOLVED");
  assert.equal(state.snapshot.approval?.decision, "APPROVED");

  // 4) Duplicate approval -> HTTP 409 conflict + needsResync
  const conflictOutcome = await runAgUiRequest({
    url,
    threadId,
    runId: "run-conflict",
    forwardedProps: {
      incidentCode: activeIncident.incidentCode,
      approvalDecision: { approvalId, decision: "APPROVED" },
    },
    signal: new AbortController().signal,
    dispatch,
  });
  assert.equal(conflictOutcome.ok, false);
  if (!conflictOutcome.ok) {
    assert.equal(conflictOutcome.statusCode, 409);
    assert.equal(conflictOutcome.needsResync, true);
  }
  assert.equal(state.needsResync, true);

  // 4b) Rejection flow on fresh thread -> REJECTED
  let rejectState = createInitialState(activeIncident);
  const rejectDispatch = (a: WorkspaceAction) => {
    rejectState = workspaceReducer(rejectState, a);
  };
  const rejectThreadId = `${threadId}-reject`;
  const rejectPlanOutcome = await runAgUiRequest({
    url,
    threadId: rejectThreadId,
    runId: "run-reject-plan",
    userMessage: { id: "u-r1", content: "롤백 계획 제안해줘" },
    forwardedProps: { incidentCode: activeIncident.incidentCode, incidentStartedAt: activeIncident.startedAt ?? undefined },
    signal: new AbortController().signal,
    dispatch: rejectDispatch,
  });
  assert.equal(rejectPlanOutcome.ok, true);
  const rejectApprovalId = rejectState.snapshot.approval!.approvalId;
  const rejectOutcome = await runAgUiRequest({
    url,
    threadId: rejectThreadId,
    runId: "run-reject-decide",
    forwardedProps: {
      incidentCode: activeIncident.incidentCode,
      approvalDecision: { approvalId: rejectApprovalId, decision: "REJECTED" },
    },
    signal: new AbortController().signal,
    dispatch: rejectDispatch,
  });
  assert.equal(rejectOutcome.ok, true);
  assert.equal(rejectState.snapshot.workflowStatus, "REJECTED");
  assert.equal(rejectState.snapshot.approval?.decision, "REJECTED");

  // 5) Error event (RUN_ERROR)
  let errState = createInitialState(activeIncident);
  const errOutcome = await runAgUiRequest({
    url,
    threadId: `${threadId}-err`,
    runId: "run-err",
    userMessage: { id: "u-err", content: "오류 테스트" },
    forwardedProps: { incidentCode: activeIncident.incidentCode, incidentStartedAt: activeIncident.startedAt ?? undefined },
    signal: new AbortController().signal,
    dispatch: (a) => {
      errState = workspaceReducer(errState, a);
    },
  });
  assert.equal(errOutcome.ok, false);
  assert.match(errState.error ?? "", /일시 오류/);

  // 6) Mid-stream abort (incident switch isolation)
  const abortController = new AbortController();
  let abortedEventsAfterCancel = 0;
  const abortPromise = runAgUiRequest({
    url,
    threadId: `${threadId}-abort`,
    runId: "run-abort",
    userMessage: { id: "u-abort", content: "롤백 계획" },
    forwardedProps: { incidentCode: activeIncident.incidentCode, incidentStartedAt: activeIncident.startedAt ?? undefined },
    signal: abortController.signal,
    dispatch: () => {
      if (abortController.signal.aborted) {
        abortedEventsAfterCancel += 1;
      }
    },
  });
  setTimeout(() => abortController.abort(), 50);
  const abortOutcome = await abortPromise;
  assert.equal(abortOutcome.ok, false);
  if (!abortOutcome.ok) {
    assert.equal(abortOutcome.aborted, true);
  }
  assert.equal(abortedEventsAfterCancel, 0);
});
