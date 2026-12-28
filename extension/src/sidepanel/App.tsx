import { useEffect, useRef, useState } from "react";
import { MeadowRiseBackdrop } from "../components/ui/meadow-rise-backdrop";
import { promptIntent } from "../core/intent";
import type { ConfirmDecision, PanelToWorkerMessage, WorkerToPanelMessage } from "../core/messages";
import { MAX_TEXT_LENGTH, isTrustedExtensionSender, validateMessage } from "../core/messages";
import { progressItems, shouldSendOnEnter, taskPresentation } from "../core/task-presentation";

type TaskSnapshot = Extract<WorkerToPanelMessage, { type: "STATE_UPDATED" }>;
const INITIAL_TASK: TaskSnapshot = {
  type: "STATE_UPDATED", run_id: 0, status: "idle", reason: null,
  pause_reason: null, amber_warning: false, message: null,
  pending_confirm: null, ui_log: [], last_error: null,
};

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

export function App() {
  const [goal, setGoal] = useState("");
  const [session, setSession] = useState<{ goal: string; run: number; readOnly: boolean }>();
  const sky = useRef<HTMLDivElement>(null);
  const [task, setTask] = useState<TaskSnapshot>(INITIAL_TASK);
  const [starting, setStarting] = useState(false);
  const [confirmingRun, setConfirmingRun] = useState<number | null>(null);
  const [replyText, setReplyText] = useState("");
  const [notice, setNotice] = useState("");
  const [checkingResult, setCheckingResult] = useState(false);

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

  // Restore the user's goal without copying profile values into history.
  useEffect(() => {
    let live = true;
    const restore = (state: unknown) => {
      if (!live || !state || typeof state !== "object") return;
      if ("goal" in state && typeof state.goal === "string" &&
          "run_id" in state && typeof state.run_id === "number" && "mode" in state) {
        const snapshot = { goal: state.goal, run: state.run_id, readOnly: state.mode === "guide" };
        setSession(previous => previous && previous.run > snapshot.run ? previous : snapshot);
      }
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
    const response = await sendTaskCommand({
      type: "START_TASK", run_id: task.run_id, goal: trimmed,
      mode: promptIntent(trimmed) === "do" ? "do" : "guide",
    });
    if (response) {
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

  const answer = task.status === "done" && session?.run === task.run_id &&
    session.readOnly && task.message;

  return (
    <main className="panel" data-conversation={hasConversation}>
      <div ref={sky} className="sky" />
      <MeadowRiseBackdrop horizonRef={sky} />
      <header className="panel-header">
        <svg className="mark" viewBox="0 0 40 40" aria-label="AI Browser Guide" role="img">
          <path fill="currentColor" d="M19 2Q20 18 36 19Q20 20 19 36Q18 20 2 19Q18 18 19 2M32 1Q32 7 39 8Q32 9 32 15Q31 9 25 8Q31 7 32 1"/>
        </svg>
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
        {hasConversation && (
          <>
            {session?.goal && (
              <div className="user-message">
                <p>{session.goal}</p>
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
            {answer ? <p className="answer">{answer}</p> : (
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
            </section>)}
            <div ref={endRef} />
          </>
        )}
      </div>

      <footer className="composer-zone">
        <p role="status" className={notice ? "notice" : "sr-only"}>
          {notice || (starting ? "Starting…" : answer ? "Answer available" : hasConversation ? presentation.title : "")}
        </p>
        {!active && (
        <form className="goal-composer" onSubmit={(event) => {
          event.preventDefault();
          void startTask();
        }}>
          <label htmlFor="goal" className="sr-only">What would you like to do?</label>
          <textarea
            autoFocus
            id="goal"
            className="goal-input"
            rows={3}
            maxLength={MAX_TEXT_LENGTH}
            value={goal}
            disabled={starting}
            onChange={(event) => setGoal(event.target.value)}
            placeholder={hasConversation ? "Ask another question or give a task…" : "Ask about this page or give me a task…"}
            onKeyDown={(event) => {
              if (shouldSendOnEnter(event.key, event.shiftKey, event.nativeEvent.isComposing)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button className="send-button" type="submit" disabled={starting || !goal.trim()} aria-label="Send">
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M16 4v7H4m5-5-5 5 5 5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </button>
        </form>)}
      </footer>
    </main>
  );
}
