/**
 * Shared message contract between side panel, service worker, and content script.
 * Pure TypeScript (no chrome.* or DOM APIs) so it can be unit-tested with node:test.
 * Shapes follow docs/architecture.md ("Internal Extension Messages"),
 * docs/edges.md (error codes), and docs/safety.md (text length limits).
 */

export const MAX_TEXT_LENGTH = 500;

/** Incrementing non-negative integer counter owned by the service worker. */
export type RunId = number;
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

/** Fixed execution/page error codes from docs/edges.md. */
export type ErrorCode =
  | "occluded"
  | "no_option"
  | "not_found"
  | "stale_snapshot"
  | "disabled"
  | "not_editable"
  | "value_rejected"
  | "blocked_by_safety"
  | "user_rejected"
  | "unsupported_page"
  | "injection_failed"
  | "timeout";

export type SensitiveKind = "password" | "otp" | "card" | "captcha";
export type ObserveDebugResult = PingResult | "observe_failed";

export type ActionType = "click" | "type" | "select" | "scroll" | "ask_user" | "done" | "fail";
export type ActionRisk = "low" | "medium" | "high";
export type ScrollDirection = "up" | "down";

/** Flat action shape from docs/architecture.md; per-action rules live in Pydantic later. */
export interface Action {
  snapshot_id: string;
  action: ActionType;
  element_id?: number | null;
  value?: string | null;
  reason?: string;
  risk?: ActionRisk;
  risk_reasons?: string[];
  expected?: string | null;
  clear_first?: boolean;
  press_enter?: boolean;
  direction?: ScrollDirection | null;
  message?: string | null;
}

export interface PageElement {
  id: number;
  tag: string;
  role: string;
  input_type: string | null;
  label: string;
  value: string | null;
  filled: boolean;
  checked: boolean | null;
  expanded: boolean | null;
  disabled: boolean;
  required: boolean;
  options: string[] | null;
  options_truncated: boolean;
  in_viewport: boolean;
  sensitive: SensitiveKind | null;
  error: ErrorCode | null;
}

/** DOM-only page snapshot shape from docs/architecture.md. */
export interface PageState {
  snapshot_id: string;
  url: string;
  title: string;
  headings: string[];
  alerts: string[];
  text: string;
  omitted_count: number;
  has_captcha: boolean;
  has_payment_frame: boolean;
  iframe_count: number;
  elements: PageElement[];
}

export interface ConfirmBinding {
  run_id: RunId;
  snapshot_id: string;
  element_id: number;
  url: string;
  fingerprint: string;
}

export type SafetyAction = Pick<Action, "action" | "element_id" | "press_enter">;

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
  | (RunEnvelope & { type: "TEST_PING_ACTIVE_TAB" })
  // TEMPORARY (Ticket 04): debug read/highlight trigger for the active tab.
  | (RunEnvelope & { type: "TEST_OBSERVE_ACTIVE_TAB" });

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
      // May hold an ErrorCode or task failure reason / display string.
      last_error: string | null;
    })
  // TEMPORARY (Ticket 03): result for the side panel connection check button.
  | (RunEnvelope & { type: "TEST_PING_RESULT"; result: PingResult })
  // TEMPORARY (Ticket 04): result for the side panel debug read/highlight button.
  | (RunEnvelope & {
      type: "TEST_OBSERVE_RESULT";
      result: ObserveDebugResult;
      count: number;
      omitted_count: number;
    });

