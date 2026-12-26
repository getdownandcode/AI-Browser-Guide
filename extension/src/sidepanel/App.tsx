import { useEffect, useRef, useState } from "react";
import { MeadowRiseBackdrop } from "../components/ui/meadow-rise-backdrop";
import { ProfileEditor } from "./ProfileEditor";
import type {
  ConfirmBinding,
  ConfirmDecision,
  Mode,
  ObserveDebugResult,
  PanelToWorkerMessage,
  PingResult,
  TaskStatus,
  WorkerToPanelMessage,
} from "../core/messages";
import {
  MAX_TEXT_LENGTH,
  isTrustedExtensionSender,
  validateMessage,
  validateMessageForRun,
} from "../core/messages";

type PanelPingStatus = PingResult | "worker_error";
type PanelObserveStatus = ObserveDebugResult | "worker_error";

interface ObserveOutcome {
  result: PanelObserveStatus;
  count: number;
  omitted_count: number;
}

interface TaskSnapshot {
  run_id: number;
  status: TaskStatus;
  reason: Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>["reason"];
  guide_warning: boolean;
  message: string | null;
  pending_confirm: ConfirmBinding | null;
  ui_log: string[];
  last_error: string | null;
}

const INITIAL_TASK: TaskSnapshot = {
  run_id: 0,
  status: "idle",
  reason: null,
  guide_warning: false,
  message: null,
  pending_confirm: null,
  ui_log: [],
  last_error: null,
};

function toTaskSnapshot(
  msg: Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>,
): TaskSnapshot {
  return {
    run_id: msg.run_id,
    status: msg.status,
    reason: msg.reason,
    guide_warning: msg.reason === "guide_action" && msg.amber_warning,
    message: msg.message,
    pending_confirm: msg.pending_confirm,
    ui_log: msg.ui_log,
    last_error: msg.last_error,
  };
}

const MODES: ReadonlyArray<{ value: Mode; label: string }> = [
  { value: "guide", label: "Guide" },
  { value: "do", label: "Do" },
];

const MODE_DESCRIPTIONS: Record<Mode, string> = {
  guide: "Points at each step.",
  do: "Acts on the page for you.",
};

const PING_RESULT_HINTS: Record<PanelPingStatus, string> = {
  connected: "",
  unsupported_page: "",
  injection_failed: " — reload this tab and try again.",
  worker_error: " — reload the extension and try again.",
};

const OBSERVE_RESULT_HINTS: Record<Exclude<PanelObserveStatus, "connected">, string> = {
  unsupported_page: " — open a normal http(s) page first.",
  injection_failed: " — reload this tab and try again.",
  observe_failed: " — reload this tab and try again.",
  worker_error: " — reload the extension and try again.",
};

let panelRunSequence = 0;

function nextRunId(): number {
  panelRunSequence += 1;
  return panelRunSequence;
}

async function sendPanelMessage<R extends WorkerToPanelMessage["type"]>(
  request: PanelToWorkerMessage,
  responseType: R,
): Promise<Extract<WorkerToPanelMessage, { type: R }> | null> {
  try {
    const response: unknown = await chrome.runtime.sendMessage(request);
    const result = validateMessageForRun(response, request.run_id);
    if (result.ok && result.message.type === responseType) {
      return result.message as Extract<WorkerToPanelMessage, { type: R }>;
    }
    return null;
  } catch (error) {
    console.error(`${request.type} request failed:`, error);
    return null;
  }
}

async function sendTaskCommand(
  request: PanelToWorkerMessage,
): Promise<Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }> | null> {
  try {
    // The service worker owns and advances task run_id, so validate shape rather than echoing request.run_id.
    const response: unknown = await chrome.runtime.sendMessage(request);
    const result = validateMessage(response);
    if (result.ok && result.message.type === "STATE_UPDATED") {
      return result.message;
    }
    return null;
  } catch (error) {
    console.error(`${request.type} request failed:`, error);
    return null;
  }
}

/**
 * Side panel shell. Holds local form state until the task controller is wired
 * in later tickets. The connection check is temporary for Ticket 03.
 */
