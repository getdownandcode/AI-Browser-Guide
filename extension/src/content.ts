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
      if (activeSnapshot) {
        for (const id of result.message.sticky_sensitive_ids) {
          const node = activeSnapshot.elementMap.get(id)?.deref();
          if (node && !stickySensitive.has(node)) {
            const priorKind =
              activeSnapshot.pageState.elements.find((item) => item.id === id)
                ?.sensitive ?? "password";
            stickySensitive.set(node, priorKind);
          }
        }
      }
      activeSnapshot = observe(document, {
        snapshotId: result.message.snapshot_id,
        stickySensitive,
      });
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
      if (
        !activeSnapshot ||
        activeSnapshot.pageState.snapshot_id !== snapshot_id ||
        action.element_id === undefined ||
        action.element_id === null
      ) {
        if (action.element_id === null || action.element_id === undefined) {
          clearCursor();
        }
        return false;
      }
      const target = resolveTarget(action.element_id);
      if (!target) {
        return false;
      }
      activeRunId = run_id;
      void showCursor({
        target,
        tone: amber_warning ? "amber" : "guide",
        tooltip: action.reason ?? null,
        isStillValid: () => activeRunId === run_id,
      }).then((moveResult) => {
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
      });
      return true;
    }

    if (result.message.type === "CLEAR_CURSOR") {
      activeRunId = null;
      clearCursor();
      return false;
    }

    return false;
  });
}