// Worker -> Content
export type WorkerToContentMessage =
  | (RunEnvelope & { type: "PING" })
  | (RunEnvelope & { type: "OBSERVE"; snapshot_id: string; sticky_sensitive_ids: number[] })
  | (RunEnvelope & { type: "GUIDE"; snapshot_id: string; action: Action; amber_warning: boolean })
  | (RunEnvelope & { type: "ACT"; snapshot_id: string; action: Action; resolved_value: string | null })
  | (RunEnvelope & { type: "CLEAR_CURSOR" })
  | (RunEnvelope & { type: "CHECK_PROFILE_TARGET"; snapshot_id: string; action: SafetyAction })
  | (RunEnvelope & { type: "CHECK_ACTION_SAFETY"; snapshot_id: string; action: SafetyAction })
  | (RunEnvelope & { type: "CHECK_CONFIRM_TARGET"; binding: ConfirmBinding })
  // TEMPORARY (Ticket 04): debug observe that also highlights listed elements.
  | (RunEnvelope & { type: "TEST_OBSERVE"; snapshot_id: string });

// Content -> Worker
export type ContentToWorkerMessage =
  | (RunEnvelope & { type: "PONG" })
  | (RunEnvelope & { type: "PAGE_STATE"; page_state: PageState; redaction_notes: string[] })
  | (RunEnvelope & { type: "GUIDE_EVENT"; event: GuideEventType; snapshot_id: string })
  | (RunEnvelope & {
      type: "ACTION_SAFETY_RESULT";
      snapshot_id: string;
      status: "clear" | "confirm" | "stale";
      binding: ConfirmBinding | null;
      target_label: string | null;
    })
  | (RunEnvelope & { type: "CONFIRM_TARGET_RESULT"; valid: boolean })
  | (RunEnvelope & {
      type: "ACTION_RESULT";
      success: boolean;
      error: ErrorCode | null;
      state_changed: boolean;
      target_label: string | null;
    })
  // TEMPORARY (Ticket 04): debug observe count reply (no PageState over the bridge).
  | (RunEnvelope & {
      type: "TEST_OBSERVE_COUNT";
      count: number;
      omitted_count: number;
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
const OBSERVE_DEBUG_RESULTS: readonly ObserveDebugResult[] = [
  ...PING_RESULTS,
  "observe_failed",
];
const SENSITIVE_KINDS: readonly SensitiveKind[] = [
  "password",
  "otp",
  "card",
  "captcha",
];
const ERROR_CODES: readonly ErrorCode[] = [
  "occluded",
  "no_option",
  "not_found",
  "stale_snapshot",
  "disabled",
  "not_editable",
  "value_rejected",
  "blocked_by_safety",
  "user_rejected",
  "unsupported_page",
  "injection_failed",
  "timeout",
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
const ACTION_RISKS: readonly ActionRisk[] = ["low", "medium", "high"];
const SCROLL_DIRECTIONS: readonly ScrollDirection[] = ["up", "down"];

/** A run_id is a non-negative safe integer (incremented on Stop/Pause). */
export function isValidRunId(value: unknown): value is RunId {
  return isNonNegativeInteger(value);
}

/**
 * Only trust privileged messages from our own extension context (service worker
 * or side panel), never from a web tab's content script or another extension.
 */
export function isTrustedExtensionSender(
  sender: { id?: string; tab?: unknown } | undefined,
  extensionId: string,
): boolean {
  return Boolean(sender) && sender?.id === extensionId && sender.tab === undefined;
}

/**
 * Validate the envelope (object with known type and valid run_id) plus
 * the fields for that message type.
 */
export function validateMessage(value: unknown): MessageValidation {
  if (!isRecord(value)) {
    return invalid("message must be an object");
  }
  if (typeof value.type !== "string") {
    return invalid("message type must be a string");
  }
  if (!isValidRunId(value.run_id)) {
    return invalid("run_id must be a non-negative safe integer");
  }

  const run_id = value.run_id;

  switch (value.type) {
    case "START_TASK":
      if (typeof value.goal !== "string" || value.goal.trim().length === 0) {
        return invalid("START_TASK requires a non-empty goal");
      }
      if (value.goal.length > MAX_TEXT_LENGTH) {
        return invalid(`START_TASK goal must be at most ${MAX_TEXT_LENGTH} characters`);
      }
      if (!isOneOf(value.mode, MODES)) {
        return invalid("START_TASK requires mode guide|do");
      }
      return valid({ type: "START_TASK", run_id, goal: value.goal, mode: value.mode });
    case "SET_MODE":
      if (!isOneOf(value.mode, MODES)) {
        return invalid("SET_MODE requires mode guide|do");
      }
      return valid({ type: "SET_MODE", run_id, mode: value.mode });
    case "PAUSE":
    case "RESUME":
    case "STOP":
    case "CONTINUE":
    case "GET_STATE":
    case "PING":
    case "PONG":
    case "CLEAR_CURSOR":
    case "TEST_PING_ACTIVE_TAB":
    case "TEST_OBSERVE_ACTIVE_TAB":
      return valid({ type: value.type, run_id });
    case "USER_REPLY":
      if (typeof value.text !== "string") {
        return invalid("USER_REPLY requires text");
      }
      if (value.text.length > MAX_TEXT_LENGTH) {
        return invalid(`USER_REPLY text must be at most ${MAX_TEXT_LENGTH} characters`);
      }
      return valid({ type: "USER_REPLY", run_id, text: value.text });
    case "CONFIRM":
      if (!isOneOf(value.decision, CONFIRM_DECISIONS)) {
        return invalid("CONFIRM requires decision approve|reject");
      }
      return valid({ type: "CONFIRM", run_id, decision: value.decision });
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
      return valid({
        type: "STATE_UPDATED",
        run_id,
        status: value.status,
        reason: value.reason,
        pause_reason: value.pause_reason,
        amber_warning: value.amber_warning,
        message: value.message,
        ui_log: value.ui_log,
        pending_confirm: value.pending_confirm,
        last_error: value.last_error,
      });
    case "TEST_PING_RESULT":
      if (!isOneOf(value.result, PING_RESULTS)) {
        return invalid("TEST_PING_RESULT requires connected|unsupported_page|injection_failed");
      }
      return valid({ type: "TEST_PING_RESULT", run_id, result: value.result });
    case "TEST_OBSERVE":
      if (typeof value.snapshot_id !== "string") {
        return invalid("TEST_OBSERVE requires snapshot_id string");
      }
      return valid({ type: "TEST_OBSERVE", run_id, snapshot_id: value.snapshot_id });
    case "TEST_OBSERVE_RESULT":
      if (!isOneOf(value.result, OBSERVE_DEBUG_RESULTS)) {
        return invalid(
          "TEST_OBSERVE_RESULT requires connected|unsupported_page|injection_failed|observe_failed",
        );
      }
      if (!isNonNegativeInteger(value.count) || !isNonNegativeInteger(value.omitted_count)) {
        return invalid("TEST_OBSERVE_RESULT requires non-negative integer counts");
      }
      return valid({
        type: "TEST_OBSERVE_RESULT",
        run_id,
        result: value.result,
        count: value.count,
        omitted_count: value.omitted_count,
      });
    case "OBSERVE":
      if (typeof value.snapshot_id !== "string") {
        return invalid("OBSERVE requires snapshot_id string");
      }
      if (!isNumberArray(value.sticky_sensitive_ids)) {
        return invalid("OBSERVE requires sticky_sensitive_ids number array");
      }
      return valid({
        type: "OBSERVE",
        run_id,
        snapshot_id: value.snapshot_id,
        sticky_sensitive_ids: value.sticky_sensitive_ids,
      });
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
      return valid({
        type: "GUIDE",
        run_id,
        snapshot_id: value.snapshot_id,
        action: value.action,
        amber_warning: value.amber_warning,
      });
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
      return valid({
        type: "ACT",
        run_id,
        snapshot_id: value.snapshot_id,
        action: value.action,
        resolved_value: value.resolved_value,
      });
    case "CHECK_CONFIRM_TARGET":
      if (!isConfirmBinding(value.binding) || value.binding.run_id !== run_id) {
        return invalid("CHECK_CONFIRM_TARGET requires a confirm binding for this run");
      }
      return valid({ type: "CHECK_CONFIRM_TARGET", run_id, binding: value.binding });
    case "CHECK_PROFILE_TARGET":
    case "CHECK_ACTION_SAFETY": {
      const action = value.action;
      if (typeof value.snapshot_id !== "string" || !isRecord(action) || !isOneOf(action.action, ACTION_TYPES) ||
          !(value.type === "CHECK_PROFILE_TARGET"
            ? action.action === "type" || (action.action === "select" && !action.press_enter)
            : action.action === "click" || (action.action === "type" && action.press_enter === true)) ||
          !isNonNegativeInteger(action.element_id) || action.element_id === 0 ||
          (action.press_enter !== undefined && typeof action.press_enter !== "boolean")) {
        return invalid(`${value.type} requires a snapshot and target action`);
      }
      return valid({
        type: value.type, run_id, snapshot_id: value.snapshot_id,
        action: { action: action.action, element_id: action.element_id, press_enter: action.press_enter },
      });
    }
    case "ACTION_SAFETY_RESULT": {
      const { snapshot_id, status, binding } = value;
      if (typeof snapshot_id !== "string" || !isOneOf(status, ["clear", "confirm", "stale"] as const) ||
          !isNullableString(value.target_label) ||
          (binding !== null && (status !== "confirm" || !isConfirmBinding(binding) ||
            binding.run_id !== run_id || binding.snapshot_id !== snapshot_id))) {
        return invalid("ACTION_SAFETY_RESULT requires a matching snapshot and valid result");
      }
      return valid({ type: "ACTION_SAFETY_RESULT", run_id, snapshot_id, status, binding, target_label: value.target_label });
    }
    case "CONFIRM_TARGET_RESULT":
      if (typeof value.valid !== "boolean") {
        return invalid("CONFIRM_TARGET_RESULT requires valid boolean");
      }
      return valid({ type: "CONFIRM_TARGET_RESULT", run_id, valid: value.valid });
    case "PAGE_STATE":
      if (!isPageState(value.page_state)) {
        return invalid("PAGE_STATE requires page_state with snapshot_id, url, title");
      }
      if (!isStringArray(value.redaction_notes)) {
        return invalid("PAGE_STATE requires redaction_notes string array");
      }
      return valid({
        type: "PAGE_STATE",
        run_id,
        page_state: value.page_state,
        redaction_notes: value.redaction_notes,
      });
    case "GUIDE_EVENT":
      if (!isOneOf(value.event, GUIDE_EVENTS)) {
        return invalid("GUIDE_EVENT requires acted|url_changed|occluded");
      }
      if (typeof value.snapshot_id !== "string") {
        return invalid("GUIDE_EVENT requires snapshot_id string");
      }
      return valid({
        type: "GUIDE_EVENT",
        run_id,
        event: value.event,
        snapshot_id: value.snapshot_id,
      });
    case "ACTION_RESULT":
      if (typeof value.success !== "boolean" || typeof value.state_changed !== "boolean") {
        return invalid("ACTION_RESULT requires success and state_changed booleans");
      }
      if (value.error !== null && !isOneOf(value.error, ERROR_CODES)) {
        return invalid("ACTION_RESULT error must be null or a known ErrorCode");
      }
      if (!isNullableString(value.target_label)) {
        return invalid("ACTION_RESULT requires target_label string or null");
      }
      return valid({
        type: "ACTION_RESULT",
        run_id,
        success: value.success,
        error: value.error,
        state_changed: value.state_changed,
        target_label: value.target_label,
      });
    case "TEST_OBSERVE_COUNT":
      if (!isNonNegativeInteger(value.count) || !isNonNegativeInteger(value.omitted_count)) {
        return invalid("TEST_OBSERVE_COUNT requires non-negative integer counts");
      }
      return valid({
        type: "TEST_OBSERVE_COUNT",
        run_id,
        count: value.count,
        omitted_count: value.omitted_count,
      });
    default:
      return invalid(`unknown message type: ${value.type}`);
  }
}

/** Validate a reply and check that its run_id matches the request exactly. */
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

function valid(message: ExtensionMessage): MessageValidation {
  return { ok: true, message };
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

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

export function isAction(value: unknown): value is Action {
  if (!isRecord(value)) {
    return false;
  }
  if (typeof value.snapshot_id !== "string" || !isOneOf(value.action, ACTION_TYPES)) {
    return false;
  }
  if (
    value.element_id !== undefined &&
    value.element_id !== null &&
    !(typeof value.element_id === "number" && Number.isInteger(value.element_id))
  ) {
    return false;
  }
  if (
    value.value !== undefined &&
    !(isNullableString(value.value) && (value.value === null || value.value.length <= MAX_TEXT_LENGTH))
  ) {
    return false;
  }
  if (value.reason !== undefined && typeof value.reason !== "string") {
    return false;
  }
  if (value.risk !== undefined && !isOneOf(value.risk, ACTION_RISKS)) {
    return false;
  }
  if (value.risk_reasons !== undefined && !isStringArray(value.risk_reasons)) {
    return false;
  }
  if (value.expected !== undefined && !isNullableString(value.expected)) {
    return false;
  }
  if (value.clear_first !== undefined && typeof value.clear_first !== "boolean") {
    return false;
  }
  if (value.press_enter !== undefined && typeof value.press_enter !== "boolean") {
    return false;
  }
  if (
    value.direction !== undefined &&
    value.direction !== null &&
    !isOneOf(value.direction, SCROLL_DIRECTIONS)
  ) {
    return false;
  }
  if (value.message !== undefined && !isNullableString(value.message)) {
    return false;
  }
  return true;
}

function isPageState(value: unknown): value is PageState {
  return (
    isRecord(value) &&
    typeof value.snapshot_id === "string" &&
    typeof value.url === "string" &&
    typeof value.title === "string" &&
    isStringArray(value.headings) &&
    isStringArray(value.alerts) &&
    typeof value.text === "string" &&
    isNonNegativeInteger(value.omitted_count) &&
    typeof value.has_captcha === "boolean" &&
    typeof value.has_payment_frame === "boolean" &&
    isNonNegativeInteger(value.iframe_count) &&
    Array.isArray(value.elements) &&
    value.elements.every(isPageElement)
  );
}

function isPageElement(value: unknown): value is PageElement {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    Number.isSafeInteger(value.id) &&
    value.id >= 1 &&
    typeof value.tag === "string" &&
    typeof value.role === "string" &&
    isNullableString(value.input_type) &&
    typeof value.label === "string" &&
    isNullableString(value.value) &&
    typeof value.filled === "boolean" &&
    (value.checked === null || typeof value.checked === "boolean") &&
    (value.expanded === null || typeof value.expanded === "boolean") &&
    typeof value.disabled === "boolean" &&
    typeof value.required === "boolean" &&
    (value.options === null || isStringArray(value.options)) &&
    typeof value.options_truncated === "boolean" &&
    typeof value.in_viewport === "boolean" &&
    (value.sensitive === null || isOneOf(value.sensitive, SENSITIVE_KINDS)) &&
    (value.error === null || isOneOf(value.error, ERROR_CODES))
  );
}

function isConfirmBinding(value: unknown): value is ConfirmBinding {
  return (
    isRecord(value) &&
    isValidRunId(value.run_id) &&
    typeof value.snapshot_id === "string" &&
    isNonNegativeInteger(value.element_id) &&
    value.element_id > 0 &&
    typeof value.url === "string" &&
    typeof value.fingerprint === "string"
  );
}
