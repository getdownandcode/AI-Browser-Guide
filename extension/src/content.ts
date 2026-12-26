import type { Action, ConfirmBinding, ContentToWorkerMessage, ErrorCode, SafetyAction, SensitiveKind } from "./core/messages";
import { isTrustedExtensionSender, validateMessage } from "./core/messages";
import { isConfirmTargetAvailable, isConfirmTargetCurrent } from "./core/confirm";
import { composedParent, observe, readVisibleFrameFlags, type ObserveResult } from "./core/page-observer";
import { describeConfirmTarget } from "./content-confirm";
import { normalizeProfile, resolveProfileValue } from "./core/profile";
import { clearCursor, showCursor } from "./content-cursor";
import { isUnwatchableGuideTarget, waitForDomQuiet, watchGuideSignal } from "./content-guide";
import { actuate } from "./content-actuator";
import { highlightObservedElements } from "./content-highlights";

declare global {
  interface Window {
    __aiBrowserGuideContentLoaded?: boolean;
  }
}

// Double-injection guard: chrome.scripting.executeScript may inject content.js into
// an already-open tab that already has this script. Only register listeners once.
if (!window.__aiBrowserGuideContentLoaded) {
  window.__aiBrowserGuideContentLoaded = true;

  // Debug Observe never replaces the snapshot used by a task.
  let activeSnapshot: ObserveResult | null = null;
  let observationRunId = -1;
  let observationUrl = "";
  type Confirmation = {
    action: SafetyAction;
    binding: ConfirmBinding;
    target: ReturnType<typeof describeConfirmTarget>;
  };
  let confirmation: Confirmation | null = null;
  let guidedAction: Action | null = null;
  let approval: { confirmation: Confirmation; actionKey: string } | null = null;
  let attemptedSnapshot: string | null = null;
  let activeAct: AbortController | null = null;
  const actionKey = (action: Action): string => JSON.stringify([
    action.snapshot_id, action.action, action.element_id ?? null, action.value ?? null,
    action.clear_first ?? true, action.press_enter ?? false, action.direction ?? null,
  ]);
  // Monotonic watermark: older delayed GUIDE messages can never overwrite or clear a newer run.
  let latestRunId = -1;
  let activeRunId: number | null = null;
  let activeObservation: AbortController | null = null;
  let activeSignal: AbortController | null = null;
  const stopGuide = (): void => {
    activeAct?.abort();
    activeAct = null;
    activeSignal?.abort();
    activeSignal = null;
    activeRunId = null;
    clearCursor();
  };
  window.addEventListener("pagehide", () => {
    stopGuide();
    activeObservation?.abort();
  });
  // WeakMap keeps marked nodes sticky across show-password toggles without leaking detached nodes.
  const stickySensitive = new WeakMap<Element, SensitiveKind>();
  // Keep outbound values masked even when a filled field is edited later.
  const profileFilled = new WeakMap<Element, string>();

  const resolveTarget = (elementId: number): Element | null => {
    if (!activeSnapshot) return null;
    const trigger = activeSnapshot.triggerMap.get(elementId)?.deref();
    if (trigger && trigger.isConnected) return trigger;
    const element = activeSnapshot.elementMap.get(elementId)?.deref();
    return element && element.isConnected ? element : null;
  };

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    // Only accept commands from our own service worker/extension context.
    if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
      return false;
    }

    const result = validateMessage(message);
    if (!result.ok) {
      return false;
    }

    if (result.message.type === "PING") {
      const pong: ContentToWorkerMessage = {
        type: "PONG",
        run_id: result.message.run_id,
      };
      sendResponse(pong);
    }

    if (result.message.type === "OBSERVE") {
      const { run_id, snapshot_id } = result.message;
      if (run_id < latestRunId) return false;
      latestRunId = run_id;
      confirmation = null;
      approval = null;
      guidedAction = null;
      attemptedSnapshot = null;
      stopGuide();
      activeObservation?.abort();
      const controller = new AbortController();
      activeObservation = controller;
      if (activeSnapshot && result.message.sticky_sensitive_ids.length > 0) {
        const sensitiveById = new Map<number, SensitiveKind | null>(
          activeSnapshot.pageState.elements.map((item) => [item.id, item.sensitive]),
        );
        for (const id of result.message.sticky_sensitive_ids) {
          const node = activeSnapshot.elementMap.get(id)?.deref();
          if (node && !stickySensitive.has(node)) {
            stickySensitive.set(node, sensitiveById.get(id) ?? "password");
          }
        }
      }
      void waitForDomQuiet(controller.signal).then((settled) => {
        if (!settled || controller.signal.aborted || run_id !== latestRunId) {
          sendResponse(undefined);
          return;
        }
        activeSnapshot = observe(document, { snapshotId: snapshot_id, stickySensitive });
        for (const item of activeSnapshot.pageState.elements) {
          const node = activeSnapshot.elementMap.get(item.id)?.deref();
          const placeholder = node ? profileFilled.get(node) : undefined;
          if (placeholder && item.sensitive === null) item.value = placeholder;
        }
        observationRunId = run_id;
        observationUrl = location.href;
        const pageStateMessage: ContentToWorkerMessage = {
          type: "PAGE_STATE",
          run_id,
          page_state: activeSnapshot.pageState,
          redaction_notes: activeSnapshot.redactions,
        };
        sendResponse(pageStateMessage);
      }).catch(() => sendResponse(undefined)).finally(() => {
        if (activeObservation === controller) activeObservation = null;
      });
      return true;
    }

    if (result.message.type === "TEST_OBSERVE") {
      const observed = observe(document, {
        snapshotId: result.message.snapshot_id,
        stickySensitive,
      });
      highlightObservedElements(
        observed.pageState.elements,
        observed.elementMap,
        observed.triggerMap,
      );
      // Debug replies stay count-only; the full PageState contract is for OBSERVE.
      const countMessage: ContentToWorkerMessage = {
        type: "TEST_OBSERVE_COUNT",
        run_id: result.message.run_id,
        count: observed.pageState.elements.length,
        omitted_count: observed.pageState.omitted_count,
      };
      sendResponse(countMessage);
    }

    if (result.message.type === "CHECK_ACTION_SAFETY" || result.message.type === "CHECK_PROFILE_TARGET") {
      const profileCheck = result.message.type === "CHECK_PROFILE_TARGET";
      const { run_id, snapshot_id, action } = result.message;
      approval = null;
      const reply: Extract<ContentToWorkerMessage, { type: "ACTION_SAFETY_RESULT" }> = {
        type: "ACTION_SAFETY_RESULT", run_id, snapshot_id, status: "stale", binding: null, target_label: null,
      };
      const id = action.element_id;
      if (
        run_id === latestRunId && run_id === observationRunId && observationUrl === location.href &&
        activeSnapshot?.pageState.snapshot_id === snapshot_id && id != null
      ) {
        const node = activeSnapshot.elementMap.get(id)?.deref();
        if (node?.isConnected && node.ownerDocument === document) {
          const target = describeConfirmTarget(node, action);
          confirmation = null;
          // Even SAFE-labelled GET forms and implicit Enter can submit a CAPTCHA.
          // No approval binding is issued for a manual-only action.
          const frames = readVisibleFrameFlags(document);
          if (frames.has_payment_frame || (frames.has_captcha && (target.form || target.needsConfirm)) ||
              isUnwatchableGuideTarget(node, stickySensitive)) {
            sendResponse(reply);
            return false;
          }
          const needsBinding = profileCheck || target.needsConfirm;
          reply.status = needsBinding ? "confirm" : "clear";
          if (target.needsConfirm) reply.target_label = target.targetLabel;
          if (needsBinding && isConfirmTargetAvailable(target)) {
            const binding = { run_id, snapshot_id, element_id: id, url: observationUrl, fingerprint: target.fingerprint };
            confirmation = { action, binding, target };
            reply.binding = binding;
          }
        }
      }
      sendResponse(reply);
    }

    if (result.message.type === "CHECK_CONFIRM_TARGET") {
      const { run_id, binding } = result.message;
      const node = activeSnapshot?.elementMap.get(binding.element_id)?.deref();
      const frames = readVisibleFrameFlags(document);
      const liveTarget = node && confirmation ? describeConfirmTarget(node, confirmation.action) : null;
      const reply: ContentToWorkerMessage = {
        type: "CONFIRM_TARGET_RESULT",
        run_id,
        valid: Boolean(
          confirmation && liveTarget && !frames.has_payment_frame &&
          !frames.has_captcha &&
          run_id === latestRunId && run_id === observationRunId &&
          activeSnapshot?.pageState.snapshot_id === binding.snapshot_id &&
          node?.isConnected && node.ownerDocument === document &&
          !isUnwatchableGuideTarget(node, stickySensitive) &&
          isConfirmTargetCurrent(binding, confirmation.binding, confirmation.target,
            liveTarget, location.href),
        ),
      };
      approval = reply.valid && confirmation && guidedAction &&
        guidedAction.action === confirmation.action.action &&
        guidedAction.element_id === confirmation.action.element_id &&
        Boolean(guidedAction.press_enter) === Boolean(confirmation.action.press_enter)
        ? { confirmation, actionKey: actionKey(guidedAction) } : null;
      sendResponse(reply);
    }

    if (result.message.type === "ACT") {
      const { run_id, snapshot_id, action, resolved_value } = result.message;
      const approved = approval;
      approval = null; // Every execution attempt consumes approval, even if stale.
      const snapshot = activeSnapshot;
      const node = action.element_id == null ? null : snapshot?.elementMap.get(action.element_id)?.deref() ?? null;
      const listed = snapshot?.pageState.elements.find((item) => item.id === action.element_id);
      const key = `${run_id}:${snapshot_id}`;
      const reply = (outcome: { success: boolean; error: ErrorCode | null; state_changed: boolean }): void =>
        sendResponse({ type: "ACTION_RESULT", run_id, ...outcome, target_label: listed?.label ?? null });
      const current = (): boolean => run_id === latestRunId && run_id === observationRunId &&
        activeSnapshot === snapshot && snapshot?.pageState.snapshot_id === snapshot_id &&
        action.snapshot_id === snapshot_id && location.href === observationUrl;
      if (!current() || attemptedSnapshot === key) {
        reply({ success: false, error: "stale_snapshot", state_changed: false });
        return false;
      }
      attemptedSnapshot = key;
      stopGuide();
      const controller = new AbortController();
      activeAct = controller;
      const original = node ? describeConfirmTarget(node, action) : null;
      const profileAction = (action.action === "type" || action.action === "select") &&
        /\{\{\s*profile\./.test(action.value ?? "");
      let profileValueValidated = false;
      const privateNode = (target: Element): boolean => {
        if (isUnwatchableGuideTarget(target, stickySensitive)) return true;
        // Labels can activate a control that is absent from the observed map.
        for (let ancestor: Element | null = target; ancestor; ancestor = composedParent(ancestor)) {
          if (ancestor instanceof HTMLLabelElement && ancestor.control &&
              isUnwatchableGuideTarget(ancestor.control, stickySensitive)) return true;
        }
        return false;
      };
      const guard = (): ErrorCode | null => {
        if (!current() || controller.signal.aborted || document.hidden) return "stale_snapshot";
        const frames = readVisibleFrameFlags(document);
        if (frames.has_payment_frame) return "blocked_by_safety";
        if (action.action === "type" || action.action === "select") {
          if (profileAction ? !profileValueValidated : resolved_value !== (action.value ?? null)) return "blocked_by_safety";
        }
        if (!node) return action.action === "scroll" && action.element_id == null ? null : "not_found";
        if (!node.isConnected || node.ownerDocument !== document) return "not_found";
        if (listed?.sensitive != null || listed?.input_type === "file" || snapshot?.triggerMap.has(action.element_id!) ||
            privateNode(node)) return "blocked_by_safety";
        // An outer editor must not select or read nested fields, even safe ones.
        if (action.action === "type" && node instanceof HTMLElement && node.isContentEditable &&
            node.querySelector("input,textarea,select,button,a[href],[contenteditable],[role='textbox'],[role='combobox']")) return "blocked_by_safety";
        const live = describeConfirmTarget(node, action);
        if (live.activationNode !== node && privateNode(live.activationNode)) return "blocked_by_safety";
        if (!live.enabled) return "disabled";
        if (!live.visible) return "not_found";
        if (frames.has_captcha && (live.form || live.needsConfirm)) return "blocked_by_safety";
        if (approved) {
          if (approved.actionKey !== actionKey(action) ||
              !isConfirmTargetCurrent(approved.confirmation.binding, approved.confirmation.binding,
                approved.confirmation.target, live, location.href)) return "blocked_by_safety";
        } else if (confirmation || live.needsConfirm) return "blocked_by_safety";
        if (original && (live.fingerprint !== original.fingerprint || live.form !== original.form ||
            live.activationNode !== original.activationNode)) return "stale_snapshot";
        return null;
      };
      const execute = async (): Promise<void> => {
        if (profileAction) {
          // The worker owns session approvals. Independently verify the locally
          // resolved value here before any cursor, focus, or DOM operation.
          try {
            const stored = await chrome.storage.local.get("profile");
            if (!current() || controller.signal.aborted) {
              reply({ success: false, error: "stale_snapshot", state_changed: false });
              return;
            }
            const resolved = resolveProfileValue(action.value!, normalizeProfile(stored.profile));
            profileValueValidated = Boolean(resolved && resolved.keys.length > 0 &&
              resolved.value === resolved_value && new URL(observationUrl).origin === location.origin);
          } catch {
            profileValueValidated = false;
          }
          if (!profileValueValidated) {
            reply({ success: false, error: "blocked_by_safety", state_changed: false });
            return;
          }
        }
        const outcome = await actuate({ action, target: node, value: resolved_value, signal: controller.signal, stickySensitive, guard });
        if (outcome.success && profileAction && node) profileFilled.set(node, action.value!);
        reply(outcome);
      };
      void execute().catch(() => reply({ success: false, error: "value_rejected", state_changed: false }))
        .finally(() => { if (activeAct === controller) activeAct = null; });
      return true;
    }

    if (result.message.type === "GUIDE") {
      const { run_id, snapshot_id, action, amber_warning } = result.message;
      if (
        run_id !== latestRunId || run_id !== observationRunId || activeRunId === run_id ||
        !activeSnapshot || action.snapshot_id !== snapshot_id ||
        activeSnapshot.pageState.snapshot_id !== snapshot_id
      ) {
        return false;
      }

      guidedAction = action;
      const id = action.element_id;
      const target = id == null ? null : resolveTarget(id);
      const listed = activeSnapshot.pageState.elements.find((element) => element.id === id);
      const report = (event: "acted" | "url_changed"): void => {
        const message: ContentToWorkerMessage = { type: "GUIDE_EVENT", run_id, snapshot_id, event };
        void chrome.runtime.sendMessage(message).catch(() => {});
      };
      activeRunId = run_id;
      const protectedTarget = listed?.sensitive != null || listed?.input_type === "file" ||
        (target !== null && isUnwatchableGuideTarget(target, stickySensitive));
      const blockedSubmit = activeSnapshot.pageState.has_captcha && amber_warning;
      if (!protectedTarget && !blockedSubmit && observationUrl !== location.href) {
        report("url_changed");
        return false;
      }
      if (!protectedTarget && !blockedSubmit) {
        activeSignal = watchGuideSignal(target, action.action, observationUrl, stickySensitive, report);
      }
      if (!target || observationUrl !== location.href) return false;

      void showCursor({
        target,
        tone: amber_warning ? "amber" : "guide",
        tooltip: action.reason ?? null,
        isStillValid: () => activeRunId === run_id,
      })
        .then((moveResult) => {
          if (moveResult.ok && moveResult.occluded) {
            const occludedEvent: ContentToWorkerMessage = {
              type: "GUIDE_EVENT",
              run_id,
              event: "occluded",
              snapshot_id,
            };
            sendResponse(occludedEvent);
          } else {
            sendResponse(undefined);
          }
        })
        .catch(() => {
          sendResponse(undefined);
        });
      return true;
    }

    if (result.message.type === "CLEAR_CURSOR") {
      if (result.message.run_id >= latestRunId) {
        latestRunId = result.message.run_id;
        observationRunId = -1;
        confirmation = null;
        approval = null;
        guidedAction = null;
        activeObservation?.abort();
        stopGuide();
      }
      return false;
    }

    return false;
  });
}
