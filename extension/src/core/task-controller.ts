/**
 * Pure TaskController reducer and race-safe fetch retry helper (Ticket 13).
 * Zero chrome.* or DOM dependencies so Node 24's node:test exercises it directly.
 *
 * Implements the transition table in docs/behavior.md and the storage.session
 * shape in docs/architecture.md (UI display log only — never a full history array).
 */
import type {
  Action,
  ConfirmBinding,
  ErrorCode,
  Mode,
  PauseReason,
  TaskStatus,
  WaitingReason,
} from "./messages.ts";
import { MAX_TEXT_LENGTH } from "./messages.ts";
import { sameConfirmBinding } from "./confirm.ts";
import { runtimeProgressEntry, TARGET_CHANGED } from "./task-presentation.ts";

export const CONTENT_SILENCE_MESSAGE = "Close any dialog, then press Continue";

/** Unreported outcome of the previous waiting step, attached to the next /step. */
export interface PendingStepResult {
  step: number;
  success: boolean;
  error: ErrorCode | null;
  page_hash: string | null;
  state_changed?: boolean;
  user_reply: string | null;
}

export function buildStepPayload(
  pending: PendingStepResult | null,
  pageHash: string,
) {
  if (!pending) return { previous: null, user_reply: null };
  return {
    previous: {
      step: pending.step,
      success: pending.success,
      error: pending.error,
      state_changed: pending.state_changed ?? (pending.page_hash !== null && pending.page_hash !== pageHash),
    },
    user_reply: pending.user_reply,
  };
}

export interface TaskSessionState {
  task_id: string | null;
  tab_id: number | null;
  tab_stack: number[];
  pending_initial_popup_ids: number[];
  waiting_for_tab_focus: boolean;
  goal: string | null;
  mode: Mode;
  status: TaskStatus;
  reason: WaitingReason | null;
  pause_reason: PauseReason | null;
  amber_warning: boolean;
  run_id: number;
  step: number;
  message: string | null;
  // UI display log ONLY — Postgres owns step history (ADR 0001).
  ui_log: string[];
  pending_action: Action | null;
  pending_confirm: ConfirmBinding | null;
  pending_page_hash: string | null;
  pending_result: PendingStepResult | null;
  request_id: string | null;
  approved_profile_origins: string[];
  last_error: string | null;
  reject_streak: number;
  failure_streak: number;
  last_pair: string | null;
  repeat_count: number;
}

export type TaskEffect =
  | { type: "PERSIST" }
  | { type: "EMIT_STATE" }
  | { type: "ABORT_FETCH" }
  | { type: "CLEAR_CURSOR"; tab_id?: number | null; run_id?: number }
  | { type: "REINJECT_AND_READ"; run_id: number; tab_id: number }
  | { type: "CREATE_TASK"; run_id: number; goal: string; mode: Mode }
  | { type: "REQUEST_STEP"; run_id: number; mode: Mode }
  | { type: "SHOW_GUIDE"; run_id: number; action: Action; amber_warning: boolean }
  | { type: "ACT"; run_id: number; action: Action; binding?: ConfirmBinding }
  | { type: "VERIFY_CONFIRM"; tab_id: number; binding: ConfirmBinding }
  | {
      type: "END_TASK";
      task_id: string;
      status: "done" | "failed" | "stopped";
      failure_reason: string | null;
      previous?: ReturnType<typeof buildStepPayload>["previous"];
    };

export type TaskEvent =
  | { type: "START"; goal: string; mode: Mode; tab_id: number | null }
  | { type: "SET_MODE"; mode: Mode }
  | { type: "TASK_CREATED"; run_id: number; task_id: string }
  | { type: "RESULT_SENT"; run_id: number }
  | { type: "SET_REQUEST_ID"; run_id: number; request_id: string }
  | {
      type: "GUIDE_STEP";
      run_id: number;
      step: number;
      action: Action;
      amber_warning: boolean;
      message: string | null;
      log_entry: string;
      last_error?: string | null;
      page_hash?: string | null;
    }
  | { type: "MODEL_STEP"; run_id: number; step: number; action_key: string; page_hash: string }
  | { type: "DO_STEP"; run_id: number; step: number; action: Action; log_entry: string; message: string | null }
  | { type: "ACT_FINISHED"; run_id: number; grants?: string[]; success: boolean; error: ErrorCode | null; state_changed: boolean }
  | { type: "GUIDE_OCCLUDED"; run_id: number }
  | {
      type: "ASK_USER";
      run_id: number;
      step: number;
      message: string;
      log_entry: string;
      page_hash?: string | null;
    }
  | {
      type: "SAFETY_STOP";
      run_id: number;
      step: number;
      action: Action;
      message: string;
      pending_confirm: ConfirmBinding | null;
      log_entry: string;
      page_hash?: string | null;
    }
  | { type: "USER_ACTED"; run_id: number; snapshot_id: string }
  | { type: "PAYMENT_FRAME"; run_id: number }
  | { type: "CONTINUE"; run_id: number }
  | { type: "USER_REPLY"; run_id: number; text: string }
  | { type: "CONFIRM"; run_id: number; decision: "approve" | "reject" }
  | { type: "CONFIRM_TARGET_CHECKED"; binding: ConfirmBinding; valid: boolean; tab_active: boolean }
  | { type: "CONFIRM_FOCUS_LOST"; binding: ConfirmBinding; tab_id: number }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "STOP" }
  | { type: "WORKER_RESTART" }
  | { type: "TAB_SWITCHED"; active_tab_id: number | null }
  | { type: "TAB_CREATED"; tab_id: number; opener_tab_id: number; awaiting_initial_navigation?: boolean }
  | { type: "POPUP_READY"; run_id: number; tab_id: number }
  | { type: "TAB_CLOSED"; tab_id: number }
  | { type: "TAB_NAVIGATED"; tab_id: number; is_restricted: boolean }
  | { type: "RESTRICTED_PAGE"; run_id: number }
  | { type: "RATE_LIMITED"; run_id: number; retry_after_seconds: number | null }
  | { type: "CONTENT_SILENT"; run_id: number }
  | { type: "COMPLETE"; run_id: number; step?: number; message: string; log_entry: string }
  | {
      type: "FAIL";
      run_id: number;
      error: string;
      failure_reason: string | null;
      message: string;
      log_entry: string;
    };

