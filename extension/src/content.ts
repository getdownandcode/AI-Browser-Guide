import type { ContentToWorkerMessage } from "./core/messages";
import { isTrustedExtensionSender, validateMessage } from "./core/messages";
import { observe, type ObserveResult } from "./core/page-observer";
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
      activeSnapshot = observe(document, {
        snapshotId: result.message.snapshot_id,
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
      });
      activeSnapshot = observed;
      highlightObservedElements(
        activeSnapshot.pageState.elements,
        activeSnapshot.elementMap,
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

    return false;
  });
}
