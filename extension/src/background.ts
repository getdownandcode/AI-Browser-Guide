import type {
  PingResult,
  RunId,
  WorkerToContentMessage,
  WorkerToPanelMessage,
} from "./core/messages";
import {
  isTrustedExtensionSender,
  validateMessage,
  validateMessageForRun,
} from "./core/messages";
import { isRestrictedUrl } from "./core/restricted-urls";

// Match docs/edges.md silence threshold so a native alert/confirm cannot hang forever.
const PING_TIMEOUT_MS = 10_000;

type PingAttempt = "pong" | "missing" | "timeout";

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
  const firstAttempt = await pingContentScript(tab.id, ping);
  if (firstAttempt === "pong") {
    return "connected";
  }
  if (firstAttempt === "timeout") {
    return "injection_failed";
  }

  // Re-check the tab URL before injecting in case it navigated to a restricted page mid-flight.
  try {
    const freshTab = await chrome.tabs.get(tab.id);
    if (isRestrictedUrl(freshTab.url)) {
      return "unsupported_page";
    }
  } catch {
    return "unsupported_page";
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

  return (await pingContentScript(tab.id, ping)) === "pong" ? "connected" : "injection_failed";
}

async function pingContentScript(
  tabId: number,
  ping: WorkerToContentMessage,
): Promise<PingAttempt> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timerId = setTimeout(() => resolve("timeout"), PING_TIMEOUT_MS);
  });

  try {
    const attempt = chrome.tabs
      .sendMessage(tabId, ping)
      .then((response: unknown): PingAttempt => {
        const result = validateMessageForRun(response, ping.run_id);
        return result.ok && result.message.type === "PONG" ? "pong" : "missing";
      })
      .catch((): PingAttempt => "missing");

    return await Promise.race([attempt, timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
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
chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Reject privileged Panel->Worker messages sent from a content script or another extension.
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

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
