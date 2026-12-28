import type { PauseReason, TaskStatus, WaitingReason } from "./messages.ts";

// These fixed entries are written only by the reducer after a runtime result.
// Model/page strings always have a different prefix (“Step N: …”).
export const FIELD_VERIFIED = "Runtime: field value verified";
export const TARGET_CHANGED = "The confirmation target changed. Reading the page again.";
export const ACTION_FAILED = "Runtime: action failed";

export function runtimeProgressEntry(action: string, success: boolean, error: string | null): string | null {
  if (!success || error !== null) return ACTION_FAILED;
  return action === "type" || action === "select" ? FIELD_VERIFIED : null;
}

export interface ProgressItem {
  key: string;
  kind: "verified" | "failed" | "cancelled";
  title: string;
}

export function progressItems(log: readonly string[]): ProgressItem[] {
  return log.flatMap((entry, index): ProgressItem[] => {
    if (entry === FIELD_VERIFIED) return [{ key: `${index}`, kind: "verified", title: "Field value verified" }];
    if (entry === ACTION_FAILED) return [{ key: `${index}`, kind: "failed", title: "Step unverified. Check the page before repeating it." }];
    if (entry === TARGET_CHANGED) return [{
      key: `${index}`, kind: "cancelled", title: "Target changed. Approval cleared.",
    }];
    if (entry === "Confirmation rejected" || entry === "Paused: 2 confirmations rejected") return [{
      key: `${index}`, kind: "cancelled", title: "Approval cancelled",
    }];
    // A click alone, model summary, Continue, or arbitrary log text is not evidence.
    return [];
  });
}

interface PresentationState {
  status: TaskStatus;
  reason: WaitingReason | null;
  pause_reason: PauseReason | null;
  pending_confirm: unknown;
  last_error: string | null;
}

const FAILURE_HELP: Record<string, string> = {
  backend_error: "The local service could not finish the request. Check that it is running, then review the page before starting a new task.",
  worker_error: "The extension could not be reached. Reopen the panel and check the page before starting again.",
  model_error: "The guide returned an unusable step. Review the page, then try a clearer goal.",
  tab_closed: "The task tab was closed. Open the page again before starting a new task.",
  unsupported_page: "Open a normal http or https page to use the guide.",
  injection_failed: "The guide could not connect to this page. Reload the page, then start again.",
  stale_snapshot: "The page changed before the step could run. Review the current page before starting again.",
  step_limit: "The task reached its step limit. Review what changed before starting a smaller task.",
  repeated_failure: "The same step kept failing. Complete it yourself or start a smaller task after checking the page.",
  agent_gave_up: "The guide could not find a safe next step. Check the page and complete the next step yourself.",
};

export function taskPresentation(state: PresentationState) {
  switch (state.status) {
    case "idle": return { kind: "ready", title: "Ready when you are", detail: "Open a page, then tell the guide what you want to do." };
    case "running": return { kind: "working", title: "Working on your task", detail: "Reading the page and checking the next step." };
    case "waiting_user": return {
      kind: "waiting", title: state.pending_confirm ? "Your approval is needed" : state.reason === "safety" ? "Your input is needed" : "Waiting for you",
      detail: state.pending_confirm ? "Approval applies only to the action shown here." : state.reason === "safety" ? "Complete this step on the page. Private inputs stay yours." : state.reason === "question" ? "Reply here or complete this step on the page." : "Follow the instruction on the page, then continue.",
    };
    case "paused": return { kind: "paused", title: "Task paused", detail:
      state.pause_reason === "worker_restart" ? "The extension restarted. Resume checks the page again before continuing." :
      state.pause_reason === "restricted_page" ? "Return to a normal http or https page, then resume." :
      state.pause_reason === "rate_limited" ? "The providers are busy. Wait a little, then resume to check the page again." :
      "Resume when you are ready. The guide will check the page again.",
    };
    case "done": return { kind: "review", title: "Result needs checking", detail: "The outcome has not been independently verified. Check the page for a result or receipt before trying again." };
    case "failed": return { kind: "failed", title: "Task could not continue", detail: FAILURE_HELP[state.last_error ?? ""] ?? "The guide stopped without a verified result. Check the current page before starting again. An earlier action may have taken effect." };
    case "stopped": return { kind: "cancelled", title: "Task stopped", detail: "No further steps will run. Earlier changes may remain on the page." };
  }
}

/** Enter submits a multiline composer; IME composition must never submit. */
export function shouldSendOnEnter(key: string, shiftKey: boolean, isComposing: boolean): boolean {
  return key === "Enter" && !shiftKey && !isComposing;
}
