import { promptIntent } from "./core/intent";
import type {
  Action,
  ConfirmBinding,
  ContentToWorkerMessage,
  Mode,
  ObserveDebugResult,
  PageState,
  PingResult,
  RunId,
  WorkerToContentMessage,
  WorkerToPanelMessage,
} from "./core/messages";
import {
  confirmFocusIsCurrent, noteConfirmFocus, sameConfirmBinding, verifyFocusedConfirm,
  type ConfirmFocusObservation, type ConfirmFocusScope,
} from "./core/confirm";
import {
  isAction,
  isTrustedExtensionSender,
  validateMessage,
  validateMessageForRun,
} from "./core/messages";
import { normalizeProfile, profileKeys, profilePermissions, resolveProfileValue } from "./core/profile";
import { redactText, redactPage } from "./core/redaction";
import { isRestrictedUrl } from "./core/restricted-urls";
import { hashAction, hashPageState, stripUrlQueryAndFragment } from "./core/page-observer";
import { canReadTabDocument, isInitialBlankDocument, resolveFocusedTabId } from "./core/tab-lifecycle";
import {
  INITIAL_TASK_SESSION,
  buildStepPayload,
  fetchStepWithRetry,
  reduceTask,
  type TaskEffect,
  type TaskEvent,
  type TaskSessionState,
} from "./core/task-controller";

// Match docs/edges.md silence threshold so a native alert/confirm cannot hang forever.
const PING_TIMEOUT_MS = 10_000;
// Browser navigation is separate from the content script's 5-second DOM settle.
const NAVIGATION_WAIT_MS = 15_000;
const BACKEND_URL = "http://127.0.0.1:8000";
const SESSION_STATE_KEY = "task_session_state";
const AMBER_WARNING = "This may submit or pay. Check first.";

type PingAttempt = "pong" | "missing" | "timeout";
type PingTabResult = PingResult | "timeout";
type StateUpdatedMessage = Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>;

// Service worker is the sole writer of storage.session; mirrors current run state in memory.
let currentState: TaskSessionState = INITIAL_TASK_SESSION;
let activeFetchAbort: AbortController | null = null;
let activeNavigationWait: AbortController | null = null;
let creatingRunId: RunId | null = null;
let focusEventSequence = 0;
// Transient: worker restart always clears the pending confirmation.
// Keep resolved values out of persisted actions, page tooltips and model traffic.
let profilePlan: { runId: number; action: Action; value: string; grants: string[]; prompt: string } | null = null;

async function readProfile() {
  return normalizeProfile((await chrome.storage.local.get("profile")).profile);
}

let confirmFocus: ConfirmFocusScope | null = null;
// Only a genuine Guide step accepts page signals; GUIDE also renders Do warnings.
let activeGuide: { runId: RunId; tabId: number; snapshotId: string } | null = null;
let loadedFromSession = false;
let startupRecoveryPromise: Promise<void> | null = null;

// Clicking the toolbar icon opens the React side panel.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error("Failed to set side panel behavior:", error));

// Recover task state once on service worker startup (never replays actions).
void recoverOnStartup();

async function recoverOnStartup(): Promise<void> {
  if (!startupRecoveryPromise) {
    startupRecoveryPromise = (async () => {
      await ensureStateLoaded();
      if (currentState.status === "running" || currentState.status === "waiting_user") {
        // Run directly (not via dispatch) so dispatch can safely await recoverOnStartup().
        const { nextState, effects } = reduceTask(currentState, { type: "WORKER_RESTART" });
        currentState = nextState;
        for (const effect of effects) {
          await runEffect(effect, nextState.run_id);
        }
      }
    })();
  }
  await startupRecoveryPromise;
}

function toPanelMessage(state: TaskSessionState): StateUpdatedMessage {
  return {
    type: "STATE_UPDATED",
    run_id: state.run_id,
    status: state.status,
    reason: state.reason,
    pause_reason: state.pause_reason,
    amber_warning: state.amber_warning,
    message: profilePlan?.runId === state.run_id && state.pending_action === profilePlan.action &&
      state.status === "waiting_user" ? profilePlan.prompt : state.message,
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
  activeNavigationWait?.abort();
  activeNavigationWait = null;
}

function sendClearCursor(tabId: number | null, runId: RunId): void {
  if (tabId === null) return;
  const message: WorkerToContentMessage = { type: "CLEAR_CURSOR", run_id: runId };
  void chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => {});
}

async function sendEndTask(
  taskId: string,
  status: "done" | "failed" | "stopped",
  failureReason: string | null,
  previous: ReturnType<typeof buildStepPayload>["previous"] = null,
): Promise<void> {
  await fetch(`${BACKEND_URL}/tasks/${encodeURIComponent(taskId)}/end`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      status,
      failure_reason: failureReason,
      previous,
    }),
  }).catch((error) => console.warn("Failed to call /end:", error));
}

