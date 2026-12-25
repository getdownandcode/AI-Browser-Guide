import type {
  ObserveDebugResult,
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

async function sendToTabWithTimeout<T>(
  tabId: number,
  message: WorkerToContentMessage,
  timeoutResult: T,
  mapResponse: (response: unknown) => T,
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((resolve) => {
    timerId = setTimeout(() => resolve(timeoutResult), PING_TIMEOUT_MS);
  });

  try {
    const request = chrome.tabs
      .sendMessage(tabId, message)
      .then(mapResponse)
      .catch(() => mapResponse(undefined));
    return await Promise.race([request, timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

async function pingContentScript(
  tabId: number,
  ping: WorkerToContentMessage,
): Promise<PingAttempt> {
  return sendToTabWithTimeout<PingAttempt>(tabId, ping, "timeout", (response) => {
    const result = validateMessageForRun(response, ping.run_id);
    return result.ok && result.message.type === "PONG" ? "pong" : "missing";
  });
}

async function handleTestPing(runId: RunId): Promise<PingResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    return "unsupported_page";
  }
  return pingTab(tab, runId);
}

interface ObserveDebugReply {
  result: ObserveDebugResult;
  count: number;
  omitted_count: number;
}

interface ObserveDebugCounts {
  count: number;
  omitted_count: number;
}

let debugObserveSequence = 0;

async function requestTestObserve(
  tabId: number,
  runId: RunId,
): Promise<ObserveDebugCounts | null> {
  debugObserveSequence += 1;
  const observeMessage: WorkerToContentMessage = {
    type: "TEST_OBSERVE",
    run_id: runId,
    snapshot_id: `debug-${runId}-${debugObserveSequence}`,
  };
  return sendToTabWithTimeout<ObserveDebugCounts | null>(
    tabId,
    observeMessage,
    null,
    (response) => {
      const validated = validateMessageForRun(response, runId);
      if (!validated.ok || validated.message.type !== "TEST_OBSERVE_COUNT") {
        return null;
      }
      return {
        count: validated.message.count,
        omitted_count: validated.message.omitted_count,
      };
    },
  );
}

// TEMPORARY (Ticket 04): side-panel debug trigger reads + highlights the active tab.
async function handleTestObserve(runId: RunId): Promise<ObserveDebugReply> {
  const failed = (result: ObserveDebugResult): ObserveDebugReply => ({
    result,
    count: 0,
    omitted_count: 0,
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    return failed("unsupported_page");
  }

  // Reuse the Ticket 03 ping/inject path so already-open tabs get content.js.
  const pingResult = await pingTab(tab, runId);
  if (pingResult !== "connected") {
    return failed(pingResult);
  }

  const counts = await requestTestObserve(tab.id, runId);
  if (!counts) {
    return failed("observe_failed");
  }
  return {
    result: "connected",
    count: counts.count,
    omitted_count: counts.omitted_count,
  };
}

// TEMPORARY (Ticket 03/04): answers the side panel's connection/debug checks.
chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Reject privileged Panel->Worker messages sent from a content script or another extension.
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

  const result = validateMessage(message);
  if (!result.ok) {
    return false;
  }

  if (result.message.type === "TEST_PING_ACTIVE_TAB") {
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
  }

  if (result.message.type === "TEST_OBSERVE_ACTIVE_TAB") {
    const { run_id } = result.message;
    void handleTestObserve(run_id)
      .catch(() => ({
        result: "observe_failed" as const,
        count: 0,
        omitted_count: 0,
      }))
      .then((observeResult) => {
        const reply: WorkerToPanelMessage = {
          type: "TEST_OBSERVE_RESULT",
          run_id,
          result: observeResult.result,
          count: observeResult.count,
          omitted_count: observeResult.omitted_count,
        };
        sendResponse(reply);
      });
    return true;
  }

  return false;
});
