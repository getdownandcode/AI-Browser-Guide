import type {
  Action,
  Mode,
  ObserveDebugResult,
  PageState,
  PingResult,
  RunId,
  WorkerToContentMessage,
  WorkerToPanelMessage,
} from "./core/messages";
import {
  isAction,
  isTrustedExtensionSender,
  validateMessage,
  validateMessageForRun,
} from "./core/messages";
import { isRestrictedUrl } from "./core/restricted-urls";
import {
  INITIAL_TASK_SESSION,
  fetchStepWithRetry,
  reduceTask,
  type TaskEffect,
  type TaskEvent,
  type TaskSessionState,
} from "./core/task-controller";

// Match docs/edges.md silence threshold so a native alert/confirm cannot hang forever.
const PING_TIMEOUT_MS = 10_000;
const BACKEND_URL = "http://127.0.0.1:8000";
const SESSION_STATE_KEY = "task_session_state";

type PingAttempt = "pong" | "missing" | "timeout";
type StateUpdatedMessage = Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>;

// Service worker is the sole writer of storage.session; mirrors current run state in memory.
let currentState: TaskSessionState = INITIAL_TASK_SESSION;
let activeFetchAbort: AbortController | null = null;
let loadedFromSession = false;

// Clicking the toolbar icon opens the React side panel.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error("Failed to set side panel behavior:", error));

function toPanelMessage(state: TaskSessionState): StateUpdatedMessage {
  return {
    type: "STATE_UPDATED",
    run_id: state.run_id,
    status: state.status,
    reason: state.reason,
    pause_reason: state.pause_reason,
    amber_warning: state.amber_warning,
    message: state.message,
    ui_log: state.ui_log,
    pending_confirm: state.pending_confirm,
    last_error: state.last_error,
  };
}

async function ensureStateLoaded(): Promise<TaskSessionState> {
  if (loadedFromSession) return currentState;
  const stored = await chrome.storage.session.get(SESSION_STATE_KEY).catch(() => ({}));
  const raw = (stored as Record<string, unknown>)[SESSION_STATE_KEY];
  if (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as Partial<TaskSessionState>).run_id === "number" &&
    typeof (raw as Partial<TaskSessionState>).status === "string"
  ) {
    currentState = { ...INITIAL_TASK_SESSION, ...(raw as Partial<TaskSessionState>) };
  }
  loadedFromSession = true;
  return currentState;
}

async function persistSession(state: TaskSessionState): Promise<void> {
  await chrome.storage.session.set({ [SESSION_STATE_KEY]: state }).catch(() => {});
}

function emitPanelState(state: TaskSessionState): void {
  chrome.runtime.sendMessage(toPanelMessage(state)).catch(() => {});
}

function abortInFlightFetch(): void {
  activeFetchAbort?.abort();
  activeFetchAbort = null;
}

async function sendClearCursor(tabId: number | null, runId: RunId): Promise<void> {
  if (tabId === null) return;
  const message: WorkerToContentMessage = { type: "CLEAR_CURSOR", run_id: runId };
  await chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

async function sendEndTask(
  taskId: string,
  status: "done" | "failed" | "stopped",
  failureReason: string | null,
): Promise<void> {
  await fetch(`${BACKEND_URL}/tasks/${encodeURIComponent(taskId)}/end`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      status,
      failure_reason: failureReason,
      previous: null,
    }),
  }).catch((error) => console.warn("Failed to call /end:", error));
}

async function dispatch(event: TaskEvent): Promise<StateUpdatedMessage> {
  await ensureStateLoaded();
  const { nextState, effects } = reduceTask(currentState, event);
  currentState = nextState;

  for (const effect of effects) {
    await runEffect(effect);
  }
  return toPanelMessage(currentState);
}

