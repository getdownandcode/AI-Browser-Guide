/**
 * Shared message contract between side panel, service worker, and content script.
 * Pure TypeScript (no chrome.* or DOM APIs) so it can be unit-tested with node:test.
 * Shapes follow docs/architecture.md ("Internal Extension Messages").
 */

export type RunId = string | number;
export type Mode = "guide" | "do";

export type TaskStatus =
  | "idle"
  | "running"
  | "waiting_user"
  | "paused"
  | "done"
  | "failed"
  | "stopped";

export type WaitingReason = "guide_action" | "question" | "safety";
export type PauseReason = "user" | "worker_restart" | "restricted_page" | "rate_limited";
export type ConfirmDecision = "approve" | "reject";
export type GuideEventType = "acted" | "url_changed" | "occluded";
export type PingResult = "connected" | "unsupported_page" | "injection_failed";

export type ActionType = "click" | "type" | "select" | "scroll" | "ask_user" | "done" | "fail";
export type ScrollDirection = "up" | "down";

/** Flat action shape from docs/architecture.md; per-action rules live in Pydantic later. */
export interface Action {
  snapshot_id: string;
  action: ActionType;
  element_id?: number | null;
  value?: string | null;
  reason?: string;
  risk?: "low" | "medium" | "high";
  risk_reasons?: string[];
  expected?: string | null;
  clear_first?: boolean;
  press_enter?: boolean;
  direction?: ScrollDirection | null;
  message?: string | null;
}

/** Placeholder shape until the Page Observer lands in Ticket 04. */
export interface PageState {
  snapshot_id: string;
  url: string;
  title: string;
  [key: string]: unknown;
}

export interface ConfirmBinding {
  run_id: RunId;
  snapshot_id: string;
  element_id: number;
  url: string;
  fingerprint: string;
}

export interface RunEnvelope {
  run_id: RunId;
}

// Panel -> Worker
export type PanelToWorkerMessage =
  | (RunEnvelope & { type: "START_TASK"; goal: string; mode: Mode })
  | (RunEnvelope & { type: "SET_MODE"; mode: Mode })
  | (RunEnvelope & { type: "PAUSE" })
  | (RunEnvelope & { type: "RESUME" })
  | (RunEnvelope & { type: "STOP" })
  | (RunEnvelope & { type: "USER_REPLY"; text: string })
  | (RunEnvelope & { type: "CONTINUE" })
  | (RunEnvelope & { type: "CONFIRM"; decision: ConfirmDecision })
  | (RunEnvelope & { type: "GET_STATE" })
  // TEMPORARY (Ticket 03): connection check button; replaced when TaskController lands in Ticket 13.
  | (RunEnvelope & { type: "TEST_PING_ACTIVE_TAB" });

// Worker -> Panel
export type WorkerToPanelMessage =
  | (RunEnvelope & {
      type: "STATE_UPDATED";
      status: TaskStatus;
      reason: WaitingReason | null;
      pause_reason: PauseReason | null;
      amber_warning: boolean;
      message: string | null;
      ui_log: string[];
      pending_confirm: ConfirmBinding | null;
      last_error: string | null;
    })
  // TEMPORARY (Ticket 03): result for the side panel connection check button.
  | (RunEnvelope & { type: "TEST_PING_RESULT"; result: PingResult });

// Worker -> Content
export type WorkerToContentMessage =
  | (RunEnvelope & { type: "PING" })
  | (RunEnvelope & { type: "OBSERVE"; snapshot_id: string; sticky_sensitive_ids: number[] })
  | (RunEnvelope & { type: "GUIDE"; snapshot_id: string; action: Action; amber_warning: boolean })
  | (RunEnvelope & { type: "ACT"; snapshot_id: string; action: Action; resolved_value: string | null })
  | (RunEnvelope & { type: "CLEAR_CURSOR" })
  | (RunEnvelope & { type: "CHECK_CONFIRM_TARGET"; binding: ConfirmBinding });

