// Do-mode DOM operations. Every focus, event, read-back and submit is guarded:
// page handlers can change a field's privacy or its form while an action runs.
import type { Action, ErrorCode, SensitiveKind } from "./core/messages";
import { hashPageState, observe } from "./core/page-observer";
import { describeConfirmTarget } from "./content-confirm";
import { isElementOccluded, showCursor } from "./content-cursor";
import { waitForDomQuiet } from "./content-guide";

export interface ActuatorResult {
  success: boolean;
  error: ErrorCode | null;
  state_changed: boolean;
}

export interface ActuatorOptions {
  action: Action;
  target: Element | null;
  value: string | null;
  signal: AbortSignal;
  stickySensitive: WeakMap<Element, SensitiveKind>;
  // Includes current run/snapshot, privacy, frame and one-shot approval checks.
  guard: () => ErrorCode | null;
}

export async function actuate(options: ActuatorOptions): Promise<ActuatorResult> {
  const { action, target, value, signal, stickySensitive, guard } = options;
  const fail = (error: ErrorCode): ActuatorResult => ({ success: false, error, state_changed: false });
  const check = (): ErrorCode | null => signal.aborted ? "stale_snapshot" : guard();
  const guarded = (): void => {
    const error = check();
    if (error) throw error;
  };
  const dispatchChanges = (control: Element): void => {
    for (const type of ["input", "change"]) {
      guarded();
      control.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    }
    guarded();
  };
  let before: string | null = null;
  const scrollOffset = (): string => JSON.stringify([
    window.scrollX, window.scrollY, target?.scrollLeft ?? 0, target?.scrollTop ?? 0,
  ]);
  const pageHash = (): string => hashPageState(observe(document, { stickySensitive }).pageState, window.scrollX, window.scrollY);
  try {
    guarded();
    const viewport = action.action === "scroll" && !target;
    const cursorTarget = target ?? document.documentElement;
    const moved = await showCursor({
      target: cursorTarget, tone: "do", tooltip: action.reason,
      isStillValid: () => !signal.aborted, viewport,
    });
    guarded();
    if (!moved.ok) return fail(moved.error === "cancelled" ? "stale_snapshot" : "not_found");
    if (moved.occluded || (!viewport && isElementOccluded(cursorTarget))) return fail("occluded");
    // Capture after cursor positioning: scrolling into view is not the action.
    before = pageHash();
    const beforeScroll = scrollOffset();
    guarded();
    if (action.action === "click") {
      if (!(target instanceof HTMLElement)) return fail("not_editable");
      HTMLElement.prototype.click.call(target);
    } else if (action.action === "type") {
      if (value === null || !(target instanceof HTMLElement)) return fail("not_editable");
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        if (target.readOnly || (target instanceof HTMLInputElement &&
            /^(checkbox|radio|button|submit|reset|image|file|hidden)$/.test(target.type))) return fail("not_editable");
        target.focus();
        guarded();
        const expected = action.clear_first === false ? target.value + value : value;
        const prototype = target instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
        if (!setter) return fail("not_editable");
        guarded();
        setter.call(target, expected);
        dispatchChanges(target);
        if (target.value !== expected) return fail("value_rejected");
      } else if (target.isContentEditable) {
        target.focus();
        guarded();
        const expected = action.clear_first === false ? (target.textContent ?? "") + value : value;
        const selection = window.getSelection();
        if (!selection) return fail("not_editable");
        const range = document.createRange();
        range.selectNodeContents(target);
        if (action.clear_first === false) range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        guarded();
        if (!document.execCommand("insertText", false, value)) return fail("value_rejected");
        guarded();
        if ((target.textContent ?? "") !== expected) return fail("value_rejected");
      } else return fail("not_editable");
      if (action.press_enter) {
        guarded();
        let submitted = false;
        const noteSubmit = (): void => { submitted = true; };
        const root = target.getRootNode();
        root.addEventListener("submit", noteSubmit, true);
        let allowed: boolean;
        try {
          allowed = target.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", bubbles: true, composed: true, cancelable: true,
          }));
        } finally {
          root.removeEventListener("submit", noteSubmit, true);
        }
        // A custom Enter handler may already have submitted. Never run the
        // synthetic default twice, even if it did not preventDefault().
        if (allowed && !submitted && target instanceof HTMLInputElement) {
          guarded();
          const submission = describeConfirmTarget(target, action);
          guarded();
          if (submission.form instanceof HTMLFormElement) {
            if (submission.activationNode !== target && submission.activationNode instanceof HTMLElement) {
              HTMLElement.prototype.click.call(submission.activationNode);
            } else HTMLFormElement.prototype.requestSubmit.call(submission.form);
          }
        }
      }
    } else if (action.action === "select") {
      if (!(target instanceof HTMLSelectElement) || value === null) return fail("not_editable");
      const label = value.trim().toLowerCase();
      const selected = Array.from(target.options).find((option) => option.label.trim().toLowerCase() === label);
      if (!selected) return fail("no_option");
      if (selected.disabled || selected.parentElement instanceof HTMLOptGroupElement && selected.parentElement.disabled) return fail("disabled");
      target.focus();
      guarded();
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex")?.set;
      if (!setter) return fail("not_editable");
      setter.call(target, selected.index);
      dispatchChanges(target);
      if (!selected.selected || target.selectedIndex !== selected.index) return fail("value_rejected");
    } else if (action.action === "scroll") {
      if (action.direction !== "up" && action.direction !== "down") return fail("not_editable");
      const distance = (target ? target.clientHeight : window.innerHeight) * 0.8 * (action.direction === "up" ? -1 : 1);
      if (target) target.scrollBy({ top: distance, behavior: "instant" });
      else window.scrollBy({ top: distance, behavior: "instant" });
    } else return fail("not_editable");
    if (!await waitForDomQuiet(signal) || signal.aborted) return fail("stale_snapshot");
    // Do not demand the old URL or connected target after a successful click:
    // navigation and removal are legitimate outcomes of the action.
    return { success: true, error: null, state_changed: before !== pageHash() || beforeScroll !== scrollOffset() };
  } catch (error) {
    const known: readonly string[] = ["stale_snapshot", "not_found", "disabled", "not_editable", "value_rejected", "blocked_by_safety", "occluded", "no_option"];
    return fail(typeof error === "string" && known.includes(error) ? error as ErrorCode : "value_rejected");
  }
}