export interface ReduceResult {
  nextState: TaskSessionState;
  effects: TaskEffect[];
}

export const INITIAL_TASK_SESSION: TaskSessionState = {
  task_id: null,
  tab_id: null,
  tab_stack: [],
  pending_initial_popup_ids: [],
  waiting_for_tab_focus: false,
  goal: null,
  mode: "guide",
  status: "idle",
  reason: null,
  pause_reason: null,
  amber_warning: false,
  run_id: 0,
  step: 0,
  message: null,
  ui_log: [],
  pending_action: null,
  pending_confirm: null,
  pending_page_hash: null,
  pending_result: null,
  request_id: null,
  approved_profile_origins: [],
  last_error: null,
  reject_streak: 0,
  failure_streak: 0, last_pair: null, repeat_count: 0,
};

function isActiveStatus(status: TaskStatus): boolean {
  return status === "running" || status === "waiting_user" || status === "paused";
}

function appendLog(log: readonly string[], entry: string): string[] {
  return [...log, entry];
}

function noop(state: TaskSessionState): ReduceResult {
  return { nextState: state, effects: [] };
}

function resolvedStepResult(
  state: TaskSessionState,
  userReply: string | null,
  success = true,
  error: ErrorCode | null = null,
): PendingStepResult | null {
  if (state.pending_result) return state.pending_result;
  if (state.step < 1 || (success && state.reason !== "question" && !state.pending_action)) return null;
  return {
    step: state.step,
    success,
    error,
    page_hash: state.pending_page_hash,
    user_reply: userReply,
  };
}

/** A run can be interrupted before /tasks assigned an ID. Always restart at the right seam. */
function createOrRead(
  state: TaskSessionState,
  runId: number,
  waitForFocus = state.waiting_for_tab_focus,
): TaskEffect[] {
  if (waitForFocus) return [];
  return state.task_id === null
    ? [{ type: "CREATE_TASK", run_id: runId, goal: state.goal ?? "", mode: state.mode }]
    : [{ type: "REQUEST_STEP", run_id: runId, mode: state.mode }];
}

function beginAction(state: TaskSessionState, action: Action, binding?: ConfirmBinding): ReduceResult {
  return {
    nextState: {
      ...state, status: "running", reason: null, amber_warning: false,
      pending_action: action, pending_confirm: null, pending_page_hash: null,
      reject_streak: 0, last_error: null, message: binding ? "Approved. Performing step…" : state.message,
    },
    effects: [
      { type: "PERSIST" }, { type: "EMIT_STATE" },
      { type: "ACT", run_id: state.run_id, action, binding },
    ],
  };
}

function guideInstruction(action: Action): string {
  switch (action.action) {
    case "type": return "Fill in the highlighted field.";
    case "select": return "Choose an option in the highlighted list.";
    case "scroll": return action.direction === "up" ? "Scroll up." : "Scroll down.";
    default: return "Click the highlighted control.";
  }
}

function discardConfirm(state: TaskSessionState, waitForFocus = false): ReduceResult {
  const runId = state.run_id + 1;
  const message = waitForFocus
    ? "Confirmation cleared. Waiting for the task tab to become active…"
    : TARGET_CHANGED;
  return {
    nextState: {
      ...state,
      status: "running",
      reason: null,
      amber_warning: false,
      waiting_for_tab_focus: waitForFocus,
      run_id: runId,
      pending_confirm: null,
      pending_action: null,
      pending_page_hash: null,
      pending_result: null,
      request_id: null,
      reject_streak: 0,
      last_error: "stale_snapshot",
      message,
      ui_log: appendLog(state.ui_log, message),
    },
    effects: [
      { type: "CLEAR_CURSOR" }, { type: "PERSIST" }, { type: "EMIT_STATE" },
      ...createOrRead(state, runId, waitForFocus),
    ],
  };
}

/** Pure state transition function matching docs/behavior.md. */
export function reduceTask(state: TaskSessionState, event: TaskEvent): ReduceResult {
  const result = transition(state, event);
  const next = result.nextState;
  const pending = next.pending_result;
  if (pending && pending !== state.pending_result && pending.error !== "user_rejected") {
    next.failure_streak = pending.success ? 0 : state.failure_streak + 1;
    if (next.failure_streak >= 3) return limitReached(next, "repeated_failure");
  }
  // A terminal transition clears the pending result. Send it exactly once.
  if (state.pending_result) {
    for (const effect of result.effects) {
      if (effect.type === "END_TASK" && effect.task_id === state.task_id) {
        effect.previous = buildStepPayload(state.pending_result, state.pending_result.page_hash ?? "").previous;
      }
    }
  }
  return result;
}

