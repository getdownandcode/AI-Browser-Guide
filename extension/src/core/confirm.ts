import type { ConfirmBinding } from "./messages.ts";

export const COMMIT = /\b(pay|buy|purchase|place order|checkout|submit|apply|confirm|delete|remove|send|post|publish|register|sign up|unsubscribe|cancel (order|booking|subscription)|book (now|tickets?)|(send|get|resend|request) otp)\b/;
export const SAFE = /^(search( flights| buses| trains)?|find|next|back|apply filters?)$/;

export function requiresConfirm(label: string, postsForm: boolean, isButton: boolean): boolean {
  const normalized = label.replace(/\s+/g, " ").trim().toLowerCase();
  return !SAFE.test(normalized) && (COMMIT.test(normalized) || postsForm || (isButton && !normalized));
}

export const IMPLICIT_ENTER_TYPES: ReadonlySet<string> = new Set([
  "text", "search", "tel", "url", "email", "password", "date", "month", "week",
  "time", "datetime-local", "number",
]);

// HTML's Auto button state is not a submitter when used as a command or select face.
export function isSubmitControl(
  tag: string, type: string, hasCommand = false, insideSelect = false,
): boolean {
  if (tag === "input") return type === "submit" || type === "image";
  if (tag !== "button") return false;
  return type === "submit" ||
    (type !== "button" && type !== "reset" && !hasCommand && !insideSelect);
}

export interface FormControl<T> {
  node: T;
  submit: boolean;
  blocksImplicitSubmit: boolean;
  disabled: boolean;
}

// Only controls whose native form owner matches, in tree order. A disabled
// default button suppresses Enter; it does not promote the next button.
export function implicitSubmission<T>(
  controls: readonly FormControl<T>[], input: T,
): { kind: "button"; node: T } | { kind: "form" | "none" } {
  const firstSubmit = controls.find((control) => control.submit);
  if (firstSubmit) return firstSubmit.disabled ? { kind: "none" } : { kind: "button", node: firstSubmit.node };
  const blockers = controls.filter((control) => control.blocksImplicitSubmit);
  return blockers.length === 1 && blockers[0].node === input ? { kind: "form" } : { kind: "none" };
}

export interface ConfirmTarget<T> {
  node: T;
  activationNode: T;
  form: T | null;
  connected: boolean;
  visible: boolean;
  enabled: boolean;
  fingerprint: string;
}

export function confirmFingerprint(fields: Readonly<{
  tag: string; type: string; label: string; formaction: string; method: string;
}>, submitter: string | null = null): string {
  // Include effective HTTP method as well: changes to formmethod/method alter the action.
  return JSON.stringify([fields.tag, fields.type, fields.label, fields.formaction, fields.method, submitter]);
}

export function sameConfirmBinding(a: ConfirmBinding, b: ConfirmBinding): boolean {
  return a.run_id === b.run_id && a.snapshot_id === b.snapshot_id &&
    a.element_id === b.element_id && a.url === b.url && a.fingerprint === b.fingerprint;
}

export interface ConfirmFocusScope {
  binding: ConfirmBinding;
  tabId: number;
  windowId: number;
  lost: boolean;
}

export type ConfirmFocusObservation =
  | { type: "tab"; tabId: number; windowId: number }
  | { type: "window"; windowId: number };

/** Focus loss is latched: a quick return must never revive the old approval. */
export function noteConfirmFocus(
  scope: ConfirmFocusScope, observation: ConfirmFocusObservation,
): ConfirmFocusScope {
  const left = observation.type === "window"
    ? observation.windowId !== scope.windowId
    : observation.windowId === scope.windowId
      ? observation.tabId !== scope.tabId
      : observation.tabId === scope.tabId;
  return !scope.lost && left ? { ...scope, lost: true } : scope;
}

export function confirmFocusIsCurrent(
  scope: ConfirmFocusScope | null, binding: ConfirmBinding,
): boolean {
  return scope !== null && !scope.lost && sameConfirmBinding(scope.binding, binding);
}

export function isConfirmTargetAvailable<T>(target: ConfirmTarget<T>): boolean {
  return target.connected && target.visible && target.enabled;
}

export function isConfirmTargetCurrent<T>(
  requested: ConfirmBinding,
  captured: ConfirmBinding,
  original: ConfirmTarget<T>,
  live: ConfirmTarget<T>,
  liveUrl: string,
): boolean {
  return sameConfirmBinding(requested, captured) && requested.url === liveUrl &&
    live.node === original.node && live.activationNode === original.activationNode && live.form === original.form &&
    isConfirmTargetAvailable(live) && live.fingerprint === requested.fingerprint;
}

type ConfirmCheckOutcome = "valid" | "stale" | "inactive" | "tab_closed" | "cancelled";

/** Worker-side guard around the asynchronous live check. No Chrome dependency. */
export async function verifyFocusedConfirm(
  binding: ConfirmBinding,
  current: () => boolean,
  readTab: () => Promise<{ active: boolean; url?: string; pendingUrl?: string; status?: string } | null>,
  checkTarget: () => Promise<boolean>,
): Promise<ConfirmCheckOutcome> {
  if (!current()) return "cancelled";
  const before = await readTab();
  if (!current()) return "cancelled";
  if (!before) return "tab_closed";
  if (!before.active) return "inactive";
  if (before.url !== binding.url || before.pendingUrl || before.status === "loading") return "stale";

  const valid = await checkTarget();
  if (!current()) return "cancelled";

  // The browser may have changed tabs or navigated while awaiting the script.
  const after = await readTab();
  if (!current()) return "cancelled";
  if (!after) return "tab_closed";
  if (!after.active) return "inactive";
  return valid && after.url === binding.url && !after.pendingUrl && after.status !== "loading"
    ? "valid" : "stale";
}
