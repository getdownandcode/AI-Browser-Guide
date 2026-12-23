import type {
  PingResult,
  RunId,
  WorkerToContentMessage,
  WorkerToPanelMessage,
} from "./core/messages";
import { validateMessage, validateMessageForRun } from "./core/messages";
import { isRestrictedUrl } from "./core/restricted-urls";

// Clicking the toolbar icon opens the React side panel.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error("Failed to set side panel behavior:", error));

/**
 * Check the tab's content script connection. A missing PONG triggers exactly one
 * executeScript injection (for tabs that were already open before install/reload),
 * then a single PING retry.
 */
async function pingTab(tab: chrome.tabs.Tab, runId: RunId): Promise<PingResult> {
  if (tab.id === undefined || isRestrictedUrl(tab.url)) {
    return "unsupported_page";
  }

  const ping: WorkerToContentMessage = { type: "PING", run_id: runId };
  if (await pingContentScript(tab.id, ping)) {
    return "connected";
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    });
  } catch (error) {
    console.warn("Could not inject content script:", error);
    return "injection_failed";
  }

  return (await pingContentScript(tab.id, ping)) ? "connected" : "injection_failed";
}

async function pingContentScript(
  tabId: number,
  ping: WorkerToContentMessage,
): Promise<boolean> {
  try {
    const response: unknown = await chrome.tabs.sendMessage(tabId, ping);
    const result = validateMessageForRun(response, ping.run_id);
    return result.ok && result.message.type === "PONG";
  } catch {
    // No receiver yet (content script missing), or the tab navigated/closed.
    return false;
  }
}

async function handleTestPing(runId: RunId): Promise<PingResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    return "unsupported_page";
  }
  return pingTab(tab, runId);
}

// TEMPORARY (Ticket 03): answers the side panel's "Ping active tab" connection check.
chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  const result = validateMessage(message);
  if (!result.ok || result.message.type !== "TEST_PING_ACTIVE_TAB") {
    return false;
  }

  const { run_id } = result.message;
  void handleTestPing(run_id)
    .catch(() => "injection_failed" as const)
    .then((pingResult) => {
      const reply: WorkerToPanelMessage = {
        type: "TEST_PING_RESULT",
        run_id,
        result: pingResult,
      };
      sendResponse(reply);
    });

  return true;
});