// Content -> Worker
export type ContentToWorkerMessage =
  | (RunEnvelope & { type: "PONG" })
  | (RunEnvelope & { type: "PAGE_STATE"; page_state: PageState; redaction_notes: string[] })
  | (RunEnvelope & { type: "GUIDE_EVENT"; event: GuideEventType; snapshot_id: string })
  | (RunEnvelope & {
      type: "ACTION_RESULT";
      success: boolean;
      error: string | null;
      state_changed: boolean;
      target_label: string | null;
    });

export type ExtensionMessage =
  | PanelToWorkerMessage
  | WorkerToPanelMessage
  | WorkerToContentMessage
  | ContentToWorkerMessage;

export type MessageValidation =
  | { ok: true; message: ExtensionMessage }
  | { ok: false; error: string };

const MODES: readonly Mode[] = ["guide", "do"];
const TASK_STATUSES: readonly TaskStatus[] = [
  "idle",
  "running",
  "waiting_user",
  "paused",
  "done",
  "failed",
  "stopped",
];
const WAITING_REASONS: readonly WaitingReason[] = ["guide_action", "question", "safety"];
const PAUSE_REASONS: readonly PauseReason[] = [
  "user",
  "worker_restart",
  "restricted_page",
  "rate_limited",
];
const CONFIRM_DECISIONS: readonly ConfirmDecision[] = ["approve", "reject"];
const GUIDE_EVENTS: readonly GuideEventType[] = ["acted", "url_changed", "occluded"];
const PING_RESULTS: readonly PingResult[] = [
  "connected",
  "unsupported_page",
  "injection_failed",
];
const ACTION_TYPES: readonly ActionType[] = [
  "click",
  "type",
  "select",
  "scroll",
  "ask_user",
  "done",
  "fail",
];