async function dispatch(event: TaskEvent): Promise<StateUpdatedMessage> {
  await recoverOnStartup();
  // A raw browser focus event may invalidate an already-returned live check
  // while this dispatch was awaiting startup/another event.
  if (event.type === "CONFIRM_TARGET_CHECKED" && !confirmFocusIsCurrent(confirmFocus, event.binding)) {
    return toPanelMessage(currentState);
  }
  let { nextState, effects } = reduceTask(currentState, event);
  // If a loss arrived while the safety-stop dispatch itself was queued, the
  // first scoped event may have found no pending binding yet. Discard it here
  // before displaying a confirmation that can no longer be approved.
  if (event.type === "SAFETY_STOP" && event.pending_confirm && nextState.pending_confirm &&
      sameConfirmBinding(event.pending_confirm, nextState.pending_confirm) &&
      !confirmFocusIsCurrent(confirmFocus, nextState.pending_confirm) && nextState.tab_id !== null) {
    ({ nextState, effects } = reduceTask(nextState, {
      type: "CONFIRM_FOCUS_LOST", binding: nextState.pending_confirm, tab_id: nextState.tab_id,
    }));
    void refreshBrowserFocus();
  }
  currentState = nextState;
  if (profilePlan && profilePlan.runId !== nextState.run_id) profilePlan = null;
  if (confirmFocus && (nextState.run_id !== confirmFocus.binding.run_id ||
      (nextState.status === "waiting_user" && !nextState.pending_confirm))) confirmFocus = null;

  for (const effect of effects) {
    await runEffect(effect, nextState.run_id);
  }
  return toPanelMessage(currentState);
}

async function runEffect(effect: TaskEffect, transitionRunId: RunId): Promise<void> {
  switch (effect.type) {
    case "ABORT_FETCH":
      abortInFlightFetch();
      return;
    case "CLEAR_CURSOR":
      if (effect.tab_id !== undefined || currentState.run_id === transitionRunId) {
        sendClearCursor(effect.tab_id !== undefined ? effect.tab_id : currentState.tab_id,
          effect.run_id ?? transitionRunId);
      }
      return;
    case "REINJECT_AND_READ":
      await handleReinjectAndReadEffect(effect.run_id, effect.tab_id);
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
    case "ACT":
      await executeAction(effect);
      return;
    case "VERIFY_CONFIRM":
      await verifyConfirmEffect(effect.tab_id, effect.binding);
      return;
    case "END_TASK":
      void sendEndTask(effect.task_id, effect.status, effect.failure_reason, effect.previous);
      return;
  }
}

async function pingTab(tab: chrome.tabs.Tab, runId: RunId): Promise<PingTabResult> {
  if (tab.id === undefined || isRestrictedUrl(tab.url)) {
    return "unsupported_page";
  }

  const ping: WorkerToContentMessage = { type: "PING", run_id: runId };
  const firstAttempt = await pingContentScript(tab.id, ping);
  if (firstAttempt === "pong") return "connected";
  if (firstAttempt === "timeout") return "timeout";

  try {
    const freshTab = await chrome.tabs.get(tab.id);
    if (isRestrictedUrl(freshTab.url)) return "unsupported_page";
  } catch {
    return "unsupported_page";
  }

  try {
    const injected = await withTabDeadline(chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    }));
    if (injected === "timeout") return "timeout";
  } catch (error) {
    console.warn("Could not inject content script:", error);
    return "injection_failed";
  }

  const secondAttempt = await pingContentScript(tab.id, ping);
  if (secondAttempt === "pong") return "connected";
  return secondAttempt === "timeout" ? "timeout" : "injection_failed";
}

function asPingResult(result: PingTabResult): PingResult {
  return result === "timeout" ? "injection_failed" : result;
}

/** A blocked renderer cannot answer messages or run injected scripts. */
async function withTabDeadline<T>(request: Promise<T>): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), PING_TIMEOUT_MS);
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function requestTab<T>(
  tabId: number,
  message: WorkerToContentMessage,
  mapResponse: (response: unknown) => T,
  documentId?: string,
) {
  return withTabDeadline(chrome.tabs
    .sendMessage(tabId, message, documentId ? { documentId } : { frameId: 0 })
    .then(mapResponse, () => mapResponse(undefined)));
}

async function pingContentScript(tabId: number, ping: WorkerToContentMessage): Promise<PingAttempt> {
  return requestTab<PingAttempt>(tabId, ping, (response) => {
    const result = validateMessageForRun(response, ping.run_id);
    return result.ok && result.message.type === "PONG" ? "pong" : "missing";
  });
}

async function observeTab(
  tabId: number,
  runId: RunId,
  snapshotId: string,
  documentId?: string,
): Promise<PageState | null | "timeout"> {
  const message: WorkerToContentMessage = {
    type: "OBSERVE",
    run_id: runId,
    snapshot_id: snapshotId,
    sticky_sensitive_ids: [],
  };
  return requestTab<PageState | null>(tabId, message, (response) => {
    const validated = validateMessageForRun(response, runId);
    if (!validated.ok || validated.message.type !== "PAGE_STATE" ||
        validated.message.page_state.snapshot_id !== snapshotId) return null;
    return validated.message.page_state;
  }, documentId);
}

async function checkActionSafety(tabId: number, runId: RunId, action: Action, profileCheck: boolean) {
  type Result = Extract<ContentToWorkerMessage, { type: "ACTION_SAFETY_RESULT" }>;
  const message: WorkerToContentMessage = {
    type: profileCheck ? "CHECK_PROFILE_TARGET" : "CHECK_ACTION_SAFETY",
    run_id: runId,
    snapshot_id: action.snapshot_id,
    action: { action: action.action, element_id: action.element_id, press_enter: action.press_enter },
  };
  return requestTab<Result | null>(tabId, message, (response) => {
    const result = validateMessageForRun(response, runId);
    if (!result.ok || result.message.type !== "ACTION_SAFETY_RESULT" ||
        result.message.snapshot_id !== action.snapshot_id ||
        (result.message.binding && result.message.binding.element_id !== action.element_id)) return null;
    return result.message;
  });
}

