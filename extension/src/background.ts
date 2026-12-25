import type {
  Action,
  ObserveDebugResult,
  PageState,
  PingResult,
  RunId,
  WorkerToContentMessage,
  WorkerToPanelMessage,
} from "./core/messages";
import {
  isTrustedExtensionSender,
  validateMessage,
  validateMessageForRun,
} from "./core/messages";
import { isRestrictedUrl } from "./core/restricted-urls";

// Match docs/edges.md silence threshold so a native alert/confirm cannot hang forever.
const PING_TIMEOUT_MS = 10_000;
const BACKEND_URL = "http://127.0.0.1:8000";
const SESSION_STATE_KEY = "last_panel_state";

type PingAttempt = "pong" | "missing" | "timeout";
type StateUpdatedMessage = Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>;

const IDLE_STATE: StateUpdatedMessage = {
  type: "STATE_UPDATED",
  run_id: 0,
  status: "idle",
  reason: null,
  pause_reason: null,
  amber_warning: false,
  message: null,
  ui_log: [],
  pending_confirm: null,
  last_error: null,
};

// Clicking the toolbar icon opens the React side panel.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error("Failed to set side panel behavior:", error));

async function saveAndEmitState(state: StateUpdatedMessage): Promise<StateUpdatedMessage> {
  await chrome.storage.session.set({ [SESSION_STATE_KEY]: state }).catch(() => {});
  chrome.runtime.sendMessage(state).catch(() => {});
  return state;
}

async function readSavedState(): Promise<StateUpdatedMessage> {
  const stored = await chrome.storage.session.get(SESSION_STATE_KEY).catch(() => ({}));
  const raw = (stored as Record<string, unknown>)[SESSION_STATE_KEY];
  const validated = validateMessage(raw);
  if (validated.ok && validated.message.type === "STATE_UPDATED") {
    return validated.message;
  }
  return IDLE_STATE;
}

/**
 * Check the tab's content script connection. A missing PONG triggers exactly one
 * executeScript injection (for tabs that were already open before install/reload),
 * then a single PING retry.
 */
async function pingTab(tab: chrome.tabs.Tab, runId: RunId): Promise<PingResult> {
  if (tab.id === undefined || isRestrictedUrl(tab.url)) {
    return "unsupported_page";
  }

  const ping: WorkerToContentMessage = { type: "PING", run_id: runId };
  const firstAttempt = await pingContentScript(tab.id, ping);
  if (firstAttempt === "pong") {
    return "connected";
  }
  if (firstAttempt === "timeout") {
    return "injection_failed";
  }

  // Re-check the tab URL before injecting in case it navigated to a restricted page mid-flight.
  try {
    const freshTab = await chrome.tabs.get(tab.id);
    if (isRestrictedUrl(freshTab.url)) {
      return "unsupported_page";
    }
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
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

async function pingContentScript(
  tabId: number,
  ping: WorkerToContentMessage,
): Promise<PingAttempt> {
  return sendToTabWithTimeout<PingAttempt>(tabId, ping, "timeout", (response) => {
    const result = validateMessageForRun(response, ping.run_id);
    return result.ok && result.message.type === "PONG" ? "pong" : "missing";
  });
}

async function handleTestPing(runId: RunId): Promise<PingResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    return "unsupported_page";
  }
  return pingTab(tab, runId);
}

interface ObserveDebugReply {
  result: ObserveDebugResult;
  count: number;
  omitted_count: number;
}

interface ObserveDebugCounts {
  count: number;
  omitted_count: number;
}

let debugObserveSequence = 0;

async function requestTestObserve(
  tabId: number,
  runId: RunId,
): Promise<ObserveDebugCounts | null> {
  debugObserveSequence += 1;
  const observeMessage: WorkerToContentMessage = {
    type: "TEST_OBSERVE",
    run_id: runId,
    snapshot_id: `debug-${runId}-${debugObserveSequence}`,
  };
  return sendToTabWithTimeout<ObserveDebugCounts | null>(
    tabId,
    observeMessage,
    null,
    (response) => {
      const validated = validateMessageForRun(response, runId);
      if (!validated.ok || validated.message.type !== "TEST_OBSERVE_COUNT") {
        return null;
      }
      return {
        count: validated.message.count,
        omitted_count: validated.message.omitted_count,
      };
    },
  );
}