/** A run_id is a finite number or a non-empty string; the two kinds never compare equal. */
export function isValidRunId(value: unknown): value is RunId {
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate the envelope (object with known type and valid run_id) plus
 * the required fields for that message type.
 */
export function validateMessage(value: unknown): MessageValidation {
  if (!isRecord(value)) {
    return invalid("message must be an object");
  }
  if (typeof value.type !== "string") {
    return invalid("message type must be a string");
  }
  if (!isValidRunId(value.run_id)) {
    return invalid("run_id must be a finite number or non-empty string");
  }

  switch (value.type) {
    case "START_TASK":
      if (typeof value.goal !== "string" || value.goal.trim().length === 0) {
        return invalid("START_TASK requires a non-empty goal");
      }
      if (!isOneOf(value.mode, MODES)) {
        return invalid("START_TASK requires mode guide|do");
      }
      return valid(value);
    case "SET_MODE":
      if (!isOneOf(value.mode, MODES)) {
        return invalid("SET_MODE requires mode guide|do");
      }
      return valid(value);
    case "PAUSE":
    case "RESUME":
    case "STOP":
    case "CONTINUE":
    case "GET_STATE":
    case "PING":
    case "PONG":
    case "CLEAR_CURSOR":
    case "TEST_PING_ACTIVE_TAB":
      return valid(value);
    case "USER_REPLY":
      if (typeof value.text !== "string") {
        return invalid("USER_REPLY requires text");
      }
      return valid(value);
    case "CONFIRM":
      if (!isOneOf(value.decision, CONFIRM_DECISIONS)) {
        return invalid("CONFIRM requires decision approve|reject");
      }
      return valid(value);
    case "STATE_UPDATED":
      if (!isOneOf(value.status, TASK_STATUSES)) {
        return invalid("STATE_UPDATED requires a valid status");
      }
      if (value.reason !== null && !isOneOf(value.reason, WAITING_REASONS)) {
        return invalid("STATE_UPDATED requires reason to be null or a waiting reason");
      }
      if (value.pause_reason !== null && !isOneOf(value.pause_reason, PAUSE_REASONS)) {
        return invalid("STATE_UPDATED requires pause_reason to be null or a pause reason");
      }
      if (typeof value.amber_warning !== "boolean") {
        return invalid("STATE_UPDATED requires amber_warning boolean");
      }
      if (!isNullableString(value.message)) {
        return invalid("STATE_UPDATED requires message string or null");
      }
      if (!isStringArray(value.ui_log)) {
        return invalid("STATE_UPDATED requires ui_log string array");
      }
      if (value.pending_confirm !== null && !isConfirmBinding(value.pending_confirm)) {
        return invalid("STATE_UPDATED requires pending_confirm binding or null");
      }
      if (!isNullableString(value.last_error)) {
        return invalid("STATE_UPDATED requires last_error string or null");
      }
      return valid(value);
    case "TEST_PING_RESULT":
      if (!isOneOf(value.result, PING_RESULTS)) {
        return invalid("TEST_PING_RESULT requires connected|unsupported_page|injection_failed");
      }
      return valid(value);
    case "OBSERVE":
      if (typeof value.snapshot_id !== "string") {
        return invalid("OBSERVE requires snapshot_id string");
      }
      if (!isNumberArray(value.sticky_sensitive_ids)) {
        return invalid("OBSERVE requires sticky_sensitive_ids number array");
      }
      return valid(value);
    case "GUIDE":
      if (typeof value.snapshot_id !== "string") {
        return invalid("GUIDE requires snapshot_id string");
      }
      if (!isAction(value.action)) {
        return invalid("GUIDE requires a valid action");
      }
      if (typeof value.amber_warning !== "boolean") {
        return invalid("GUIDE requires amber_warning boolean");
      }
      return valid(value);
    case "ACT":
      if (typeof value.snapshot_id !== "string") {
        return invalid("ACT requires snapshot_id string");
      }
      if (!isAction(value.action)) {
        return invalid("ACT requires a valid action");
      }
      if (!isNullableString(value.resolved_value)) {
        return invalid("ACT requires resolved_value string or null");
      }
      return valid(value);
    case "CHECK_CONFIRM_TARGET":
      if (!isConfirmBinding(value.binding)) {
        return invalid("CHECK_CONFIRM_TARGET requires a confirm binding");
      }
      return valid(value);
    case "PAGE_STATE":
      if (!isPageState(value.page_state)) {
        return invalid("PAGE_STATE requires page_state with snapshot_id, url, title");
      }
      if (!isStringArray(value.redaction_notes)) {
        return invalid("PAGE_STATE requires redaction_notes string array");
      }
      return valid(value);
    case "GUIDE_EVENT":
      if (!isOneOf(value.event, GUIDE_EVENTS)) {
        return invalid("GUIDE_EVENT requires acted|url_changed|occluded");
      }
      if (typeof value.snapshot_id !== "string") {
        return invalid("GUIDE_EVENT requires snapshot_id string");
      }
      return valid(value);
    case "ACTION_RESULT":
      if (typeof value.success !== "boolean" || typeof value.state_changed !== "boolean") {
        return invalid("ACTION_RESULT requires success and state_changed booleans");
      }
      if (!isNullableString(value.error) || !isNullableString(value.target_label)) {
        return invalid("ACTION_RESULT requires error and target_label strings or null");
      }
      return valid(value);
    default:
      return invalid(`unknown message type: ${value.type}`);
  }
}

/** Validate a reply and check that its run_id matches the request exactly (value and type). */
export function validateMessageForRun(value: unknown, expectedRunId: RunId): MessageValidation {
  const result = validateMessage(value);
  if (!result.ok) {
    return result;
  }
  if (result.message.run_id !== expectedRunId) {
    return invalid("run_id does not match the expected run_id");
  }
  return result;
}

function valid(message: Record<string, unknown>): MessageValidation {
  return { ok: true, message: message as unknown as ExtensionMessage };
}

function invalid(error: string): MessageValidation {
  return { ok: false, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function isAction(value: unknown): value is Action {
  return (
    isRecord(value) &&
    typeof value.snapshot_id === "string" &&
    isOneOf(value.action, ACTION_TYPES)
  );
}

function isPageState(value: unknown): value is PageState {
  return (
    isRecord(value) &&
    typeof value.snapshot_id === "string" &&
    typeof value.url === "string" &&
    typeof value.title === "string"
  );
}

function isConfirmBinding(value: unknown): value is ConfirmBinding {
  return (
    isRecord(value) &&
    isValidRunId(value.run_id) &&
    typeof value.snapshot_id === "string" &&
    typeof value.element_id === "number" &&
    Number.isInteger(value.element_id) &&
    typeof value.url === "string" &&
    typeof value.fingerprint === "string"
  );
}
