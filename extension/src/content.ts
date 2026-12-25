import type { ContentToWorkerMessage, SensitiveKind } from "./core/messages";
import { isTrustedExtensionSender, validateMessage } from "./core/messages";
import { observe, type ObserveResult } from "./core/page-observer";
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

  // Latest snapshot is replaced wholesale on every OBSERVE/TEST_OBSERVE.
  let activeSnapshot: ObserveResult | null = null;
  // Separate reference so TEST_OBSERVE cannot corrupt OBSERVE's sticky_sensitive_ids lookup.
  let lastObserveSnapshot: ObserveResult | null = null;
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
      if (lastObserveSnapshot && result.message.sticky_sensitive_ids.length > 0) {
        const sensitiveById = new Map<number, SensitiveKind | null>(
          lastObserveSnapshot.pageState.elements.map((item) => [item.id, item.sensitive]),
        );
        for (const id of result.message.sticky_sensitive_ids) {
          const node = lastObserveSnapshot.elementMap.get(id)?.deref();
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
      lastObserveSnapshot = observed;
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
      activeSnapshot = observed;
      highlightObservedElements(
        activeSnapshot.pageState.elements,
        activeSnapshot.elementMap,
        activeSnapshot.triggerMap,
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
        clearCursor();
      }
      return false;
    }

    return false;
  });
}
