import { useRef, useState } from "react";
import { MeadowRiseBackdrop } from "../components/ui/meadow-rise-backdrop";
import type {
  Mode,
  ObserveDebugResult,
  PanelToWorkerMessage,
  PingResult,
  WorkerToPanelMessage,
} from "../core/messages";
import { MAX_TEXT_LENGTH, validateMessageForRun } from "../core/messages";

type PanelPingStatus = PingResult | "worker_error";
type PanelObserveStatus = ObserveDebugResult | "worker_error";

interface ObserveOutcome {
  result: PanelObserveStatus;
  count: number;
  omitted_count: number;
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
        <div className="mode-block">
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
          <p className="mode-description" aria-live="polite">
            {MODE_DESCRIPTIONS[mode]}
          </p>
        </div>

        {/* TEMPORARY (Ticket 03): connection check; replaced by task controls in Ticket 13. */}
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
