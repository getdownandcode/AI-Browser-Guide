import { useState } from "react";

type Mode = "guide" | "do";

const MODES: ReadonlyArray<{ value: Mode; label: string }> = [
  { value: "guide", label: "Guide" },
  { value: "do", label: "Do" },
];

/**
 * Side panel shell for Ticket 02.
 * Holds only local form state until the task controller is wired in later tickets.
 */
export function App() {
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<Mode>("guide");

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
          maxLength={500}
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
    </main>
  );
}
