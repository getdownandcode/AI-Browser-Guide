import type {
  ContentToWorkerMessage,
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

interface ObserveDebugReply {
  result: ObserveDebugResult;
  count: number;
  omitted_count: number;
}

let debugObserveSequence = 0;

async function requestTestObserve(
  tabId: number,
  runId: RunId,
): Promise<ContentToWorkerMessage | null> {
  debugObserveSequence += 1;
  const observeMessage: WorkerToContentMessage = {
    type: "TEST_OBSERVE",
    run_id: runId,
    snapshot_id: `debug-${runId}-${debugObserveSequence}`,
  };
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timerId = setTimeout(() => resolve(null), PING_TIMEOUT_MS);
  });

  try {
    const request = chrome.tabs
      .sendMessage(tabId, observeMessage)
      .then((response: unknown): ContentToWorkerMessage | null => {
        const validated = validateMessageForRun(response, runId);
        if (!validated.ok || validated.message.type !== "PAGE_STATE") {
          return null;
        }
        return validated.message;
      })
      .catch((): null => null);
    const response = await Promise.race([request, timeoutPromise]);
    return response;
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

// TEMPORARY (Ticket 04): side-panel debug trigger reads + highlights the active tab.
async function handleTestObserve(runId: RunId): Promise<ObserveDebugReply> {
  const failed = (result: ObserveDebugResult): ObserveDebugReply => ({
    result,
    count: 0,
    omitted_count: 0,
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined || isRestrictedUrl(tab.url)) {
    return failed("unsupported_page");
  }

  // Reuse the Ticket 03 ping/inject path so already-open tabs get content.js.
  const pingResult = await pingTab(tab, runId);
  if (pingResult !== "connected") {
    return failed(pingResult);
  }

  try {
    const freshTab = await chrome.tabs.get(tab.id);
    if (isRestrictedUrl(freshTab.url)) {
      return failed("unsupported_page");
    }
  } catch {
    return failed("unsupported_page");
  }

  const response = await requestTestObserve(tab.id, runId);
  if (!response || response.type !== "PAGE_STATE") {
    return failed("observe_failed");
  }
  return {
    result: "connected",
    count: response.page_state.elements.length,
    omitted_count: response.page_state.omitted_count,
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
