import { useState } from "react";
import type { Mode, PanelToWorkerMessage, PingResult } from "../core/messages";
import { MAX_TEXT_LENGTH, validateMessageForRun } from "../core/messages";

type PanelPingStatus = PingResult | "worker_error";

const MODES: ReadonlyArray<{ value: Mode; label: string }> = [
  { value: "guide", label: "Guide" },
  { value: "do", label: "Do" },
];

/**
 * Side panel shell. Holds local form state until the task controller is wired
 * in later tickets. The connection-check section is temporary for Ticket 03.
 */
export function App() {
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<Mode>("guide");
  const [pingResult, setPingResult] = useState<PanelPingStatus | null>(null);
  const [pinging, setPinging] = useState(false);

  async function pingActiveTab() {
    setPinging(true);
    const request: PanelToWorkerMessage = {
      type: "TEST_PING_ACTIVE_TAB",
      run_id: Date.now(),
    };

    try {
      const response: unknown = await chrome.runtime.sendMessage(request);
      const result = validateMessageForRun(response, request.run_id);
      if (result.ok && result.message.type === "TEST_PING_RESULT") {
        setPingResult(result.message.result);
      } else {
        setPingResult("worker_error");
      }
    } catch (error) {
      console.error("Ping request failed:", error);
      setPingResult("worker_error");
    } finally {
      setPinging(false);
    }
  }

  return (
    <main className="panel">
      <header className="panel-header">
        <div>
          <p className="eyebrow">AI Browser Guide</p>
          <h1>What should I do?</h1>
        </div>
        <span className="status-pill" aria-label="Status: idle">
          <span className="status-dot" aria-hidden="true" />
          idle
        </span>
      </header>

      <section className="field">
        <label htmlFor="goal">Goal</label>
        <textarea
          id="goal"
          rows={4}
          maxLength={MAX_TEXT_LENGTH}
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
          placeholder="e.g. Fill this application form with my details"
        />
        <p className="hint">
          Guide points at each step. Do performs it for you.
        </p>
      </section>

      <div className="mode-row">
        <span className="mode-label">Mode</span>
        <div className="segmented" role="group" aria-label="Mode">
          {MODES.map((option) => (
            <button
              key={option.value}
              type="button"
              className={mode === option.value ? "segment active" : "segment"}
              aria-pressed={mode === option.value}
              onClick={() => setMode(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {/* TEMPORARY (Ticket 03): connection check; replaced by task controls in Ticket 13. */}
      <section className="temporary-check">
        <div className="temporary-header">
          <span className="mode-label">Connection check</span>
          <span className="temporary-badge">temporary · Ticket 03</span>
        </div>
        <button
          type="button"
          className="ping-button"
          onClick={() => void pingActiveTab()}
          disabled={pinging}
        >
          Ping active tab
        </button>
        {pingResult && (
          <p className="ping-result" aria-live="polite">
            Result: <code>{pingResult}</code>
            {pingResult === "injection_failed" && " — reload this tab and try again."}
          </p>
        )}
      </section>
    </main>
  );
}