function limitReached(state: TaskSessionState, error: "repeated_failure" | "step_limit"): ReduceResult {
  const message = error === "step_limit" ? "Stopped at the 25-step limit." : "Stopped after repeated steps or failures.";
  return reduceTask({ ...state, status: "running" }, {
    type: "FAIL", run_id: state.run_id, error, failure_reason: error, message, log_entry: message,
  });
}

function transition(state: TaskSessionState, event: TaskEvent): ReduceResult {
  switch (event.type) {
    case "MODEL_STEP": {
      if (state.status !== "running" || state.run_id !== event.run_id || event.step <= state.step) return noop(state);
      const pair = event.action_key + ":" + event.page_hash;
      const repeats = state.last_pair === pair ? state.repeat_count + 1 : 1;
      const next = { ...state, step: event.step, last_pair: pair, repeat_count: repeats };
      if (event.step >= 25) return limitReached(next, "step_limit");
      if (repeats >= 3) return limitReached(next, "repeated_failure");
      return { nextState: next, effects: [{ type: "PERSIST" }] };
    }

    case "START": {
      const nextRunId = state.run_id + 1;
      const nextState: TaskSessionState = {
        ...INITIAL_TASK_SESSION,
        approved_profile_origins: state.approved_profile_origins,
        task_id: null,
        tab_id: event.tab_id,
        goal: event.goal,
        mode: event.mode,
        status: "running",
        run_id: nextRunId,
        message: "Reading active page…",
        ui_log: [`Started: ${event.goal}`],
      };
      const effects: TaskEffect[] = [];
      if (isActiveStatus(state.status)) {
        effects.push({ type: "ABORT_FETCH" }, { type: "CLEAR_CURSOR", tab_id: state.tab_id });
        if (state.task_id) {
          effects.push({
            type: "END_TASK",
            task_id: state.task_id,
            status: "stopped",
            failure_reason: null,
          });
        }
      }
      effects.push(
        { type: "PERSIST" },
        { type: "EMIT_STATE" },
        ...createOrRead(nextState, nextRunId),
      );
      return { nextState, effects };
    }

    case "SET_MODE": {
      if (state.mode === event.mode) return noop(state);
      return {
        nextState: { ...state, mode: event.mode },
        effects: [{ type: "PERSIST" }, { type: "EMIT_STATE" }],
      };
    }

    case "TASK_CREATED": {
      // Duplicate delivery of the already-assigned ID must not launch a second step.
      if (state.task_id === event.task_id) return noop(state);
      // Creation is non-idempotent on the backend; end any known, unclaimed ID
      // rather than attach an outdated reply to a different run or task.
      if (state.status !== "running" || event.run_id !== state.run_id ||
          state.waiting_for_tab_focus || state.task_id !== null) {
        return {
          nextState: state,
          effects: [{ type: "END_TASK", task_id: event.task_id, status: "stopped", failure_reason: null }],
        };
      }
      return {
        nextState: { ...state, task_id: event.task_id },
        effects: [
          { type: "PERSIST" },
          { type: "REQUEST_STEP", run_id: state.run_id, mode: state.mode },
        ],
      };
    }

    case "RESULT_SENT": {
      if (event.run_id !== state.run_id || !state.pending_result) return noop(state);
      return { nextState: { ...state, pending_result: null }, effects: [{ type: "PERSIST" }] };
    }

    case "SET_REQUEST_ID": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      return {
        nextState: { ...state, request_id: event.request_id },
        effects: [{ type: "PERSIST" }],
      };
    }

    case "GUIDE_STEP": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      return {
        nextState: {
          ...state,
          status: "waiting_user",
          reason: "guide_action",
          pause_reason: null,
          amber_warning: event.amber_warning,
          step: event.step,
          message: event.message?.trim() || guideInstruction(event.action),
          pending_action: event.action,
          pending_confirm: null,
          pending_page_hash: event.page_hash ?? null,
          pending_result: null,
          request_id: null,
          last_error: event.last_error ?? null,
          ui_log: appendLog(state.ui_log, event.log_entry),
        },
        effects: [
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
          {
            type: "SHOW_GUIDE",
            run_id: state.run_id,
            action: event.action,
            amber_warning: event.amber_warning,
          },
        ],
      };
    }

    case "GUIDE_OCCLUDED": {
      if (state.status !== "waiting_user" || event.run_id !== state.run_id) return noop(state);
      return {
        nextState: {
          ...state,
          amber_warning: true,
          last_error: "occluded",
          message: state.amber_warning && state.message
            ? state.message
            : "Target element is covered by another element.",
          ui_log: appendLog(state.ui_log, "Target element is occluded"),
        },
        effects: [{ type: "PERSIST" }, { type: "EMIT_STATE" }],
      };
    }

    case "ASK_USER": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      return {
        nextState: {
          ...state,
          status: "waiting_user",
          reason: "question",
          pause_reason: null,
          amber_warning: false,
          step: event.step,
          message: event.message,
          pending_action: null,
          pending_confirm: null,
          pending_page_hash: event.page_hash ?? null,
          pending_result: null,
          request_id: null,
          ui_log: appendLog(state.ui_log, event.log_entry),
        },
        effects: [{ type: "PERSIST" }, { type: "EMIT_STATE" }],
      };
    }

    case "SAFETY_STOP": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      if (event.pending_confirm && (
        event.pending_confirm.run_id !== state.run_id ||
        event.pending_confirm.snapshot_id !== event.action.snapshot_id ||
        event.pending_confirm.element_id !== event.action.element_id
      )) return noop(state);
      return {
        nextState: {
          ...state,
          status: "waiting_user",
          reason: "safety",
          pause_reason: null,
          amber_warning: true,
          step: event.step,
          message: event.message,
          pending_action: event.action,
          pending_confirm: event.pending_confirm,
          pending_page_hash: event.page_hash ?? null,
          pending_result: null,
          request_id: null,
          last_error: null,
          ui_log: appendLog(state.ui_log, event.log_entry),
        },
        effects: [
          { type: "SHOW_GUIDE", run_id: state.run_id, action: event.action, amber_warning: true },
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
        ],
      };
    }

    case "PAYMENT_FRAME": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      const message = "Payment frame detected. Submit is blocked until you handle it yourself, then press Continue.";
      return {
        nextState: {
          ...state,
          status: "waiting_user",
          reason: "safety",
          pause_reason: null,
          amber_warning: true,
          message,
          pending_action: null,
          pending_confirm: null,
          pending_page_hash: null,
          request_id: null,
          last_error: null,
          ui_log: appendLog(state.ui_log, "Safety stop: payment frame"),
        },
        effects: [{ type: "PERSIST" }, { type: "EMIT_STATE" }],
      };
    }

    case "USER_ACTED":
    case "CONTINUE":
    case "USER_REPLY": {
      if (state.status !== "waiting_user" || event.run_id !== state.run_id) return noop(state);
      if (state.pending_confirm) return noop(state);
      if (event.type === "USER_ACTED" && (state.reason !== "guide_action" ||
          state.waiting_for_tab_focus || state.pending_action?.snapshot_id !== event.snapshot_id)) {
        return noop(state);
      }
      if (event.type === "USER_REPLY" &&
          (state.reason !== "question" || !event.text.trim() || event.text.length > MAX_TEXT_LENGTH)) {
        return noop(state);
      }
      const nextRunId = state.run_id + 1;
      // Manual Continue from a hard safety stop only re-observes the page. The
      // blocked action was never executed, so there is no previous success to report.
      const pendingResult = event.type === "CONTINUE" && state.reason === "safety"
        ? state.pending_result
        : event.type === "CONTINUE" && state.last_error === "occluded"
          ? resolvedStepResult(state, null, false, "occluded")
          : resolvedStepResult(state, event.type === "USER_REPLY" ? event.text : null);
      return {
        nextState: {
          ...state,
          status: "running",
          reason: null,
          pause_reason: null,
          amber_warning: false,
          pending_confirm: null,
          pending_action: null,
          pending_page_hash: null,
          pending_result: pendingResult,
          request_id: null,
          last_error: null,
          message: state.waiting_for_tab_focus
            ? "Waiting for the task tab to become active…"
            : "Reading page…",
          reject_streak: 0,
          run_id: nextRunId,
          ui_log: event.type === "USER_REPLY" ? appendLog(state.ui_log, "Replied") : state.ui_log,
        },
        effects: [
          { type: "CLEAR_CURSOR", tab_id: state.tab_id, run_id: state.run_id },
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
          ...createOrRead(state, nextRunId),
        ],
      };
    }

    case "CONFIRM": {
      if (state.status !== "waiting_user" || state.reason !== "safety" ||
          event.run_id !== state.run_id || state.pending_confirm?.run_id !== state.run_id) return noop(state);
      const nextRunId = state.run_id + 1;
      if (event.decision === "approve") {
        if (state.tab_id === null) return discardConfirm(state);
        return {
          nextState: state,
          effects: [{ type: "VERIFY_CONFIRM", tab_id: state.tab_id, binding: state.pending_confirm }],
        };
      }
      const nextStreak = state.reject_streak + 1;
      const rejected = resolvedStepResult(state, null, false, "user_rejected");
      if (nextStreak >= 2) {
        return {
          nextState: {
            ...state,
            status: "paused",
            reason: null,
            pause_reason: "user",
            amber_warning: false,
            pending_confirm: null,
            pending_action: null,
            pending_page_hash: null,
            pending_result: rejected,
            request_id: null,
            reject_streak: 0,
            run_id: nextRunId,
            last_error: "user_rejected",
            message: "Paused after 2 rejected confirmations.",
            ui_log: appendLog(state.ui_log, "Paused: 2 confirmations rejected"),
          },
          effects: [
            { type: "CLEAR_CURSOR" },
            { type: "PERSIST" },
            { type: "EMIT_STATE" },
          ],
        };
      }
      return {
        nextState: {
          ...state,
          status: "running",
          reason: null,
          amber_warning: false,
          pending_confirm: null,
          pending_action: null,
          pending_page_hash: null,
          pending_result: rejected,
          request_id: null,
          reject_streak: nextStreak,
          run_id: nextRunId,
          last_error: "user_rejected",
          ui_log: appendLog(state.ui_log, "Confirmation rejected"),
        },
        effects: [
          { type: "CLEAR_CURSOR" },
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
          ...createOrRead(state, nextRunId),
        ],
      };
    }

    case "CONFIRM_FOCUS_LOST": {
      if (state.status !== "waiting_user" || state.reason !== "safety" ||
          state.tab_id !== event.tab_id || state.run_id !== event.binding.run_id ||
          !state.pending_confirm || !sameConfirmBinding(state.pending_confirm, event.binding)) return noop(state);
      return discardConfirm(state, true);
    }

    case "CONFIRM_TARGET_CHECKED": {
      if (state.status !== "waiting_user" || state.reason !== "safety" ||
          state.run_id !== event.binding.run_id || !state.pending_confirm ||
          !sameConfirmBinding(state.pending_confirm, event.binding)) return noop(state);
      if (!event.tab_active) return discardConfirm(state, true);
      if (!event.valid || !state.pending_action) return discardConfirm(state);
      return beginAction(state, state.pending_action, event.binding);
    }

    case "DO_STEP": {
      if (state.status !== "running" || event.run_id !== state.run_id || state.pending_action) return noop(state);
      return beginAction({
        ...state, step: event.step, message: event.message,
        ui_log: appendLog(state.ui_log, event.log_entry),
      }, event.action);
    }

    case "ACT_FINISHED": {
      if (event.run_id !== state.run_id || state.status !== "running" || !state.pending_action) return noop(state);
      const runId = state.run_id + 1;
      const blocked = event.error === "blocked_by_safety";
      const pending = {
        step: state.step, success: event.success, error: event.error,
        state_changed: event.state_changed, page_hash: null, user_reply: null,
      };
      const progressEntry = runtimeProgressEntry(state.pending_action.action, event.success, event.error);
      return {
        nextState: {
          ...state, run_id: runId, pending_action: null, pending_result: pending,
          ui_log: progressEntry ? appendLog(state.ui_log, progressEntry) : state.ui_log,
          approved_profile_origins: event.success && event.grants
            ? [...new Set([...state.approved_profile_origins, ...event.grants])]
            : state.approved_profile_origins,
          status: blocked ? "waiting_user" : "running", reason: blocked ? "safety" : null,
          request_id: null, last_error: event.error, amber_warning: blocked,
          message: blocked ? "The page changed. Check this step yourself, then press Continue." : "Reading page…",
        },
        effects: [
          { type: "CLEAR_CURSOR", tab_id: state.tab_id, run_id: state.run_id },
          { type: "PERSIST" }, { type: "EMIT_STATE" },
          ...(blocked ? [] : createOrRead(state, runId)),
        ],
      };
    }

    case "PAUSE": {
      if (state.status !== "running" && state.status !== "waiting_user") return noop(state);
      const nextRunId = state.run_id + 1;
      return {
        nextState: {
          ...state,
          status: "paused",
          reason: null,
          pause_reason: "user",
          amber_warning: false,
          pending_confirm: null,
          pending_action: null,
          pending_page_hash: null,
          request_id: null,
          run_id: nextRunId,
          message: "Paused.",
          ui_log: appendLog(state.ui_log, "Paused by user"),
        },
        effects: [
          { type: "ABORT_FETCH" },
          { type: "CLEAR_CURSOR" },
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
        ],
      };
    }

    case "RESUME": {
      if (state.status !== "paused") return noop(state);
      const nextRunId = state.run_id + 1;
      return {
        nextState: {
          ...state,
          status: "running",
          reason: null,
          pause_reason: null,
          amber_warning: false,
          pending_confirm: null,
          pending_action: null,
          pending_page_hash: null,
          request_id: null,
          last_error: null,
          run_id: nextRunId,
          message: state.waiting_for_tab_focus ? "Waiting for the task tab to become active…" : "Resuming…",
          ui_log: appendLog(state.ui_log, "Resumed"),
        },
        effects: [
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
          ...createOrRead(state, nextRunId),
        ],
      };
    }

    case "WORKER_RESTART": {
      if (state.status === "running") {
        const nextRunId = state.run_id + 1;
        return {
          nextState: {
            ...state,
            status: "paused",
            reason: null,
            pause_reason: "worker_restart",
            amber_warning: false,
            pending_confirm: null,
            pending_action: null,
            pending_page_hash: null,
            request_id: null,
            waiting_for_tab_focus: false,
            run_id: nextRunId,
            message: "Extension restarted. Press Resume to re-read the page.",
            ui_log: appendLog(state.ui_log, "Paused: worker_restart"),
          },
          effects: [
            { type: "ABORT_FETCH" },
            { type: "CLEAR_CURSOR", tab_id: state.tab_id },
            { type: "PERSIST" },
            { type: "EMIT_STATE" },
          ],
        };
      }
      if (state.status === "waiting_user") {
        const nextRunId = state.run_id + 1;
        const effects: TaskEffect[] = [];
        if (state.tab_id !== null) {
          // An old cursor or listener cannot be rebound to a new observation by
          // element ID. Clear the live binding before any fresh read.
          effects.push({ type: "CLEAR_CURSOR", tab_id: state.tab_id });
        }
        effects.push({ type: "PERSIST" }, { type: "EMIT_STATE" });
        if (state.tab_id !== null) {
          effects.push({ type: "REINJECT_AND_READ", run_id: nextRunId, tab_id: state.tab_id });
        }
        const targetNeedsRefresh = state.reason === "guide_action" || state.reason === "safety";
        return {
          nextState: {
            ...state,
            pending_action: null,
            pending_confirm: null,
            ...(targetNeedsRefresh ? {
              amber_warning: false,
              last_error: null,
              message: state.pending_confirm
                ? "Extension restarted. The confirmation was cleared. Press Continue to re-read the page."
                : "Extension restarted. Press Continue to re-read the page and refresh guidance.",
            } : {}),
            request_id: null,
            run_id: nextRunId,
          },
          effects,
        };
      }
      return noop(state);
    }

    case "TAB_SWITCHED": {
      if (state.tab_id === null) return noop(state);
      if (state.status === "paused") {
        const away = event.active_tab_id !== state.tab_id;
        if (away === state.waiting_for_tab_focus) return noop(state);
        return {
          nextState: { ...state, waiting_for_tab_focus: away },
          effects: [{ type: "PERSIST" }, { type: "EMIT_STATE" }],
        };
      }
      if (state.status === "waiting_user" && state.pending_confirm &&
          event.active_tab_id !== state.tab_id) return discardConfirm(state, true);
      if (state.status === "waiting_user" && state.reason === "guide_action") {
        const away = event.active_tab_id !== state.tab_id;
        if (away === state.waiting_for_tab_focus) return noop(state);
        return {
          nextState: { ...state, waiting_for_tab_focus: away },
          effects: [{ type: "PERSIST" }, { type: "EMIT_STATE" }],
        };
      }
      if (state.status !== "running") return noop(state);
      if (event.active_tab_id !== state.tab_id) {
        if (state.waiting_for_tab_focus) return noop(state);
        const nextRunId = state.run_id + 1;
        return {
          nextState: {
            ...state,
            waiting_for_tab_focus: true,
            pending_action: null,
            request_id: null,
            run_id: nextRunId,
            message: "Waiting for the task tab to become active…",
          },
          effects: [
            { type: "ABORT_FETCH" },
            { type: "CLEAR_CURSOR", tab_id: state.tab_id, run_id: state.run_id },
            { type: "PERSIST" },
            { type: "EMIT_STATE" },
          ],
        };
      }
      if (!state.waiting_for_tab_focus) return noop(state);
      const nextRunId = state.run_id + 1;
      return {
        nextState: {
          ...state,
          waiting_for_tab_focus: false,
          request_id: null,
          run_id: nextRunId,
          message: "Continuing on task tab…",
        },
        effects: [
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
          ...createOrRead(state, nextRunId, false),
        ],
      };
    }

    case "TAB_CREATED": {
      if (!isActiveStatus(state.status) || state.tab_id === null) return noop(state);
      if (event.opener_tab_id !== state.tab_id) return noop(state);
      const pendingPopupIds = event.awaiting_initial_navigation
        ? [...state.pending_initial_popup_ids, event.tab_id]
        : state.pending_initial_popup_ids;
      if (state.pending_confirm) {
        const result = discardConfirm(state);
        return {
          nextState: {
            ...result.nextState,
            tab_id: event.tab_id,
            tab_stack: [...state.tab_stack, state.tab_id],
            pending_initial_popup_ids: pendingPopupIds,
            waiting_for_tab_focus: false,
          },
          effects: result.effects.map((effect) => effect.type === "CLEAR_CURSOR"
            ? { ...effect, tab_id: state.tab_id }
            : effect),
        };
      }
      const nextRunId = state.run_id + 1;
      const replanGuide = state.status === "waiting_user" && state.reason === "guide_action";
      const oldTabId = state.tab_id;
      const effects: TaskEffect[] = [{ type: "CLEAR_CURSOR", tab_id: oldTabId }];
      if (state.status === "running") {
        effects.unshift({ type: "ABORT_FETCH" });
      }
      effects.push({ type: "PERSIST" }, { type: "EMIT_STATE" });
      if (state.status === "running" || replanGuide) {
        effects.push(...createOrRead(state, nextRunId, false));
      }
      return {
        nextState: {
          ...state,
          ...(replanGuide ? {
            status: "running" as const, reason: null, amber_warning: false,
            pending_action: null, last_error: null, message: "Reading page…",
          } : {}),
          tab_id: event.tab_id,
          tab_stack: [...state.tab_stack, oldTabId],
          pending_initial_popup_ids: pendingPopupIds,
          waiting_for_tab_focus: false,
          request_id: null,
          run_id: nextRunId,
          ui_log: appendLog(state.ui_log, "Switched to popup tab"),
        },
        effects,
      };
    }

    case "POPUP_READY": {
      if (state.run_id !== event.run_id || state.tab_id !== event.tab_id ||
          !state.pending_initial_popup_ids.includes(event.tab_id)) return noop(state);
      return {
        nextState: {
          ...state,
          pending_initial_popup_ids: state.pending_initial_popup_ids.filter((id) => id !== event.tab_id),
        },
        effects: [{ type: "PERSIST" }],
      };
    }

    case "TAB_CLOSED": {
      if (!isActiveStatus(state.status) || state.tab_id === null) return noop(state);
      const pendingPopupIds = state.pending_initial_popup_ids.filter((id) => id !== event.tab_id);
      if (event.tab_id !== state.tab_id) {
        if (!state.tab_stack.includes(event.tab_id)) return noop(state);
        return {
          nextState: {
            ...state,
            tab_stack: state.tab_stack.filter((id) => id !== event.tab_id),
            pending_initial_popup_ids: pendingPopupIds,
          },
          effects: [{ type: "PERSIST" }],
        };
      }
      if (state.tab_stack.length > 0) {
        const openerTabId = state.tab_stack[state.tab_stack.length - 1];
        const remainingStack = state.tab_stack.slice(0, -1);
        if (state.pending_confirm) {
          const result = discardConfirm(state);
          return {
            nextState: {
              ...result.nextState,
              tab_id: openerTabId,
              tab_stack: remainingStack,
              pending_initial_popup_ids: pendingPopupIds,
              waiting_for_tab_focus: false,
            },
            effects: result.effects,
          };
        }
        const nextRunId = state.run_id + 1;
        const replanGuide = state.status === "waiting_user" && state.reason === "guide_action";
        const effects: TaskEffect[] = [];
        if (state.status === "running") {
          effects.push({ type: "ABORT_FETCH" });
        }
        effects.push({ type: "PERSIST" }, { type: "EMIT_STATE" });
        if (state.status === "running" || replanGuide) {
          effects.push(...createOrRead(state, nextRunId, false));
        }
        return {
          nextState: {
            ...state,
            ...(replanGuide ? {
              status: "running" as const, reason: null, amber_warning: false,
              pending_action: null, last_error: null, message: "Reading page…",
            } : {}),
            tab_id: openerTabId,
            tab_stack: remainingStack,
            pending_initial_popup_ids: pendingPopupIds,
            waiting_for_tab_focus: false,
            request_id: null,
            run_id: nextRunId,
            ui_log: appendLog(state.ui_log, "Popup closed — returned to opener tab"),
          },
          effects,
        };
      }
      const nextRunId = state.run_id + 1;
      const effects: TaskEffect[] = [{ type: "ABORT_FETCH" }];
      if (state.task_id) {
        effects.push({
          type: "END_TASK",
          task_id: state.task_id,
          status: "failed",
          failure_reason: "tab_closed",
        });
      }
      effects.push({ type: "PERSIST" }, { type: "EMIT_STATE" });
      return {
        nextState: {
          ...state,
          tab_id: null,
          tab_stack: [],
          pending_initial_popup_ids: [],
          waiting_for_tab_focus: false,
          status: "failed",
          reason: null,
          pause_reason: null,
          amber_warning: false,
          pending_action: null,
          pending_confirm: null,
          pending_page_hash: null,
          pending_result: null,
          request_id: null,
          run_id: nextRunId,
          last_error: "tab_closed",
          message: "Task tab was closed.",
          ui_log: appendLog(state.ui_log, "Failed: tab_closed"),
        },
        effects,
      };
    }

    case "TAB_NAVIGATED": {
      if (event.tab_id !== state.tab_id ||
          (state.status !== "running" && state.status !== "waiting_user")) return noop(state);
      if (event.is_restricted) {
        return reduceTask(state, { type: "RESTRICTED_PAGE", run_id: state.run_id });
      }
      if (state.pending_confirm) return discardConfirm(state);
      // Navigation during a read is picked up by the loading/reconnect path.
      // If a snapshot is already with the model, replace that stale request.
      const replan = state.status === "waiting_user"
        ? state.reason === "guide_action"
        : state.request_id !== null || state.pending_action !== null;
      if (!replan) return noop(state);

      const runId = state.run_id + 1;
      const effects: TaskEffect[] = [
        { type: "ABORT_FETCH" },
        { type: "CLEAR_CURSOR", tab_id: state.tab_id, run_id: state.run_id },
        { type: "PERSIST" },
        { type: "EMIT_STATE" },
      ];
      effects.push(...createOrRead(state, runId));
      return {
        nextState: {
          ...state, run_id: runId, status: "running", reason: null, amber_warning: false,
          pending_action: null, request_id: null, last_error: null,
          message: state.waiting_for_tab_focus ? "Waiting for the task tab to become active…" : "Reading page…",
        },
        effects,
      };
    }

    case "RESTRICTED_PAGE": {
      if ((state.status !== "running" && state.status !== "waiting_user") ||
          event.run_id !== state.run_id) return noop(state);
      const nextRunId = state.run_id + 1;
      return {
        nextState: {
          ...state,
          status: "paused",
          reason: null,
          pause_reason: "restricted_page",
          amber_warning: false,
          pending_action: null,
          pending_confirm: null,
          request_id: null,
          run_id: nextRunId,
          message: "Navigated to a restricted page. Return to a normal page and press Resume.",
          ui_log: appendLog(state.ui_log, "Paused: restricted_page"),
        },
        effects: [
          { type: "ABORT_FETCH" },
          { type: "CLEAR_CURSOR" },
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
        ],
      };
    }

    case "RATE_LIMITED": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      const nextRunId = state.run_id + 1;
      const waitHint =
        event.retry_after_seconds !== null ? ` Wait ${event.retry_after_seconds}s.` : "";
      return {
        nextState: {
          ...state,
          status: "paused",
          reason: null,
          pause_reason: "rate_limited",
          amber_warning: false,
          request_id: null,
          last_error: null,
          run_id: nextRunId,
          message: `Rate limited by LLM providers.${waitHint}`,
          ui_log: appendLog(state.ui_log, "Paused: rate_limited"),
        },
        effects: [
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
        ],
      };
    }

    case "CONTENT_SILENT": {
      if (event.run_id !== state.run_id ||
          (state.status !== "running" && state.status !== "waiting_user")) return noop(state);
      const nextRunId = state.run_id + 1;
      return {
        nextState: {
          ...state,
          status: "waiting_user",
          reason: "guide_action",
          pause_reason: null,
          amber_warning: false,
          pending_action: null,
          pending_confirm: null,
          request_id: null,
          reject_streak: 0,
          run_id: nextRunId,
          last_error: "timeout",
          message: CONTENT_SILENCE_MESSAGE,
          ui_log: appendLog(state.ui_log, "Waiting: page did not respond"),
        },
        effects: [
          { type: "ABORT_FETCH" },
          { type: "CLEAR_CURSOR" },
          { type: "PERSIST" },
          { type: "EMIT_STATE" },
        ],
      };
    }

    case "STOP": {
      if (!isActiveStatus(state.status)) return noop(state);
      const nextRunId = state.run_id + 1;
      const effects: TaskEffect[] = [
        { type: "ABORT_FETCH" },
        { type: "CLEAR_CURSOR" },
      ];
      if (state.task_id) {
        effects.push({
          type: "END_TASK",
          task_id: state.task_id,
          status: "stopped",
          failure_reason: null,
        });
      }
      effects.push({ type: "PERSIST" }, { type: "EMIT_STATE" });
      return {
        nextState: {
          ...state,
          status: "stopped",
          reason: null,
          pause_reason: null,
          amber_warning: false,
          pending_action: null,
          pending_confirm: null,
          pending_page_hash: null,
          pending_result: null,
          request_id: null,
          run_id: nextRunId,
          message: "Stopped.",
          ui_log: appendLog(state.ui_log, "Stopped"),
        },
        effects,
      };
    }

    case "COMPLETE": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      const effects: TaskEffect[] = [];
      if (state.task_id) {
        effects.push({
          type: "END_TASK",
          task_id: state.task_id,
          status: "done",
          failure_reason: null,
        });
      }
      effects.push(
        { type: "CLEAR_CURSOR" },
        { type: "PERSIST" },
        { type: "EMIT_STATE" },
      );
      return {
        nextState: {
          ...state,
          status: "done",
          reason: null,
          pause_reason: null,
          amber_warning: false,
          pending_action: null,
          pending_confirm: null,
          pending_page_hash: null,
          pending_result: null,
          request_id: null,
          step: event.step ?? state.step,
          message: event.message,
          last_error: null,
          ui_log: appendLog(state.ui_log, event.log_entry),
        },
        effects,
      };
    }

    case "FAIL": {
      if (state.status !== "running" || event.run_id !== state.run_id) return noop(state);
      const effects: TaskEffect[] = [];
      if (state.task_id) {
        effects.push({
          type: "END_TASK",
          task_id: state.task_id,
          status: "failed",
          failure_reason: event.failure_reason,
        });
      }
      effects.push(
        { type: "CLEAR_CURSOR" },
        { type: "PERSIST" },
        { type: "EMIT_STATE" },
      );
      return {
        nextState: {
          ...state,
          status: "failed",
          reason: null,
          pause_reason: null,
          amber_warning: false,
          pending_action: null,
          pending_confirm: null,
          pending_page_hash: null,
          pending_result: null,
          request_id: null,
          last_error: event.error,
          message: event.message,
          ui_log: appendLog(state.ui_log, event.log_entry),
        },
        effects,
      };
    }
  }
}