async function runEffect(effect: TaskEffect): Promise<void> {
  switch (effect.type) {
    case "ABORT_FETCH":
      abortInFlightFetch();
      return;
    case "CLEAR_CURSOR":
      await sendClearCursor(currentState.tab_id, currentState.run_id);
      return;
    case "PERSIST":
      await persistSession(currentState);
      return;
    case "EMIT_STATE":
      emitPanelState(currentState);
      return;
    case "CREATE_TASK":
      await handleCreateTaskEffect(effect.run_id, effect.goal, effect.mode);
      return;
    case "REQUEST_STEP":
      await handleRequestStepEffect(effect.run_id, effect.mode);
      return;
    case "SHOW_GUIDE":
      await handleShowGuideEffect(effect.run_id, effect.action, effect.amber_warning);
      return;
    case "END_TASK":
      void sendEndTask(effect.task_id, effect.status, effect.failure_reason);
      return;
  }
}

async function pingTab(tab: chrome.tabs.Tab, runId: RunId): Promise<PingResult> {
  if (tab.id === undefined || isRestrictedUrl(tab.url)) {
    return "unsupported_page";
  }

  const ping: WorkerToContentMessage = { type: "PING", run_id: runId };
  const firstAttempt = await pingContentScript(tab.id, ping);
  if (firstAttempt === "pong") return "connected";
  if (firstAttempt === "timeout") return "injection_failed";

  try {
    const freshTab = await chrome.tabs.get(tab.id);
    if (isRestrictedUrl(freshTab.url)) return "unsupported_page";
  } catch {
    return "unsupported_page";
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    });
  } catch (error) {
    console.warn("Could not inject content script:", error);
    return "injection_failed";
  }

  return (await pingContentScript(tab.id, ping)) === "pong" ? "connected" : "injection_failed";
}