export function App() {
  const skyRef = useRef<HTMLElement | null>(null);
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<Mode>("guide");
  const [pingResult, setPingResult] = useState<PanelPingStatus | null>(null);
  const [pinging, setPinging] = useState(false);
  const [observeOutcome, setObserveOutcome] = useState<ObserveOutcome | null>(null);
  const [observing, setObserving] = useState(false);
  const [taskState, setTaskState] = useState<TaskSnapshot>(INITIAL_TASK);
  const [starting, setStarting] = useState(false);
  const [confirmingRun, setConfirmingRun] = useState<number | null>(null);
  const [replyText, setReplyText] = useState("");

  const applyStateUpdate = (
    msg: Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>,
  ) => {
    setTaskState((prev) => (msg.run_id >= prev.run_id ? toTaskSnapshot(msg) : prev));
  };

  useEffect(() => setReplyText(""), [taskState.run_id, taskState.reason]);

  useEffect(() => {
    const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
      if (!isTrustedExtensionSender(sender, chrome.runtime.id)) return;
      const validated = validateMessage(message);
      if (validated.ok && validated.message.type === "STATE_UPDATED") {
        applyStateUpdate(validated.message);
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    void sendTaskCommand({ type: "GET_STATE", run_id: 0 }).then((saved) => {
      if (saved) applyStateUpdate(saved);
    });
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, []);

  const isActive =
    taskState.status === "running" ||
    taskState.status === "waiting_user" ||
    taskState.status === "paused";
  const waitingForUser = taskState.status === "waiting_user";
  const isSafetyStop = waitingForUser && taskState.reason === "safety";
  const isAmberWarning = waitingForUser && taskState.guide_warning;
  const panelTone = isSafetyStop ? "amber-safety" : isAmberWarning ? "amber-warning" : mode;

  // Reopening the panel must reflect the worker's active mode, including paused tasks.
  useEffect(() => {
    if (!isActive) return;
    let live = true;
    const restore = (state: unknown) => {
      if (!live || !state || typeof state !== "object" || !("mode" in state)) return;
      if (state.mode === "guide" || state.mode === "do") setMode(state.mode);
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>) =>
      restore(changes.task_session_state?.newValue);
    chrome.storage.session.onChanged.addListener(changed);
    void chrome.storage.session.get("task_session_state").then((data) => restore(data.task_session_state));
    return () => {
      live = false;
      chrome.storage.session.onChanged.removeListener(changed);
    };
  }, [isActive]);

  async function sendControl(
    message: Extract<PanelToWorkerMessage, { type: "PAUSE" | "RESUME" | "STOP" | "CONTINUE" | "USER_REPLY" }>,
  ) {
    const response = await sendTaskCommand(message);
    if (response) applyStateUpdate(response);
  }

  async function confirmTarget(decision: ConfirmDecision) {
    const runId = taskState.run_id;
    if (!taskState.pending_confirm || confirmingRun === runId) return;
    setConfirmingRun(runId);
    try {
      const response = await sendTaskCommand({ type: "CONFIRM", run_id: runId, decision });
      if (response) applyStateUpdate(response);
    } finally {
      setConfirmingRun((running) => running === runId ? null : running);
    }
  }

  function changeMode(nextMode: Mode) {
    setMode(nextMode);
    if (isActive) {
      void sendTaskCommand({
        type: "SET_MODE",
        run_id: taskState.run_id,
        mode: nextMode,
      }).then((updated) => {
        if (updated) applyStateUpdate(updated);
      });
    }
  }

  async function startTask() {
    const trimmed = goal.trim();
    if (!trimmed) return;
    setStarting(true);
    try {
      const response = await sendTaskCommand({
        type: "START_TASK",
        run_id: taskState.run_id,
        goal: trimmed,
        mode,
      });
      if (response) {
        applyStateUpdate(response);
      } else {
        setTaskState((prev) => ({
          ...prev,
          status: "failed",
          message: "Could not reach extension service worker.",
          ui_log: ["Could not reach extension service worker."],
          last_error: "worker_error",
        }));
      }
    } finally {
      setStarting(false);
    }
  }

  async function pingActiveTab() {
    setPinging(true);
    try {
      const response = await sendPanelMessage(
        { type: "TEST_PING_ACTIVE_TAB", run_id: nextRunId() },
        "TEST_PING_RESULT",
      );
      setPingResult(response ? response.result : "worker_error");
    } finally {
      setPinging(false);
    }
  }

  async function debugReadPage() {
    setObserving(true);
    try {
      const response = await sendPanelMessage(
        { type: "TEST_OBSERVE_ACTIVE_TAB", run_id: nextRunId() },
        "TEST_OBSERVE_RESULT",
      );
      if (response) {
        const { result: status, count, omitted_count } = response;
        setObserveOutcome({ result: status, count, omitted_count });
        if (status === "connected") {
          console.log(
            `[AI Browser Guide] Debug observe: ${count} listed elements (${omitted_count} omitted).`,
          );
        } else {
          console.warn(`[AI Browser Guide] Debug observe failed: ${status}`);
        }
      } else {
        setObserveOutcome({ result: "worker_error", count: 0, omitted_count: 0 });
      }
    } finally {
      setObserving(false);
    }
  }

  return (
    <main className="panel">
      <MeadowRiseBackdrop horizonRef={skyRef} />

      <section ref={skyRef} className="sky-zone">
        <h1 className="prompt-heading">
          <span className="prompt-heading__line">What should</span>{" "}
          <span className="prompt-heading__line">I do?</span>
        </h1>
        <label className="sr-only" htmlFor="goal">
          Goal
        </label>
        <textarea
          id="goal"
          className="goal-input"
          rows={3}
          maxLength={MAX_TEXT_LENGTH}
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
          placeholder="e.g. Fill this application form with my details"
        />
      </section>

      <section className="forest-zone">
        <div className="mode-block" data-mode={mode}>
          <div className="mode-actions">
            <div className="segmented" role="group" aria-label="Mode">
              {MODES.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={mode === option.value ? "segment active" : "segment"}
                  aria-pressed={mode === option.value}
                  onClick={() => changeMode(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="task-buttons">
              {taskState.status === "paused" && (
                <button
                  type="button"
                  className="control-button"
                  onClick={() => void sendControl({ type: "RESUME", run_id: taskState.run_id })}
                >
                  Resume
                </button>
              )}
              {(taskState.status === "running" || taskState.status === "waiting_user") && (
                <button
                  type="button"
                  className="control-button"
                  onClick={() => void sendControl({ type: "PAUSE", run_id: taskState.run_id })}
                >
                  Pause
                </button>
              )}
              {isActive ? (
                <button
                  type="button"
                  className="control-button"
                  onClick={() => void sendControl({ type: "STOP", run_id: taskState.run_id })}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="start-button"
                  onClick={() => void startTask()}
                  disabled={starting || !goal.trim()}
                >
                  {starting ? "Starting…" : "Start"}
                </button>
              )}
            </div>
          </div>
          <p className="mode-description" aria-live="polite">
            {MODE_DESCRIPTIONS[mode]}
          </p>
          {(taskState.ui_log.length > 0 || taskState.message) && (
            <div
              className="step-log"
              aria-live={isSafetyStop ? "assertive" : "polite"}
              data-status={taskState.status}
              data-tone={panelTone}
            >
              {taskState.ui_log.map((entry, index) => (
                <p key={`${index}-${entry}`} className="step-log__entry">
                  {entry}
                </p>
              ))}
              {taskState.message && (
                <div className={isSafetyStop || isAmberWarning ? "step-log__notice" : undefined}>
                  {(isSafetyStop || isAmberWarning) && (
                    <span className="step-log__notice-label">
                      {isSafetyStop ? "Blocked for safety" : "Warning"}
                    </span>
                  )}
                  <p className="step-log__entry">{taskState.message}</p>
                </div>
              )}
                {waitingForUser && !taskState.pending_confirm && (
                  <div className="reply-block">
                    {taskState.reason === "question" && (
                      <textarea
                        className="reply-input"
                        aria-label="Your reply"
                        rows={2}
                        maxLength={MAX_TEXT_LENGTH}
                        value={replyText}
                        onChange={(event) => setReplyText(event.target.value)}
                        placeholder="Type your reply…"
                      />
                    )}
                    <div className="task-buttons">
                      {taskState.reason === "question" && (
                        <button
                          type="button"
                          className="control-button"
                          onClick={() => void sendControl({
                            type: "USER_REPLY", run_id: taskState.run_id, text: replyText.trim(),
                          })}
                          disabled={!replyText.trim()}
                        >
                          Reply
                        </button>
                      )}
                      <button
                        type="button"
                        className="control-button"
                        onClick={() => void sendControl({ type: "CONTINUE", run_id: taskState.run_id })}
                      >
                        Continue
                      </button>
                    </div>
                  </div>
                )}
                {taskState.pending_confirm && (
                  <div
                    className="task-buttons"
                    role="group"
                    aria-label="Confirm this action"
                  >
                    <button
                      type="button"
                      className="control-button"
                      onClick={() => void confirmTarget("approve")}
                      disabled={confirmingRun === taskState.run_id}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="control-button"
                      onClick={() => void confirmTarget("reject")}
                      disabled={confirmingRun === taskState.run_id}
                    >
                      Reject
                    </button>
                  </div>
                )}
              {taskState.last_error && (
                <p className="step-log__error">{taskState.last_error}</p>
              )}
            </div>
          )}
        </div>

        <ProfileEditor />

        <div className="utility">
          <div className="utility-rule" aria-hidden="true" />
          <div className="utility-row">
            <button
              type="button"
              className="ping-button"
              onClick={() => void pingActiveTab()}
              disabled={pinging}
            >
              {pinging ? "Pinging…" : "Ping active tab"}
            </button>
            <span
              className="ping-result"
              aria-live="polite"
              data-result={pingResult ?? undefined}
            >
              {pingResult && (
                <>
                  <code>{pingResult}</code>
                  {PING_RESULT_HINTS[pingResult]}
                </>
              )}
            </span>
          </div>
          {/* TEMPORARY (Ticket 04): debug page-observer trigger; replaced by the live task loop. */}
          <div className="utility-row">
            <button
              type="button"
              className="ping-button"
              onClick={() => void debugReadPage()}
              disabled={observing}
              title="Read visible elements and highlight them on the active page"
            >
              {observing ? "Reading page…" : "Read page (debug)"}
            </button>
            <span
              className="ping-result"
              aria-live="polite"
              data-result={observeOutcome?.result ?? undefined}
            >
              {observeOutcome && (
                <>
                  <code>
                    {observeOutcome.result === "connected"
                      ? `${observeOutcome.count} elements${
                          observeOutcome.omitted_count > 0
                            ? ` (${observeOutcome.omitted_count} omitted)`
                            : ""
                        }`
                      : observeOutcome.result}
                  </code>
                  {observeOutcome.result !== "connected" &&
                    OBSERVE_RESULT_HINTS[observeOutcome.result]}
                </>
              )}
            </span>
          </div>
        </div>
      </section>
    </main>
  );
}
