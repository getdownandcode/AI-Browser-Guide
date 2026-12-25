import type { ConfirmBinding, ContentToWorkerMessage, SafetyAction, SensitiveKind } from "./core/messages";
import { isTrustedExtensionSender, validateMessage } from "./core/messages";
import { isConfirmTargetAvailable, isConfirmTargetCurrent } from "./core/confirm";
import { observe, type ObserveResult } from "./core/page-observer";
import { describeConfirmTarget } from "./content-confirm";
import { clearCursor, showCursor } from "./content-cursor";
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
  let confirmation: {
    action: SafetyAction;
    binding: ConfirmBinding;
    target: ReturnType<typeof describeConfirmTarget>;
  } | null = null;
  // Monotonic watermark: older delayed GUIDE messages can never overwrite or clear a newer run.
  let latestRunId = -1;
  let activeRunId: number | null = null;
  // WeakMap keeps marked nodes sticky across show-password toggles without leaking detached nodes.
  const stickySensitive = new WeakMap<Element, SensitiveKind>();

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
      if (result.message.run_id < latestRunId) return false;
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
      const observed = observe(document, {
        snapshotId: result.message.snapshot_id,
        stickySensitive,
      });
      activeSnapshot = observed;
      latestRunId = result.message.run_id;
      observationRunId = latestRunId;
      observationUrl = location.href;
      confirmation = null;
      const pageStateMessage: ContentToWorkerMessage = {
        type: "PAGE_STATE",
        run_id: result.message.run_id,
        page_state: activeSnapshot.pageState,
        redaction_notes: activeSnapshot.redactions,
      };
      sendResponse(pageStateMessage);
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

    if (result.message.type === "CHECK_ACTION_SAFETY") {
      const { run_id, snapshot_id, action } = result.message;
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
          reply.status = target.needsConfirm ? "confirm" : "clear";
          if (target.needsConfirm) reply.target_label = target.targetLabel;
          if (target.needsConfirm && isConfirmTargetAvailable(target)) {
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
      const reply: ContentToWorkerMessage = {
        type: "CONFIRM_TARGET_RESULT",
        run_id,
        valid: Boolean(
          confirmation && run_id === latestRunId && run_id === observationRunId &&
          activeSnapshot?.pageState.snapshot_id === binding.snapshot_id &&
          node?.isConnected && node.ownerDocument === document &&
          isConfirmTargetCurrent(binding, confirmation.binding, confirmation.target,
            describeConfirmTarget(node, confirmation.action), location.href),
        ),
      };
      sendResponse(reply);
    }

    if (result.message.type === "GUIDE") {
      const { run_id, snapshot_id, action, amber_warning } = result.message;
      // Reject stale run_id and stale snapshot_id before mutating the cursor.
      if (
        run_id < latestRunId ||
        !activeSnapshot ||
        activeSnapshot.pageState.snapshot_id !== snapshot_id
      ) {
        return false;
      }
      if (action.element_id === undefined || action.element_id === null) {
        latestRunId = run_id;
        activeRunId = run_id;
        clearCursor();
        return false;
      }
      const target = resolveTarget(action.element_id);
      if (!target) {
        return false;
      }
      latestRunId = run_id;
      activeRunId = run_id;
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
        activeRunId = null;
        confirmation = null;
        clearCursor();
      }
      return false;
    }

    return false;
  });
}
