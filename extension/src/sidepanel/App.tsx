import { useEffect, useRef, useState } from "react";
import { ProfileEditor } from "./ProfileEditor";
import type { ConfirmDecision, Mode, PanelToWorkerMessage, WorkerToPanelMessage } from "../core/messages";
import { MAX_TEXT_LENGTH, isTrustedExtensionSender, validateMessage } from "../core/messages";
import { progressItems, shouldSendOnEnter, taskPresentation } from "../core/task-presentation";

type TaskSnapshot = Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>;
const INITIAL_TASK: TaskSnapshot = {
  type: "STATE_UPDATED", run_id: 0, status: "idle", reason: null,
  pause_reason: null, amber_warning: false, message: null,
  pending_confirm: null, ui_log: [], last_error: null,
};
const MODES: ReadonlyArray<{ value: Mode; label: string }> = [
  { value: "guide", label: "Guide" }, { value: "do", label: "Do" },
];

async function sendTaskCommand(request: PanelToWorkerMessage): Promise<TaskSnapshot | null> {
  try {
    // The worker advances run_id. It owns action and confirmation authority.
    const response: unknown = await chrome.runtime.sendMessage(request);
    const result = validateMessage(response);
    return result.ok && result.message.type === "STATE_UPDATED" ? result.message : null;
  } catch {
    return null;
  }
}

function CursorMark() {
  return <svg viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="m6 4 17 11-9 2-4 8L6 4Z" fill="currentColor" /><path d="m14 17 6 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>;
}