// TEMPORARY (Ticket 04): side-panel debug trigger reads + highlights the active tab.
async function handleTestObserve(runId: RunId): Promise<ObserveDebugReply> {
  const failed = (result: ObserveDebugResult): ObserveDebugReply => ({
    result,
    count: 0,
    omitted_count: 0,
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    return failed("unsupported_page");
  }

  const pingResult = await pingTab(tab, runId);
  if (pingResult !== "connected") {
    return failed(pingResult);
  }

  const counts = await requestTestObserve(tab.id, runId);
  if (!counts) {
    return failed("observe_failed");
  }
  return {
    result: "connected",
    count: counts.count,
    omitted_count: counts.omitted_count,
  };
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
    if (!validated.ok || validated.message.type !== "PAGE_STATE") {
      return null;
    }
    return validated.message.page_state;
  });
}

function isActionRecord(value: unknown): value is Action {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.snapshot_id === "string" && typeof candidate.action === "string";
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

/**
 * Ticket 12 single-step tracer bullet:
 * panel START_TASK -> OBSERVE -> POST /tasks -> POST /tasks/{id}/step -> GUIDE cursor.
 * Full TaskController loop, abort races, and recovery land in Tickets 13-16.
 */
async function handleSingleStepStart(
  runId: RunId,
  goal: string,
  mode: "guide" | "do",
): Promise<StateUpdatedMessage> {
  const fail = (error: string, message: string, log: string[] = []): Promise<StateUpdatedMessage> =>
    saveAndEmitState({
      type: "STATE_UPDATED",
      run_id: runId,
      status: "failed",
      reason: null,
      pause_reason: null,
      amber_warning: false,
      message,
      ui_log: log.length > 0 ? log : [message],
      pending_confirm: null,
      last_error: error,
    });

  await saveAndEmitState({
    ...IDLE_STATE,
    run_id: runId,
    status: "running",
    message: "Reading active page…",
    ui_log: [`Started: ${goal}`],
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    return fail("unsupported_page", "Open a normal http(s) page first.");
  }

  const pingResult = await pingTab(tab, runId);
  if (pingResult !== "connected") {
    return fail(
      pingResult,
      pingResult === "unsupported_page"
        ? "This page is restricted (unsupported_page)."
        : "Could not reach the page (injection_failed). Reload the tab and try again.",
    );
  }

  const snapshotId = `s-${runId}-1`;
  const pageState = await observeTab(tab.id, runId, snapshotId);
  if (!pageState) {
    return fail("not_found", "Could not read interactive elements from this page.");
  }

  let taskId: string;
  try {
    const taskResp = await fetch(`${BACKEND_URL}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal, mode, profile_keys: [] }),
    });
    if (!taskResp.ok) {
      return fail("backend_error", `Backend /tasks returned HTTP ${taskResp.status}.`);
    }
    const taskData = (await taskResp.json()) as { task_id?: unknown };
    if (typeof taskData.task_id !== "string" || !taskData.task_id) {
      return fail("backend_error", "Backend /tasks returned an invalid task_id.");
    }
    taskId = taskData.task_id;
  } catch (error) {
    console.error("Failed to create task:", error);
    return fail("backend_error", "Could not reach backend at http://127.0.0.1:8000.");
  }

  let step: number;
  let action: Action;
  try {
    const stepResp = await fetch(`${BACKEND_URL}/tasks/${encodeURIComponent(taskId)}/step`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        request_id: crypto.randomUUID(),
        mode,
        previous: null,
        user_reply: null,
        page: pageState,
      }),
    });
    if (stepResp.status === 429) {
      return saveAndEmitState({
        type: "STATE_UPDATED",
        run_id: runId,
        status: "paused",
        reason: null,
        pause_reason: "rate_limited",
        amber_warning: false,
        message: "Rate limited by LLM providers. Wait and try again.",
        ui_log: [`Started: ${goal}`, "Paused: rate_limited"],
        pending_confirm: null,
        last_error: "timeout",
      });
    }
    if (stepResp.status === 422) {
      return fail("model_error", "Model returned an invalid action (model_error).");
    }
    if (!stepResp.ok) {
      return fail("backend_error", `Backend /step returned HTTP ${stepResp.status}.`);
    }
    const stepData = (await stepResp.json()) as { step?: unknown; action?: unknown };
    if (typeof stepData.step !== "number" || !isActionRecord(stepData.action)) {
      return fail("backend_error", "Backend /step returned an invalid payload.");
    }
    step = stepData.step;
    action = stepData.action;
  } catch (error) {
    console.error("Failed to fetch /step:", error);
    return fail("backend_error", "Network error calling backend /step.");
  }

  // Reject stale snapshot_id strictly before moving the ghost cursor.
  if (action.snapshot_id !== snapshotId) {
    return fail(
      "stale_snapshot",
      `Rejected stale action (expected ${snapshotId}, got ${action.snapshot_id}).`,
      [`Started: ${goal}`, `Rejected stale snapshot: ${action.snapshot_id}`],
    );
  }

  const logEntry = formatStepEntry(step, action, pageState);
  let occluded = false;

  if (
    action.element_id !== undefined &&
    action.element_id !== null &&
    (action.action === "click" ||
      action.action === "type" ||
      action.action === "select" ||
      action.action === "scroll")
  ) {
    const guideMessage: WorkerToContentMessage = {
      type: "GUIDE",
      run_id: runId,
      snapshot_id: snapshotId,
      action,
      amber_warning: false,
    };
    occluded = await sendToTabWithTimeout<boolean>(tab.id, guideMessage, false, (response) => {
      const validated = validateMessageForRun(response, runId);
      return (
        validated.ok &&
        validated.message.type === "GUIDE_EVENT" &&
        validated.message.event === "occluded"
      );
    });
  }

  const uiLog = occluded
    ? [`Started: ${goal}`, `${logEntry} (occluded)`]
    : [`Started: ${goal}`, logEntry];

  if (action.action === "done") {
    return saveAndEmitState({
      ...IDLE_STATE,
      run_id: runId,
      status: "done",
      message: action.message ?? action.reason ?? "Done.",
      ui_log: uiLog,
    });
  }
  if (action.action === "fail") {
    return fail("agent_gave_up", action.message ?? action.reason ?? "Task failed.", uiLog);
  }
  if (action.action === "ask_user") {
    return saveAndEmitState({
      ...IDLE_STATE,
      run_id: runId,
      status: "waiting_user",
      reason: "question",
      message: action.message ?? action.reason ?? null,
      ui_log: uiLog,
    });
  }

  return saveAndEmitState({
    ...IDLE_STATE,
    run_id: runId,
    status: "waiting_user",
    reason: "guide_action",
    amber_warning: occluded,
    message: occluded
      ? "Target element is covered by another element."
      : action.reason || null,
    ui_log: uiLog,
    last_error: occluded ? "occluded" : null,
  });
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

  if (result.message.type === "GET_STATE") {
    void readSavedState().then((state) => sendResponse(state));
    return true;
  }

  if (result.message.type === "START_TASK") {
    const { run_id, goal, mode } = result.message;
    void handleSingleStepStart(run_id, goal, mode)
      .catch((error) => {
        console.error("START_TASK failed:", error);
        return saveAndEmitState({
          ...IDLE_STATE,
          run_id,
          status: "failed",
          message: "Unexpected error running task.",
          ui_log: ["Unexpected error running task."],
          last_error: "backend_error",
        });
      })
      .then((state) => sendResponse(state));
    return true;
  }

  if (result.message.type === "TEST_PING_ACTIVE_TAB") {
    const { run_id } = result.message;
    void handleTestPing(run_id)
      .catch(() => "injection_failed" as const)
      .then((pingResult) => {
        const reply: WorkerToPanelMessage = {
          type: "TEST_PING_RESULT",
          run_id,
          result: pingResult,
        };
        sendResponse(reply);
      });
    return true;
  }

  if (result.message.type === "TEST_OBSERVE_ACTIVE_TAB") {
    const { run_id } = result.message;
    void handleTestObserve(run_id)
      .catch(() => ({
        result: "observe_failed" as const,
        count: 0,
        omitted_count: 0,
      }))
      .then((observeResult) => {
        const reply: WorkerToPanelMessage = {
          type: "TEST_OBSERVE_RESULT",
          run_id,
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