async function sendToTabWithTimeout<T>(
  tabId: number,
  message: WorkerToContentMessage,
  timeoutResult: T,
  mapResponse: (response: unknown) => T,
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((resolve) => {
    timerId = setTimeout(() => resolve(timeoutResult), PING_TIMEOUT_MS);
  });

  try {
    const request = chrome.tabs
      .sendMessage(tabId, message)
      .then(mapResponse)
      .catch(() => mapResponse(undefined));
    return await Promise.race([request, timeoutPromise]);
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

async function pingContentScript(tabId: number, ping: WorkerToContentMessage): Promise<PingAttempt> {
  return sendToTabWithTimeout<PingAttempt>(tabId, ping, "timeout", (response) => {
    const result = validateMessageForRun(response, ping.run_id);
    return result.ok && result.message.type === "PONG" ? "pong" : "missing";
  });
}

async function observeTab(
  tabId: number,
  runId: RunId,
  snapshotId: string,
): Promise<PageState | null> {
  const message: WorkerToContentMessage = {
    type: "OBSERVE",
    run_id: runId,
    snapshot_id: snapshotId,
    sticky_sensitive_ids: [],
  };
  return sendToTabWithTimeout<PageState | null>(tabId, message, null, (response) => {
    const validated = validateMessageForRun(response, runId);
    if (!validated.ok || validated.message.type !== "PAGE_STATE") return null;
    return validated.message.page_state;
  });
}

function formatStepEntry(step: number, action: Action, page: PageState): string {
  const target =
    action.element_id != null
      ? page.elements.find((element) => element.id === action.element_id)
      : undefined;
  const label = target?.label || target?.tag || "";
  const parts = [`Step ${step}: ${action.action}`];
  if (label) parts.push(`→ ${label}`);
  if (action.reason) parts.push(`— ${action.reason}`);
  return parts.join(" ");
}

function isRunStale(runId: number): boolean {
  return currentState.run_id !== runId || currentState.status !== "running";
}

async function handleCreateTaskEffect(runId: number, goal: string, mode: Mode): Promise<void> {
  const tabId = currentState.tab_id;
  if (tabId === null) {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "unsupported_page",
      failure_reason: null,
      message: "Open a normal http(s) page first.",
      log_entry: "Open a normal http(s) page first.",
    });
    return;
  }

  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "tab_closed",
      failure_reason: "tab_closed",
      message: "Task tab was closed.",
      log_entry: "Task tab was closed.",
    });
    return;
  }
  if (isRunStale(runId)) return;

  const pingResult = await pingTab(tab, runId);
  if (isRunStale(runId)) return;
  if (pingResult !== "connected") {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: pingResult,
      failure_reason: null,
      message:
        pingResult === "unsupported_page"
          ? "This page is restricted (unsupported_page)."
          : "Could not reach the page (injection_failed). Reload the tab and try again.",
      log_entry: `Failed: ${pingResult}`,
    });
    return;
  }

  abortInFlightFetch();
  const controller = new AbortController();
  activeFetchAbort = controller;

  let taskId: string;
  try {
    const resp = await fetch(`${BACKEND_URL}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal, mode, profile_keys: [] }),
      signal: controller.signal,
    });
    if (isRunStale(runId) || controller.signal.aborted) return;
    if (!resp.ok) {
      await dispatch({
        type: "FAIL",
        run_id: runId,
        error: "backend_error",
        failure_reason: "backend_error",
        message: `Backend /tasks returned HTTP ${resp.status}.`,
        log_entry: `Failed: backend_error (${resp.status})`,
      });
      return;
    }
    const data = (await resp.json()) as { task_id?: unknown };
    if (typeof data.task_id === "string" && data.task_id && (isRunStale(runId) || controller.signal.aborted)) {
      void sendEndTask(data.task_id, "stopped", null);
      return;
    }
    if (isRunStale(runId) || controller.signal.aborted) return;
    if (typeof data.task_id !== "string" || !data.task_id) {
      await dispatch({
        type: "FAIL",
        run_id: runId,
        error: "backend_error",
        failure_reason: "backend_error",
        message: "Backend /tasks returned an invalid task_id.",
        log_entry: "Failed: backend_error",
      });
      return;
    }
    taskId = data.task_id;
  } catch (error) {
    if (isRunStale(runId) || controller.signal.aborted) return;
    console.error("Failed to create task:", error);
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "backend_error",
      failure_reason: "backend_error",
      message: "Could not reach backend at http://127.0.0.1:8000.",
      log_entry: "Failed: backend_error",
    });
    return;
  } finally {
    if (activeFetchAbort === controller) activeFetchAbort = null;
  }

  await dispatch({ type: "TASK_CREATED", run_id: runId, task_id: taskId });
}

async function handleRequestStepEffect(runId: number, mode: Mode): Promise<void> {
  const tabId = currentState.tab_id;
  const taskId = currentState.task_id;
  if (tabId === null || taskId === null || isRunStale(runId)) return;

  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "tab_closed",
      failure_reason: "tab_closed",
      message: "Task tab was closed.",
      log_entry: "Task tab was closed.",
    });
    return;
  }
  if (isRunStale(runId)) return;
  if (isRestrictedUrl(tab.url)) {
    await dispatch({ type: "RESTRICTED_PAGE", run_id: runId });
    return;
  }

  const snapshotId = `s-${runId}-${currentState.step + 1}`;
  const pageState = await observeTab(tabId, runId, snapshotId);
  if (isRunStale(runId)) return;
  if (!pageState) {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "not_found",
      failure_reason: null,
      message: "Could not read interactive elements from this page.",
      log_entry: "Failed: could not read page",
    });
    return;
  }

  const requestId = crypto.randomUUID();
  await dispatch({ type: "SET_REQUEST_ID", run_id: runId, request_id: requestId });
  if (isRunStale(runId)) return;

  abortInFlightFetch();
  const controller = new AbortController();
  activeFetchAbort = controller;

  let outcome;
  try {
    outcome = await fetchStepWithRetry({
      url: `${BACKEND_URL}/tasks/${encodeURIComponent(taskId)}/step`,
      body: { mode, previous: null, user_reply: null, page: pageState },
      requestId,
      expectedRunId: runId,
      getRunId: () => currentState.run_id,
      signal: controller.signal,
      fetchImpl: fetch,
    });
  } finally {
    if (activeFetchAbort === controller) activeFetchAbort = null;
  }

  if (outcome.kind === "aborted" || isRunStale(runId)) return;

  if (outcome.kind === "rate_limited") {
    await dispatch({
      type: "RATE_LIMITED",
      run_id: runId,
      retry_after_seconds: outcome.retryAfterSeconds,
    });
    return;
  }
  if (outcome.kind === "model_error") {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "model_error",
      failure_reason: "model_error",
      message: "Model returned an invalid action (model_error).",
      log_entry: "Failed: model_error",
    });
    return;
  }
  if (outcome.kind === "backend_error") {
    const suffix = outcome.status !== null ? ` (${outcome.status})` : "";
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "backend_error",
      failure_reason: "backend_error",
      message: `Backend /step failed${suffix}.`,
      log_entry: `Failed: backend_error${suffix}`,
    });
    return;
  }

  const data = outcome.data as { step?: unknown; action?: unknown };
  if (typeof data.step !== "number" || !isAction(data.action)) {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "backend_error",
      failure_reason: "backend_error",
      message: "Backend /step returned an invalid payload.",
      log_entry: "Failed: backend_error",
    });
    return;
  }

  const { step, action } = { step: data.step, action: data.action };
  if (action.snapshot_id !== snapshotId) {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "stale_snapshot",
      failure_reason: null,
      message: `Rejected stale action (expected ${snapshotId}, got ${action.snapshot_id}).`,
      log_entry: `Rejected stale snapshot: ${action.snapshot_id}`,
    });
    return;
  }

  const logEntry = formatStepEntry(step, action, pageState);
  if (action.action === "done") {
    await dispatch({
      type: "COMPLETE",
      run_id: runId,
      step,
      message: action.message ?? action.reason ?? "Done.",
      log_entry: logEntry,
    });
    return;
  }
  if (action.action === "fail") {
    await dispatch({
      type: "FAIL",
      run_id: runId,
      error: "agent_gave_up",
      failure_reason: "agent_gave_up",
      message: action.message ?? action.reason ?? "Task failed.",
      log_entry: logEntry,
    });
    return;
  }
  if (action.action === "ask_user") {
    await dispatch({
      type: "ASK_USER",
      run_id: runId,
      step,
      message: action.message ?? action.reason ?? "Input needed.",
      log_entry: logEntry,
    });
    return;
  }

  await dispatch({
    type: "GUIDE_STEP",
    run_id: runId,
    step,
    action,
    amber_warning: false,
    message: action.reason || null,
    log_entry: logEntry,
  });
}

async function handleShowGuideEffect(
  runId: number,
  action: Action,
  amberWarning: boolean,
): Promise<void> {
  const tabId = currentState.tab_id;
  if (
    tabId === null ||
    currentState.run_id !== runId ||
    action.element_id === undefined ||
    action.element_id === null
  ) {
    return;
  }
  const guideMessage: WorkerToContentMessage = {
    type: "GUIDE",
    run_id: runId,
    snapshot_id: action.snapshot_id,
    action,
    amber_warning: amberWarning,
  };
  const occluded = await sendToTabWithTimeout<boolean>(tabId, guideMessage, false, (response) => {
    const validated = validateMessageForRun(response, runId);
    return (
      validated.ok &&
      validated.message.type === "GUIDE_EVENT" &&
      validated.message.event === "occluded"
    );
  });
  if (occluded && currentState.run_id === runId && currentState.status === "waiting_user") {
    currentState = {
      ...currentState,
      amber_warning: true,
      last_error: "occluded",
      message: "Target element is covered by another element.",
      ui_log: [...currentState.ui_log, "Target element is occluded"],
    };
    await persistSession(currentState);
    emitPanelState(currentState);
  }
}

async function handleTestPing(runId: RunId): Promise<PingResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return "unsupported_page";
  return pingTab(tab, runId);
}

let debugObserveSequence = 0;

async function handleTestObserve(
  runId: RunId,
): Promise<{ result: ObserveDebugResult; count: number; omitted_count: number }> {
  const failed = (result: ObserveDebugResult) => ({ result, count: 0, omitted_count: 0 });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) return failed("unsupported_page");
  const pingResult = await pingTab(tab, runId);
  if (pingResult !== "connected") return failed(pingResult);

  debugObserveSequence += 1;
  const message: WorkerToContentMessage = {
    type: "TEST_OBSERVE",
    run_id: runId,
    snapshot_id: `debug-${runId}-${debugObserveSequence}`,
  };
  const counts = await sendToTabWithTimeout<{ count: number; omitted_count: number } | null>(
    tab.id,
    message,
    null,
    (response) => {
      const validated = validateMessageForRun(response, runId);
      if (!validated.ok || validated.message.type !== "TEST_OBSERVE_COUNT") return null;
      return { count: validated.message.count, omitted_count: validated.message.omitted_count };
    },
  );
  if (!counts) return failed("observe_failed");
  return { result: "connected", count: counts.count, omitted_count: counts.omitted_count };
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Reject privileged Panel->Worker messages sent from a content script or another extension.
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

  const result = validateMessage(message);
  if (!result.ok) {
    return false;
  }

  const msg = result.message;

  if (msg.type === "GET_STATE") {
    void ensureStateLoaded().then((state) => sendResponse(toPanelMessage(state)));
    return true;
  }

  if (msg.type === "START_TASK") {
    void chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) =>
        dispatch({
          type: "START",
          goal: msg.goal,
          mode: msg.mode,
          tab_id: tab?.id ?? null,
        }),
      )
      .then((panelState) => sendResponse(panelState));
    return true;
  }

  if (msg.type === "SET_MODE") {
    void dispatch({ type: "SET_MODE", mode: msg.mode }).then((panelState) =>
      sendResponse(panelState),
    );
    return true;
  }

  if (msg.type === "PAUSE") {
    void dispatch({ type: "PAUSE" }).then((panelState) => sendResponse(panelState));
    return true;
  }

  if (msg.type === "RESUME") {
    void dispatch({ type: "RESUME" }).then((panelState) => sendResponse(panelState));
    return true;
  }

  if (msg.type === "STOP") {
    void dispatch({ type: "STOP" }).then((panelState) => sendResponse(panelState));
    return true;
  }

  if (msg.type === "CONTINUE") {
    void dispatch({ type: "CONTINUE", run_id: msg.run_id }).then((panelState) =>
      sendResponse(panelState),
    );
    return true;
  }

  if (msg.type === "USER_REPLY") {
    void dispatch({ type: "USER_REPLY", run_id: msg.run_id, text: msg.text }).then(
      (panelState) => sendResponse(panelState),
    );
    return true;
  }

  if (msg.type === "CONFIRM") {
    void dispatch({ type: "CONFIRM", run_id: msg.run_id, decision: msg.decision }).then(
      (panelState) => sendResponse(panelState),
    );
    return true;
  }

  if (msg.type === "TEST_PING_ACTIVE_TAB") {
    void handleTestPing(msg.run_id)
      .catch(() => "injection_failed" as const)
      .then((pingResult) => {
        const reply: WorkerToPanelMessage = {
          type: "TEST_PING_RESULT",
          run_id: msg.run_id,
          result: pingResult,
        };
        sendResponse(reply);
      });
    return true;
  }

  if (msg.type === "TEST_OBSERVE_ACTIVE_TAB") {
    void handleTestObserve(msg.run_id)
      .catch(() => ({ result: "observe_failed" as const, count: 0, omitted_count: 0 }))
      .then((observeResult) => {
        const reply: WorkerToPanelMessage = {
          type: "TEST_OBSERVE_RESULT",
          run_id: msg.run_id,
          result: observeResult.result,
          count: observeResult.count,
          omitted_count: observeResult.omitted_count,
        };
        sendResponse(reply);
      });
    return true;
  }

  return false;
});