export function App() {
  const [goal, setGoal] = useState("");
  const [currentGoal, setCurrentGoal] = useState("");
  const [mode, setMode] = useState<Mode>("guide");
  const [task, setTask] = useState<TaskSnapshot>(INITIAL_TASK);
  const [starting, setStarting] = useState(false);
  const [confirmingRun, setConfirmingRun] = useState<number | null>(null);
  const [replyText, setReplyText] = useState("");
  const [notice, setNotice] = useState("");
  const [checkingResult, setCheckingResult] = useState(false);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const applyStateUpdate = (msg: TaskSnapshot) => {
    setTask((previous) => msg.run_id >= previous.run_id ? msg : previous);
    setNotice("");
  };
  const active = ["running", "waiting_user", "paused"].includes(task.status);
  const waiting = task.status === "waiting_user";
  const approval = waiting && task.pending_confirm !== null;
  const presentation = taskPresentation(task);
  const progress = progressItems(task.ui_log);
  const hasConversation = task.status !== "idle";

  useEffect(() => {
    const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
      if (!isTrustedExtensionSender(sender, chrome.runtime.id)) return;
      const result = validateMessage(message);
      if (result.ok && result.message.type === "STATE_UPDATED") applyStateUpdate(result.message);
    };
    chrome.runtime.onMessage.addListener(onMessage);
    void sendTaskCommand({ type: "GET_STATE", run_id: 0 }).then((saved) => {
      if (saved) applyStateUpdate(saved);
      else setNotice("Could not connect to the extension. Reopen the panel to try again.");
    });
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, []);

  // Restore the user's goal and mode without copying profile values into history.
  useEffect(() => {
    let live = true;
    const restore = (state: unknown) => {
      if (!live || !state || typeof state !== "object") return;
      const activeState = "status" in state &&
        ["running", "waiting_user", "paused"].includes(String(state.status));
      if (activeState && "mode" in state && (state.mode === "guide" || state.mode === "do")) {
        setMode(state.mode);
      }
      if ("goal" in state && typeof state.goal === "string") setCurrentGoal(state.goal);
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>) => restore(changes.task_session_state?.newValue);
    chrome.storage.session.onChanged.addListener(changed);
    void chrome.storage.session.get("task_session_state").then((data) => restore(data.task_session_state)).catch(() => {});
    return () => { live = false; chrome.storage.session.onChanged.removeListener(changed); };
  }, []);

  useEffect(() => { setReplyText(""); setCheckingResult(false); }, [task.run_id, task.reason]);
  useEffect(() => {
    // Keep new instructions in view without moving keyboard focus.
    if (hasConversation) endRef.current?.scrollIntoView({ block: "nearest" });
  }, [hasConversation, task.status, task.message, progress.length]);

  async function control(message: PanelToWorkerMessage) {
    const response = await sendTaskCommand(message);
    if (response) applyStateUpdate(response);
    else setNotice("The extension did not respond. Check the page before trying again. The action may have taken effect.");
  }

  async function startTask() {
    const trimmed = goal.trim();
    if (!trimmed || active || starting) return;
    setStarting(true);
    setCheckingResult(false);
    const response = await sendTaskCommand({ type: "START_TASK", run_id: task.run_id, goal: trimmed, mode });
    if (response) {
      setCurrentGoal(trimmed);
      setGoal("");
      applyStateUpdate(response);
    } else {
      setNotice("The extension did not respond. Reopen the panel to check whether your task started before sending it again.");
    }
    setStarting(false);
  }

  async function confirmTarget(decision: ConfirmDecision) {
    const runId = task.run_id;
    if (!approval || confirmingRun === runId) return;
    setConfirmingRun(runId);
    try { await control({ type: "CONFIRM", run_id: runId, decision }); }
    finally { setConfirmingRun((running) => running === runId ? null : running); }
  }

  function changeMode(nextMode: Mode) {
    setMode(nextMode);
    if (active) void control({ type: "SET_MODE", run_id: task.run_id, mode: nextMode });
  }

  async function checkResult() {
    setCheckingResult(true);
    // Focus the existing page for human review. Never replay a browser action.
    try {
      const stored = await chrome.storage.session.get("task_session_state");
      const state: unknown = stored.task_session_state;
      if (state && typeof state === "object" && "run_id" in state &&
          state.run_id === task.run_id && "tab_id" in state &&
          typeof state.tab_id === "number" && Number.isInteger(state.tab_id)) {
        await chrome.tabs.update(state.tab_id, { active: true });
      }
    } catch {
      setNotice("Open the task page to check its result. Do not submit again until you know whether it completed.");
    }
  }

  return (
    <main className="panel" data-mode={mode}>
      <header className="panel-header">
        <div className="brand">
          <span className="brand-mark"><CursorMark /></span>
          <span>Browser Guide</span>
        </div>
        {active && (
          <div className="task-controls">
            <button
              className="quiet-button"
              type="button"
              onClick={() => void control({
                type: task.status === "paused" ? "RESUME" : "PAUSE",
                run_id: task.run_id,
              })}
            >
              {task.status === "paused" ? "Resume" : "Pause"}
            </button>
            <button
              className="quiet-button stop-button"
              type="button"
              onClick={() => void control({ type: "STOP", run_id: task.run_id })}
            >Stop</button>
          </div>
        )}
      </header>

      <div className="conversation" aria-label="Task conversation">
        {!hasConversation && (
          <section className="welcome">
            <span className="welcome-cursor"><CursorMark /></span>
            <h1>A little help<br />on this page.</h1>
            <p>Tell me what you want to do.<br />We’ll take it one step at a time.</p>
            <div className="example-prompts" aria-label="Example goals">
              {[
                "Help me fill this form",
                "Find a ticket for my trip",
                "How do I change my settings?",
              ].map((example) => (
                <button
                  type="button"
                  key={example}
                  onClick={() => { setGoal(example); goalRef.current?.focus(); }}
                >
                  {example}<span aria-hidden="true">↗</span>
                </button>
              ))}
            </div>
          </section>
        )}
        {hasConversation && (
          <>
            {currentGoal && (
              <div className="user-message">
                <span className="message-author">Your goal</span>
                <p>{currentGoal}</p>
              </div>
            )}
            {progress.length > 0 && (
              <ol className="progress-history" aria-label="Observed progress">
                {progress.map((item) => (
                  <li key={item.key} className="progress-item" data-kind={item.kind}>
                    <span className="progress-symbol" aria-hidden="true">
                      {item.kind === "verified" ? "✓" : item.kind === "cancelled" ? "−" : "!"}
                    </span>
                    <h2>{item.title}</h2>
                  </li>
                ))}
              </ol>
            )}
            {progress.some((item) => item.kind === "verified") && (
              <p className="verification-note">
                Field checks only confirm what appeared in the field.
              </p>
            )}
            <section
              className="task-card"
              data-kind={presentation.kind}
              aria-labelledby="task-card-title"
            >
              <div className="task-card-heading">
                <span
                  className={`state-symbol ${presentation.kind === "working" ? "is-working" : ""}`}
                  aria-hidden="true"
                >
                  {presentation.kind === "working" ? "" :
                    presentation.kind === "waiting" ? "↗" :
                    presentation.kind === "failed" ? "!" :
                    presentation.kind === "cancelled" ? "−" : "○"}
                </span>
                <h2 id="task-card-title">{presentation.title}</h2>
              </div>
              <p className="task-card-detail">{presentation.detail}</p>
              {/* Only the current instruction is shown, never retained in history. */}
              {waiting && task.message && (
                <div className={approval ? "approval-disclosure" : "next-instruction"}>
                  {approval && <h3>Review the exact action</h3>}
                  {task.amber_warning && !approval && (
                    <strong className="safety-label">Check before continuing</strong>
                  )}
                  <p>{task.message}</p>
                </div>
              )}
              {approval && (
                <div className="card-actions" role="group" aria-label="Confirm this action">
                  <button
                    type="button"
                    className="primary-button approve-button"
                    onClick={() => void confirmTarget("approve")}
                    disabled={confirmingRun === task.run_id}
                  >Approve</button>
                  <button
                    type="button"
                    className="control-button"
                    onClick={() => void confirmTarget("reject")}
                    disabled={confirmingRun === task.run_id}
                  >Cancel action</button>
                </div>
              )}
              {waiting && !approval && (
                <div className="reply-block">
                  {task.reason === "question" && (
                    <form onSubmit={(event) => {
                      event.preventDefault();
                      if (replyText.trim()) void control({
                        type: "USER_REPLY", run_id: task.run_id, text: replyText.trim(),
                      });
                    }}>
                      <label htmlFor="reply">Your reply</label>
                      <textarea
                        id="reply"
                        className="reply-input"
                        rows={2}
                        maxLength={MAX_TEXT_LENGTH}
                        value={replyText}
                        placeholder="Type your reply…"
                        onChange={(event) => setReplyText(event.target.value)}
                        onKeyDown={(event) => {
                          if (shouldSendOnEnter(event.key, event.shiftKey, event.nativeEvent.isComposing)) {
                            event.preventDefault();
                            event.currentTarget.form?.requestSubmit();
                          }
                        }}
                      />
                      <button type="submit" className="primary-button" disabled={!replyText.trim()}>
                        Reply
                      </button>
                    </form>
                  )}
                  <button
                    type="button"
                    className="control-button continue-button"
                    onClick={() => void control({ type: "CONTINUE", run_id: task.run_id })}
                  >Continue</button>
                </div>
              )}
              {task.status === "done" && (
                <>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => void checkResult()}
                  >Check the result</button>
                  {checkingResult && (
                    <p className="result-help">
                      Look for a receipt, confirmation number, or the expected result on the page.
                      If it is unclear, check with the site before submitting again.
                    </p>
                  )}
                </>
              )}
            </section>
            <div ref={endRef} />
          </>
        )}
      </div>

      <footer className="composer-zone">
        <p className="current-status" role="status" aria-live="polite" aria-atomic="true">
          <span
            className={`status-dot ${active && task.status === "running" ? "is-working" : ""}`}
            aria-hidden="true"
          />
          {notice || (starting ? "Starting your task…" : presentation.title)}
        </p>
        <form className="goal-composer" onSubmit={(event) => {
          event.preventDefault();
          void startTask();
        }}>
          <label htmlFor="goal" className="sr-only">What would you like to do?</label>
          <textarea
            ref={goalRef}
            id="goal"
            className="goal-input"
            rows={3}
            maxLength={MAX_TEXT_LENGTH}
            value={goal}
            disabled={active || starting}
            onChange={(event) => setGoal(event.target.value)}
            placeholder={active ? "Your task is in progress…" :
              hasConversation ? "What would you like to do next?" : "What would you like to do?"}
            onKeyDown={(event) => {
              if (shouldSendOnEnter(event.key, event.shiftKey, event.nativeEvent.isComposing)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="composer-toolbar">
            <div className="segmented" role="group" aria-label="Mode">
              {MODES.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={mode === option.value ? "segment active" : "segment"}
                  aria-pressed={mode === option.value}
                  onClick={() => changeMode(option.value)}
                >{option.label}</button>
              ))}
            </div>
            <button
              className="send-button"
              type="submit"
              disabled={active || starting || !goal.trim()}
              aria-label="Send goal"
            >
              <span>{starting ? "Starting…" : "Send"}</span><span aria-hidden="true">↑</span>
            </button>
          </div>
        </form>
        <div className="composer-caption">
          <span>{mode === "guide" ? "You act. I point the way." : "I act. You approve key steps."}</span>
          <span>Shift + Enter for a new line</span>
        </div>
        <ProfileEditor />
      </footer>
    </main>
  );
}