export type FetchStepOutcome =
  | { kind: "ok"; data: unknown }
  | { kind: "aborted" }
  | { kind: "rate_limited"; retryAfterSeconds: number | null }
  | { kind: "model_error" }
  | { kind: "backend_error"; status: number | null };

export interface FetchStepOptions {
  url: string;
  body: Record<string, unknown>;
  requestId: string;
  expectedRunId: number;
  getRunId: () => number;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}

const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function parseRetryAfterHeader(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number.parseFloat(value.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? Math.ceil(parsed) : null;
}

/**
 * POST /step with AbortController support and exactly 1 automatic retry using
 * the SAME request_id on network error or 502/503/504 (only if run_id is unchanged).
 */
export async function fetchStepWithRetry(
  options: FetchStepOptions,
): Promise<FetchStepOutcome> {
  const { url, body, requestId, expectedRunId, getRunId, signal, fetchImpl } = options;
  const payload = JSON.stringify({ ...body, request_id: requestId });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal.aborted || getRunId() !== expectedRunId) {
      return { kind: "aborted" };
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        signal,
      });
    } catch (error) {
      if (isAbortError(error, signal) || getRunId() !== expectedRunId) {
        return { kind: "aborted" };
      }
      if (attempt === 0) continue;
      return { kind: "backend_error", status: null };
    }

    if (signal.aborted || getRunId() !== expectedRunId) {
      return { kind: "aborted" };
    }

    if (RETRYABLE_STATUSES.has(response.status)) {
      if (attempt === 0 && getRunId() === expectedRunId && !signal.aborted) {
        continue;
      }
      return { kind: "backend_error", status: response.status };
    }

    if (response.status === 429) {
      return {
        kind: "rate_limited",
        retryAfterSeconds: parseRetryAfterHeader(response.headers.get("retry-after")),
      };
    }

    if (response.status === 422) {
      return { kind: "model_error" };
    }

    if (!response.ok) {
      return { kind: "backend_error", status: response.status };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      if (isAbortError(error, signal) || getRunId() !== expectedRunId) {
        return { kind: "aborted" };
      }
      return { kind: "backend_error", status: response.status };
    }

    if (signal.aborted || getRunId() !== expectedRunId) {
      return { kind: "aborted" };
    }
    return { kind: "ok", data };
  }

  return { kind: "backend_error", status: null };
}