async function verifyConfirmEffect(tabId: number, binding: ConfirmBinding): Promise<void> {
  const current = (): boolean =>
    currentState.tab_id === tabId && currentState.run_id === binding.run_id &&
    currentState.status === "waiting_user" && currentState.reason === "safety" &&
    confirmFocusIsCurrent(confirmFocus, binding) &&
    currentState.pending_confirm !== null && sameConfirmBinding(currentState.pending_confirm, binding);
  const readTab = async () => {
    const focusedId = await readFocusedTabId();
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    return tab && { ...tab, active: tab.active && focusedId === tabId };
  };
  const outcome = await verifyFocusedConfirm(binding, current, readTab, async () => {
    const reply = await requestTab<boolean>(
      tabId,
      { type: "CHECK_CONFIRM_TARGET", run_id: binding.run_id, binding },
      (response) => {
        const result = validateMessageForRun(response, binding.run_id);
        return result.ok && result.message.type === "CONFIRM_TARGET_RESULT" && result.message.valid;
      },
    );
    if (reply === "timeout") {
      await dispatch({ type: "CONTENT_SILENT", run_id: binding.run_id });
      return false;
    }
    return reply;
  });
  if (!current() || outcome === "cancelled") return;
  if (outcome === "tab_closed") {
    await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
    return;
  }
  await dispatch({
    type: "CONFIRM_TARGET_CHECKED", binding, valid: outcome === "valid", tab_active: outcome !== "inactive",
  });
  if (outcome === "inactive") {
    // A rapid return to the tab could precede the reducer's wait transition.
    // Reconcile once so that an already-active resumed tab won't wait forever.
    const waiting = () => currentState.tab_id === tabId && currentState.run_id === binding.run_id + 1 &&
      currentState.status === "running" && currentState.waiting_for_tab_focus;
    if (!waiting()) return;
    const tab = await readTab();
    if (!waiting()) return;
    if (!tab) await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
    else if (tab.active) await dispatch({ type: "TAB_SWITCHED", active_tab_id: tabId });
  }
}

type NavigationResult =
  | { kind: "ready"; tab: chrome.tabs.Tab }
  | { kind: "silent" }
  | { kind: "closed" }
  | { kind: "timeout" }
  | { kind: "cancelled" };

/** Wait for a readable document, never the temporary blank from a just-opened popup. */
function waitForTabLoad(
  tab: chrome.tabs.Tab, awaitingInitialPopup: boolean, signal: AbortSignal,
): Promise<NavigationResult> {
  const tabId = tab.id;
  if (signal.aborted) return Promise.resolve({ kind: "cancelled" });
  if (tabId === undefined) return Promise.resolve({ kind: "closed" });
  const ready = (candidate: chrome.tabs.Tab): boolean => canReadTabDocument(candidate, awaitingInitialPopup);
  if (ready(tab)) return Promise.resolve({ kind: "ready", tab });
  return new Promise((resolve) => {
    let finished = false;
    const finish = (result: NavigationResult): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "cancelled" });
    const onUpdated = (id: number, _change: chrome.tabs.OnUpdatedInfo, fresh: chrome.tabs.Tab): void => {
      if (id === tabId && ready(fresh)) {
        finish({ kind: "ready", tab: fresh });
      }
    };
    const onRemoved = (id: number): void => {
      if (id === tabId) finish({ kind: "closed" });
    };
    const timer = setTimeout(() => {
      void chrome.tabs.get(tabId).then((fresh) => {
        // Never infer that an in-progress load committed merely because time ran out.
        finish(ready(fresh) ? { kind: "ready", tab: fresh } : { kind: "timeout" });
      }, () => finish({ kind: "closed" }));
    }, NAVIGATION_WAIT_MS);
    // A beforeunload dialog can block the outgoing tab while navigation is pending.
    if (!awaitingInitialPopup && !isRestrictedUrl(tab.url)) {
      void pingContentScript(tabId, { type: "PING", run_id: currentState.run_id }).then((result) => {
        if (result === "timeout") finish({ kind: "silent" });
      });
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    signal.addEventListener("abort", onAbort, { once: true });
    // The tab may have finished before the listeners were registered.
    void chrome.tabs.get(tabId).then((fresh) => {
      if (ready(fresh)) finish({ kind: "ready", tab: fresh });
    }, () => finish({ kind: "closed" }));
  });
}

/** Bind the observation to a document, including same-URL reloads. */
function identifyDocument(tabId: number) {
  return withTabDeadline(chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    injectImmediately: true,
    func: () => ({ url: document.URL, scrollX: window.scrollX, scrollY: window.scrollY }),
  }).then(([frame]) => frame?.documentId && frame.result
    ? { id: frame.documentId, ...frame.result }
    : null).catch(() => null));
}

function matchesActiveGuide(tabId: number | undefined, runId: RunId, snapshotId?: string): boolean {
  return activeGuide?.tabId === tabId && activeGuide?.runId === runId &&
    (snapshotId === undefined || activeGuide?.snapshotId === snapshotId);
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

function readFocusedTabId(): Promise<number | null> {
  return resolveFocusedTabId(
    () => chrome.windows.getLastFocused({ windowTypes: ["normal", "popup"] }),
    async (windowId) => (await chrome.tabs.query({ active: true, windowId }))[0],
  );
}

async function refreshBrowserFocus(): Promise<void> {
  const sequence = ++focusEventSequence;
  await recoverOnStartup();
  const activeTabId = await readFocusedTabId();
  if (sequence !== focusEventSequence) return;
  await dispatch({ type: "TAB_SWITCHED", active_tab_id: activeTabId });
}

function observeConfirmFocus(observation: ConfirmFocusObservation): void {
  const scope = confirmFocus;
  if (!scope || scope.binding.run_id !== currentState.run_id || scope.tabId !== currentState.tab_id ||
      scope.lost) return;
  const next = noteConfirmFocus(scope, observation);
  if (next === scope) return;
  // Latch synchronously, before a latest-wins async focus query can coalesce
  // A → B → A into just A. Never let the old live check approve this run.
  confirmFocus = next;
  void dispatch({
    type: "CONFIRM_FOCUS_LOST", binding: scope.binding, tab_id: scope.tabId,
  }).then(() => refreshBrowserFocus());
}

async function stepTabIsFocused(runId: RunId, tabId: number): Promise<boolean> {
  const activeTabId = await readFocusedTabId();
  if (isRunStale(runId)) return false;
  if (activeTabId === tabId) return true;
  await dispatch({ type: "TAB_SWITCHED", active_tab_id: activeTabId });
  // Do not miss a focus return that overtook this asynchronous query.
  void refreshBrowserFocus();
  return false;
}

function failRun(
  runId: number,
  error: string,
  failureReason: string | null,
  message: string,
  logEntry: string = `Failed: ${error}`,
): Promise<StateUpdatedMessage> {
  return dispatch({
    type: "FAIL",
    run_id: runId,
    error,
    failure_reason: failureReason,
    message,
    log_entry: logEntry,
  });
}

async function handleCreateTaskEffect(runId: number, goal: string, mode: Mode): Promise<void> {
  const tabId = currentState.tab_id;
  const current = (): boolean => !isRunStale(runId) &&
    currentState.tab_id === tabId && currentState.task_id === null && !currentState.waiting_for_tab_focus;
  if (!current() || creatingRunId === runId) return;
  creatingRunId = runId;
  try {
    if (tabId === null || !goal.trim()) {
      await failRun(runId, "unsupported_page", null,
        tabId === null ? "Open a normal http(s) page first." : "Task goal is missing. Start a new task.");
      return;
    }
    const fetched = await chrome.tabs.get(tabId).catch(() => null);
    if (!current()) return;
    if (!fetched) {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (!await stepTabIsFocused(runId, tabId) || !current()) return;
    const loading = new AbortController();
    activeNavigationWait = loading;
    const awaitingInitialPopup = currentState.pending_initial_popup_ids.includes(tabId);
    const navigation = await waitForTabLoad(fetched, awaitingInitialPopup, loading.signal);
    if (activeNavigationWait === loading) activeNavigationWait = null;
    if (!current() || navigation.kind === "cancelled") return;
    if (navigation.kind === "closed") {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (navigation.kind === "silent") {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
      return;
    }
    if (navigation.kind === "timeout") {
      await failRun(runId, "timeout", null, "Page navigation has not finished. Wait for the page to open, then restart the task.");
      return;
    }
    if (!await stepTabIsFocused(runId, tabId) || !current()) return;
    if (awaitingInitialPopup) {
      await dispatch({ type: "POPUP_READY", run_id: runId, tab_id: tabId });
      if (!current()) return;
    }
    const pingResult = await pingTab(navigation.tab, runId);
    if (!current()) return;

    const fresh = await chrome.tabs.get(tabId).catch(() => null);
    if (!current()) return;
    if (!fresh) {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (!await stepTabIsFocused(runId, tabId) || !current()) return;
    if (pingResult === "timeout") {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
      return;
    }
    if (pingResult !== "connected") {
      await failRun(
        runId,
        pingResult,
        null,
        pingResult === "unsupported_page"
          ? "This page is restricted (unsupported_page)."
          : "Could not reach the page (injection_failed). Reload the tab and try again.",
      );
      return;
    }

    abortInFlightFetch();
    const controller = new AbortController();
    activeFetchAbort = controller;
    let taskId: string;
    try {
      const profile = await readProfile();
      if (!current()) return;
      const resp = await fetch(`${BACKEND_URL}/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal: redactText(goal, profile).slice(0, 500), mode, profile_keys: profileKeys(profile) }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        if (current()) await failRun(runId, "backend_error", "backend_error", `Backend /tasks returned HTTP ${resp.status}.`, `Failed: backend_error (${resp.status})`);
        return;
      }
      // Even a stale successful response may contain a task ID to clean up.
      // The reducer claims it only if the corresponding run is still current.
      const data = (await resp.json()) as { task_id?: unknown };
      if (typeof data.task_id !== "string" || !data.task_id) {
        if (current()) await failRun(runId, "backend_error", "backend_error", "Backend /tasks returned an invalid task_id.");
        return;
      }
      taskId = data.task_id;
    } catch (error) {
      if (!current() || controller.signal.aborted) return;
      console.error("Failed to create task:", error);
      await failRun(runId, "backend_error", "backend_error", "Could not reach backend at http://127.0.0.1:8000.");
      return;
    } finally {
      if (activeFetchAbort === controller) activeFetchAbort = null;
    }
    await dispatch({ type: "TASK_CREATED", run_id: runId, task_id: taskId });
  } finally {
    if (creatingRunId === runId) creatingRunId = null;
  }
}

async function handleRequestStepEffect(runId: number, mode: Mode): Promise<void> {
  const tabId = currentState.tab_id;
  const taskId = currentState.task_id;
  if (tabId === null || taskId === null || isRunStale(runId)) return;

  const profile = await readProfile().catch(() => null);
  if (isRunStale(runId)) return;
  if (!profile) {
    await failRun(runId, "backend_error", "backend_error", "Cannot load the local profile for redaction.");
    return;
  }
  const snapshotId = `s-${runId}-${currentState.step + 1}`;
  const requestId = crypto.randomUUID();
  let pageState: PageState | null = null;
  let pageHash = "";
  let pageWindowId: number | null = null;
  let staleDocument = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const fetched = await chrome.tabs.get(tabId).catch(() => null);
    if (isRunStale(runId)) return;
    if (!fetched) {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (!await stepTabIsFocused(runId, tabId)) return;
    const awaitingInitialPopup = currentState.pending_initial_popup_ids.includes(tabId);
    const controller = new AbortController();
    activeNavigationWait = controller;
    const navigation = await waitForTabLoad(fetched, awaitingInitialPopup, controller.signal);
    if (activeNavigationWait === controller) activeNavigationWait = null;
    if (isRunStale(runId)) return;
    if (navigation.kind === "cancelled") return;
    if (navigation.kind === "closed") {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (!await stepTabIsFocused(runId, tabId)) return;
    if (navigation.kind === "silent") {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
      return;
    }
    if (navigation.kind === "timeout") {
      await failRun(runId, "timeout", null, "The new page has not finished navigating. Wait for it to open, then restart the task.");
      return;
    }
    const tab = navigation.tab;
    if (awaitingInitialPopup) {
      await dispatch({ type: "POPUP_READY", run_id: runId, tab_id: tabId });
      if (isRunStale(runId)) return;
    }
    if (isRestrictedUrl(tab.url)) {
      await dispatch({ type: "RESTRICTED_PAGE", run_id: runId });
      return;
    }
    // Full navigation can invalidate a message in flight. Reconnect once to
    // the replacement document and re-read rather than failing immediately.
    if (attempt > 0) {
      const result = await pingTab(tab, runId);
      if (isRunStale(runId)) return;
      if (result === "timeout") {
        await dispatch({ type: "CONTENT_SILENT", run_id: runId });
        return;
      }
      if (result !== "connected") break;
    }
    const originalDocument = await identifyDocument(tabId);
    if (isRunStale(runId)) return;
    if (originalDocument === "timeout") {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
      return;
    }
    if (!await stepTabIsFocused(runId, tabId)) return;
    const beforeRead = await chrome.tabs.get(tabId).catch(() => null);
    if (isRunStale(runId)) return;
    if (!beforeRead) {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (!beforeRead.active) {
      if (!await stepTabIsFocused(runId, tabId)) return;
      staleDocument = true;
      continue;
    }
    if (!originalDocument || beforeRead.pendingUrl || beforeRead.status === "loading" ||
        beforeRead.url !== originalDocument.url) {
      staleDocument = true;
      continue;
    }
    const observed = await observeTab(tabId, runId, snapshotId, originalDocument.id);
    if (isRunStale(runId)) return;
    if (observed === "timeout") {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
      return;
    }
    if (!observed) continue;

    await dispatch({ type: "SET_REQUEST_ID", run_id: runId, request_id: requestId });
    if (isRunStale(runId)) return;

    // Recheck after observation AND persistence, immediately before the POST.
    // Never accept a reply from a previous document, even at the same URL.
    const liveDocument = await identifyDocument(tabId);
    if (isRunStale(runId)) return;
    if (liveDocument === "timeout") {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
      return;
    }
    if (!await stepTabIsFocused(runId, tabId)) return;
    const beforePost = await chrome.tabs.get(tabId).catch(() => null);
    if (isRunStale(runId)) return;
    if (!beforePost) {
      await dispatch({ type: "TAB_CLOSED", tab_id: tabId });
      return;
    }
    if (!beforePost.active) {
      if (!await stepTabIsFocused(runId, tabId)) return;
      staleDocument = true;
      continue;
    }
    if (beforePost.pendingUrl || beforePost.status === "loading" || !liveDocument ||
        liveDocument.id !== originalDocument.id || liveDocument.url !== originalDocument.url ||
        beforePost.url !== liveDocument.url ||
        observed.url !== stripUrlQueryAndFragment(liveDocument.url)) {
      staleDocument = true;
      continue;
    }
    pageState = observed;
    pageHash = hashPageState(observed, liveDocument.scrollX, liveDocument.scrollY);
    pageWindowId = beforePost.windowId;
    break;
  }
  if (!pageState) {
    await failRun(runId, staleDocument ? "stale_snapshot" : "not_found", null,
      staleDocument
        ? "The page changed before I could read it safely. Wait for navigation to finish, then restart the task."
        : "Could not read interactive elements from this page.");
    return;
  }

  if (pageState.has_payment_frame) {
    await dispatch({ type: "PAYMENT_FRAME", run_id: runId });
    return;
  }

  const payload = buildStepPayload(currentState.pending_result, pageHash);
  const replyText = payload.user_reply ? redactText(payload.user_reply, profile).slice(0, 500) : null;
  abortInFlightFetch();
  const controller = new AbortController();
  activeFetchAbort = controller;

  let outcome;
  try {
    outcome = await fetchStepWithRetry({
      url: `${BACKEND_URL}/tasks/${encodeURIComponent(taskId)}/step`,
      body: { mode, previous: payload.previous, user_reply: replyText, page: redactPage(pageState, profile) },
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
  // The API accepted this reply, even if the following focus or safety check fails.
  if (outcome.kind === "ok" && currentState.pending_result) {
    await dispatch({ type: "RESULT_SENT", run_id: runId });
    if (isRunStale(runId)) return;
  }
  if (!await stepTabIsFocused(runId, tabId)) return;

  if (outcome.kind === "rate_limited") {
    await dispatch({
      type: "RATE_LIMITED",
      run_id: runId,
      retry_after_seconds: outcome.retryAfterSeconds,
    });
    return;
  }
  if (outcome.kind === "model_error") {
    await failRun(runId, "model_error", "model_error", "Model returned an invalid action (model_error).");
    return;
  }
  if (outcome.kind === "backend_error") {
    const suffix = outcome.status !== null ? ` (${outcome.status})` : "";
    await failRun(runId, "backend_error", "backend_error", `Backend /step failed${suffix}.`, `Failed: backend_error${suffix}`);
    return;
  }

  const data = outcome.data as { step?: unknown; action?: unknown };
  if (typeof data.step !== "number" || !Number.isSafeInteger(data.step) || data.step <= currentState.step || !isAction(data.action)) {
    await failRun(runId, "backend_error", "backend_error", "Backend /step returned an invalid payload.");
    return;
  }

  const { step, action } = { step: data.step, action: data.action };
  if (action.snapshot_id !== snapshotId) {
    await failRun(
      runId,
      "stale_snapshot",
      null,
      `Rejected stale action (expected ${snapshotId}, got ${action.snapshot_id}).`,
      `Rejected stale snapshot: ${action.snapshot_id}`,
    );
    return;
  }

  const logEntry = formatStepEntry(step, action, pageState);
  const captcha = pageState.has_captcha;
  const withBanner = (text: string) => captcha
    ? ["CAPTCHA detected. Complete it yourself before submitting.", text].filter(Boolean).join(" ")
    : text;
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
  await dispatch({ type: "MODEL_STEP", run_id: runId, step, action_key: hashAction(action, pageState), page_hash: pageHash });
  if (isRunStale(runId)) return;
  if (action.action === "ask_user") {
    await dispatch({
      type: "ASK_USER",
      run_id: runId,
      step,
      message: withBanner(action.message ?? action.reason ?? "Input needed."),
      log_entry: logEntry,
      page_hash: pageHash,
    });
    return;
  }

  // A page question must not become an instruction to operate a control.
  if (mode === "guide" && promptIntent(currentState.goal ?? "") === "answer") {
    await dispatch({
      type: "ASK_USER", run_id: runId, step, log_entry: logEntry, page_hash: pageHash,
      message: "Which part of the page would you like me to explain?",
    });
    return;
  }

  const target = pageState.elements.find((element) => element.id === action.element_id);
  const manual = target?.sensitive != null || target?.input_type === "file";
  const substitution = !manual && (action.action === "type" || action.action === "select") && action.value
    ? resolveProfileValue(action.value, profile) : { value: "", keys: [] };
  if (!substitution || substitution.value.length > 500) {
    await dispatch({
      type: "ASK_USER", run_id: runId, step, log_entry: logEntry, page_hash: pageHash,
      message: "A profile value is missing or too long. Open the extension options or complete this field, then press Continue.",
    });
    return;
  }
  const permissions = profilePermissions(pageState.url, substitution.keys);
  const firstUse = mode === "do" && permissions.some((key) => !currentState.approved_profile_origins.includes(key));
  const check = !manual && action.element_id != null && (firstUse || action.action === "click" ||
    (action.action === "type" && action.press_enter === true));
  const safety = check ? await checkActionSafety(tabId, runId, action, firstUse) : null;
  if (isRunStale(runId)) return;
  if (!await stepTabIsFocused(runId, tabId)) return;
  if (safety === "timeout") {
    await dispatch({ type: "CONTENT_SILENT", run_id: runId });
    return;
  }
  const needsWarning = firstUse || (check && safety?.status !== "clear");
  if (permissions.length && !(captcha && needsWarning)) {
    const field = target?.label || target?.role || "unnamed field";
    const prompt = mode === "guide" ? withBanner(`Enter “${substitution.value}” in ${field}.${needsWarning ? " " + AMBER_WARNING : ""}`)
      : `Allow ${new URL(pageState.url).origin} to receive “${substitution.value}” in ${field}?${action.press_enter ? " This may submit the form." : ""}`;
    profilePlan = { runId, action, value: substitution.value, grants: firstUse ? permissions : [], prompt };
  }
  if (manual || (needsWarning && (captcha || mode === "do"))) {
    if (isRunStale(runId)) return;
    const binding = !captcha && pageWindowId !== null ? safety?.binding ?? null : null;
    let message: string;
    if (manual) {
      message = withBanner(target?.input_type === "file"
        ? "Choose the file yourself, then press Continue."
        : "Complete this private step yourself, then press Continue.");
    } else if (captcha) {
      message = "Complete the CAPTCHA yourself, then press Continue before submitting.";
    } else if (binding) {
      const label = safety?.target_label ? `“${safety.target_label}”` : "this action";
      message = `Confirm ${label}? It may submit or pay.`;
    } else {
      message = "Could not verify the exact target for confirmation. Complete the step manually if appropriate.";
    }
    if (!binding) profilePlan = null;
    confirmFocus = binding && pageWindowId !== null
      ? { binding, tabId, windowId: pageWindowId, lost: false }
      : null;
    await dispatch({
      type: "SAFETY_STOP",
      run_id: runId,
      step,
      action: manual || captcha ? { ...action, value: null, reason: message } : action,
      pending_confirm: binding,
      message,
      log_entry: logEntry,
      page_hash: pageHash,
    });
    return;
  }
  if (mode === "do") {
    await dispatch({
      type: "DO_STEP", run_id: runId, step, action, log_entry: logEntry,
      message: withBanner(action.reason || "Performing step…"),
    });
    return;
  }
  activeGuide = { runId, tabId, snapshotId };
  await dispatch({
    type: "GUIDE_STEP",
    run_id: runId,
    step,
    action,
    amber_warning: needsWarning,
    message: withBanner(needsWarning ? AMBER_WARNING : action.reason ?? "") || null,
    log_entry: logEntry,
    page_hash: pageHash,
  });
}

async function executeAction({ run_id: runId, action, binding }: Extract<TaskEffect, { type: "ACT" }>) {
  const tabId = currentState.tab_id;
  if (tabId === null || isRunStale(runId) || !await stepTabIsFocused(runId, tabId)) return;
  if (isRunStale(runId) || currentState.pending_action !== action) return;
  if (binding && !confirmFocusIsCurrent(confirmFocus, binding)) {
    await dispatch({ type: "ACT_FINISHED", run_id: runId, success: false, error: "stale_snapshot", state_changed: false });
    return;
  }
  const plan = profilePlan?.runId === runId && profilePlan.action === action ? profilePlan : null;
  if (plan?.grants.length && !binding) {
    await dispatch({ type: "ACT_FINISHED", run_id: runId, success: false, error: "blocked_by_safety", state_changed: false });
    return;
  }
  const reply = await requestTab(tabId, {
    type: "ACT", run_id: runId, snapshot_id: action.snapshot_id, action, resolved_value: plan?.value ?? action.value ?? null,
  }, (raw) => {
    const result = validateMessageForRun(raw, runId);
    return result.ok && result.message.type === "ACTION_RESULT" ? result.message : null;
  });
  if (isRunStale(runId)) return;
  // Never retry a mutation on a lost response. It may have navigated the tab.
  if (!reply || reply === "timeout") {
    await dispatch({ type: "CONTENT_SILENT", run_id: runId });
    return;
  }
  await dispatch({
    type: "ACT_FINISHED", run_id: runId, success: reply.success,
    error: reply.error, state_changed: reply.state_changed, grants: plan?.grants,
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
    currentState.status !== "waiting_user" ||
    currentState.pending_action?.snapshot_id !== action.snapshot_id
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
  const reply = await requestTab<boolean>(tabId, guideMessage, (response) => {
    const validated = validateMessageForRun(response, runId);
    return (
      validated.ok &&
      validated.message.type === "GUIDE_EVENT" &&
      validated.message.event === "occluded" &&
      validated.message.snapshot_id === action.snapshot_id
    );
  });
  if (reply === "timeout") {
    if (currentState.run_id === runId) {
      await dispatch({ type: "CONTENT_SILENT", run_id: runId });
    }
    return;
  }
  if (reply && currentState.run_id === runId && currentState.status === "waiting_user") {
    await dispatch({ type: "GUIDE_OCCLUDED", run_id: runId });
  }
}

async function handleReinjectAndReadEffect(runId: number, tabId: number): Promise<void> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    // Startup recovery must finish before a dispatched event can run.
    void dispatch({ type: "TAB_CLOSED", tab_id: tabId });
    return;
  }
  const current = (): boolean => currentState.run_id === runId &&
    currentState.status === "waiting_user" && currentState.tab_id === tabId;
  const readyToRead = (candidate: chrome.tabs.Tab): boolean =>
    candidate.active && candidate.status !== "loading" && !candidate.pendingUrl &&
    !isRestrictedUrl(candidate.url);
  // Recovery may happen during an unrelated activation or an in-progress
  // navigation. Keep the manual fallback available; Continue will wait for
  // the committed active document instead of reading an outgoing one here.
  const initialFocus = await readFocusedTabId();
  if (!current() || initialFocus !== tabId || !readyToRead(tab)) return;
  const pingResult = await pingTab(tab, runId);
  if (pingResult === "timeout") {
    if (current()) void dispatch({ type: "CONTENT_SILENT", run_id: runId });
    return;
  }
  if (pingResult !== "connected" || !current()) return;

  const page = await identifyDocument(tabId);
  if (!current()) return;
  if (page === "timeout") {
    void dispatch({ type: "CONTENT_SILENT", run_id: runId });
    return;
  }
  if (!page) return;
  const fresh = await chrome.tabs.get(tabId).catch(() => null);
  if (!current()) return;
  if (!fresh) {
    void dispatch({ type: "TAB_CLOSED", tab_id: tabId });
    return;
  }
  const liveFocus = await readFocusedTabId();
  if (!current() || liveFocus !== tabId || !readyToRead(fresh) || fresh.url !== page.url) return;
  // The observation refreshes the content script only. Its element IDs must
  // never be rebound to the plan from before the restart, or sent to the model.
  const observed = await observeTab(tabId, runId, `s-${runId}-${currentState.step + 1}`, page.id);
  if (observed === "timeout" && current()) {
    void dispatch({ type: "CONTENT_SILENT", run_id: runId });
  }
}

async function handleTestPing(runId: RunId): Promise<PingResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return "unsupported_page";
  return asPingResult(await pingTab(tab, runId));
}

let debugObserveSequence = 0;

async function handleTestObserve(
  runId: RunId,
): Promise<{ result: ObserveDebugResult; count: number; omitted_count: number }> {
  const failed = (result: ObserveDebugResult) => ({ result, count: 0, omitted_count: 0 });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) return failed("unsupported_page");
  const pingResult = asPingResult(await pingTab(tab, runId));
  if (pingResult !== "connected") return failed(pingResult);

  debugObserveSequence += 1;
  const message: WorkerToContentMessage = {
    type: "TEST_OBSERVE",
    run_id: runId,
    snapshot_id: `debug-${runId}-${debugObserveSequence}`,
  };
  const counts = await requestTab<{ count: number; omitted_count: number } | null>(
    tab.id,
    message,
    (response) => {
      const validated = validateMessageForRun(response, runId);
      if (!validated.ok || validated.message.type !== "TEST_OBSERVE_COUNT") return null;
      return { count: validated.message.count, omitted_count: validated.message.omitted_count };
    },
  );
  if (!counts || counts === "timeout") return failed("observe_failed");
  return { result: "connected", count: counts.count, omitted_count: counts.omitted_count };
}

// Browser tab lifecycle listeners (registered synchronously for MV3 wakeups).
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  observeConfirmFocus({ type: "tab", tabId, windowId });
  void refreshBrowserFocus();
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  observeConfirmFocus({ type: "window", windowId });
  void refreshBrowserFocus();
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (confirmFocus?.windowId === windowId) {
    observeConfirmFocus({ type: "window", windowId: chrome.windows.WINDOW_ID_NONE });
  }
  // Closing a focused window can restore another without a focus-change event.
  void refreshBrowserFocus();
});

chrome.tabs.onCreated.addListener((tab) => {
  const { id, openerTabId, url } = tab;
  if (id === undefined || openerTabId === undefined) return;
  void dispatch({
    type: "TAB_CREATED", tab_id: id, opener_tab_id: openerTabId,
    awaiting_initial_navigation: isInitialBlankDocument(url),
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void recoverOnStartup().then(() => dispatch({ type: "TAB_CLOSED", tab_id: tabId }));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url === undefined && changeInfo.status !== "loading") return;
  const nextUrl = changeInfo.url ?? tab.pendingUrl ?? tab.url;
  if (!nextUrl) return;
  void recoverOnStartup().then(async () => {
    // Only ignore blank updates for the opener-created popup's initial navigation.
    if (currentState.pending_initial_popup_ids.includes(tabId)) {
      if (isInitialBlankDocument(nextUrl)) return;
      if (!isInitialBlankDocument(changeInfo.url)) {
        await dispatch({ type: "POPUP_READY", tab_id: tabId, run_id: currentState.run_id });
      }
    }
    const restricted = isRestrictedUrl(nextUrl);
    if (currentState.status === "waiting_user" &&
        !matchesActiveGuide(tabId, currentState.run_id) &&
        !currentState.pending_confirm && !restricted) return;
    return dispatch({ type: "TAB_NAVIGATED", tab_id: tabId, is_restricted: restricted });
  });
});

async function handleGuideSignal(
  message: Extract<ContentToWorkerMessage, { type: "GUIDE_EVENT" }>,
  sender: chrome.runtime.MessageSender,
): Promise<void> {
  await recoverOnStartup();
  if (message.event === "acted" && await readFocusedTabId() !== sender.tab?.id) return;
  if (message.event === "occluded" ||
      !matchesActiveGuide(sender.tab?.id, message.run_id, message.snapshot_id) ||
      currentState.tab_id !== sender.tab?.id) return;
  await dispatch({ type: "USER_ACTED", run_id: message.run_id, snapshot_id: message.snapshot_id });
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  const result = validateMessage(message);
  if (!result.ok) return false;
  const msg = result.message;

  // Only the top-frame content script on the bound tab may report a Guide
  // signal. It never gains access to any of the privileged panel commands.
  if (msg.type === "GUIDE_EVENT") {
    if (sender.id === chrome.runtime.id && sender.frameId === 0 && sender.tab?.id !== undefined) {
      void handleGuideSignal(msg, sender);
    }
    return false;
  }
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) return false;

  if (msg.type === "GET_STATE") {
    void recoverOnStartup().then(() => sendResponse(toPanelMessage(currentState)));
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

  // START/PAUSE/RESUME/STOP always advance the worker-owned run_id.
  // CONTINUE/USER_REPLY/CONFIRM must echo currentState.run_id (enforced in reduceTask).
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

// Only the isolated Playwright worker can start a local fixture from this build.
declare const EVAL_MODE: boolean;
if (EVAL_MODE) {
  Object.assign(globalThis, {
    async __approveLocalEval(run_id: number) {
      const binding = currentState.pending_confirm;
      if (!binding || new URL(binding.url).origin !== "http://localhost:5173") throw new Error("No local approval");
      void dispatch({ type: "CONFIRM", decision: "approve", run_id });
    },
    async __startLocalEval(goal: string) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || !tab.url || new URL(tab.url).origin !== "http://localhost:5173") {
        throw new Error("Expected an active local fixture");
      }
      void dispatch({ type: "START", tab_id: tab.id, mode: "do", goal });
    },
  });
}
