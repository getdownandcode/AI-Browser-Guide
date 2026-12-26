/**
 * Thin browser adapter for the ghost cursor overlay (Ticket 06).
 *
 * Reuses `mountOverlay` for the flagged shadow root + manual top-layer popover
 * (`pointer-events: none`). Scrolls targets to center, waits up to 1 s for 3
 * stable animation frames (timeout-safe even if rAF is throttled), checks deep
 * `elementFromPoint` occlusion, and tracks scroll/resize/target-resize on demand
 * with zero idle rAF spinning.
 */
import { composedParent } from "./core/page-observer";
import { getVisibleRect, mountOverlay, positionOverlayBox } from "./content-overlay";

export type CursorTone = "guide" | "do" | "amber";

export interface CursorShowOptions {
  target: Element;
  tone: CursorTone;
  tooltip?: string | null;
  isStillValid?: () => boolean;
  viewport?: boolean;
}

export type CursorMoveResult =
  | { ok: true; occluded: boolean }
  | { ok: false; error: "not_found" | "cancelled" };

interface ActiveCursor {
  host: HTMLDivElement;
  attach: (target: Element, tone: CursorTone, label: string | null, viewport: boolean) => void;
  cleanup: () => void;
}

const STABLE_FRAMES_REQUIRED = 3;
const STABILITY_TIMEOUT_MS = 1000;
const STABILITY_TOLERANCE_PX = 1;
const MAX_SHADOW_HIT_DEPTH = 10;

const CURSOR_STYLES = `
  :host { all: initial; display: block; pointer-events: none; }
  .layer {
    position: fixed;
    inset: 0;
    pointer-events: none;
    --cursor-color: #2563eb;
    --cursor-fill: rgba(37, 99, 235, 0.10);
    --tooltip-ink: #ffffff;
  }
  .layer[data-tone="do"] {
    --cursor-color: #16a34a;
    --cursor-fill: rgba(22, 163, 74, 0.10);
  }
  .layer[data-tone="amber"] {
    --cursor-color: #d97706;
    --cursor-fill: rgba(217, 119, 6, 0.14);
  }
  .ring {
    position: fixed;
    left: 0;
    top: 0;
    display: none;
    box-sizing: border-box;
    border: 2.5px solid var(--cursor-color);
    border-radius: 6px;
    background: var(--cursor-fill);
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.85);
    pointer-events: none;
  }
  .pointer {
    position: fixed;
    left: 0;
    top: 0;
    display: none;
    width: 26px;
    height: 26px;
    filter: drop-shadow(0 2px 5px rgba(0, 0, 0, 0.28));
    pointer-events: none;
  }
  .pointer.animate {
    transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  .tooltip {
    position: fixed;
    left: 0;
    top: 0;
    display: none;
    max-width: 240px;
    padding: 5px 9px;
    border-radius: 6px;
    background: var(--cursor-color);
    color: var(--tooltip-ink);
    font: 600 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
    white-space: normal;
    pointer-events: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .pointer.animate { transition: none; }
  }
`;

let activeCursor: ActiveCursor | null = null;
let moveToken = 0;

function isComposedDescendant(ancestor: Element, node: Element): boolean {
  for (let current: Element | null = node; current; current = composedParent(current)) {
    if (current === ancestor) return true;
  }
  return false;
}

function isLabelForTarget(hit: Element, target: Element): boolean {
  for (let node: Element | null = hit; node; node = composedParent(node)) {
    if (node instanceof HTMLLabelElement && node.control === target) {
      return true;
    }
  }
  return false;
}

function deepElementFromPoint(x: number, y: number): Element | null {
  let hit = document.elementFromPoint(x, y);
  let depth = 0;
  while (hit?.shadowRoot && depth < MAX_SHADOW_HIT_DEPTH) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
    depth += 1;
  }
  return hit;
}

/**
 * Returns true if the target's centre is outside the viewport or covered by
 * another element (such as a sticky header or modal dialog).
 */
export function isElementOccluded(target: Element): boolean {
  const rect = getVisibleRect(target);
  if (!rect) return true;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) {
    return true;
  }
  const hit = deepElementFromPoint(cx, cy);
  if (!hit) return true;
  return !(
    hit === target ||
    isComposedDescendant(target, hit) ||
    isLabelForTarget(hit, target)
  );
}

function rectsMatch(a: DOMRect, b: DOMRect): boolean {
  return (
    Math.abs(a.left - b.left) <= STABILITY_TOLERANCE_PX &&
    Math.abs(a.top - b.top) <= STABILITY_TOLERANCE_PX &&
    Math.abs(a.width - b.width) <= STABILITY_TOLERANCE_PX &&
    Math.abs(a.height - b.height) <= STABILITY_TOLERANCE_PX
  );
}

function nextFrameOrTimeout(remainingMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      cancelAnimationFrame(frameId);
      resolve(timedOut);
    };
    const timerId = setTimeout(() => finish(true), Math.max(0, remainingMs));
    const frameId = requestAnimationFrame(() => finish(false));
  });
}

async function waitForStableRect(
  target: Element,
  isCancelled: () => boolean,
): Promise<DOMRect | null> {
  const deadline = performance.now() + STABILITY_TIMEOUT_MS;
  let previous = target.getBoundingClientRect();
  let stableFrames = 0;

  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const timedOut = await nextFrameOrTimeout(remaining);
    if (isCancelled() || !target.isConnected) return null;
    const current = target.getBoundingClientRect();
    if (timedOut) return current;
    if (rectsMatch(previous, current)) {
      stableFrames += 1;
      if (stableFrames >= STABLE_FRAMES_REQUIRED) {
        return current;
      }
    } else {
      stableFrames = 0;
      previous = current;
    }
  }
  return target.isConnected ? target.getBoundingClientRect() : null;
}

function createCursorHost(): ActiveCursor {
  const layer = document.createElement("div");
  layer.className = "layer";
  layer.dataset.tone = "guide";

  const ring = document.createElement("div");
  ring.className = "ring";

  const pointer = document.createElement("div");
  pointer.className = "pointer";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "26");
  svg.setAttribute("height", "26");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M4 2.5L20 12l-7.2 1.8L9.6 21.5 4 2.5z");
  path.setAttribute("fill", "var(--cursor-color)");
  path.setAttribute("stroke", "#ffffff");
  path.setAttribute("stroke-width", "1.75");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  pointer.append(svg);

  const tooltip = document.createElement("div");
  tooltip.className = "tooltip";
  layer.append(ring, pointer, tooltip);

  let currentTarget: WeakRef<Element> | null = null;
  let lastKey = "";
  let viewportTarget = false;

  const hide = (): void => {
    ring.style.display = "none";
    pointer.style.display = "none";
    tooltip.style.display = "none";
  };

  const position = (animatePointer: boolean): void => {
    const rect = viewportTarget ? new DOMRect(0, 0, window.innerWidth, window.innerHeight) : getVisibleRect(currentTarget?.deref());
    if (!rect) {
      hide();
      return;
    }
    const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`;
    if (!animatePointer && key === lastKey) return;
    lastKey = key;

    positionOverlayBox(ring, rect, 3);

    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    pointer.classList.toggle("animate", animatePointer);
    pointer.style.display = "block";
    pointer.style.transform = `translate(${cx}px, ${cy}px)`;

    if (tooltip.textContent) {
      tooltip.style.display = "block";
      const margin = 8;
      const tipRect = tooltip.getBoundingClientRect();
      const tipWidth = tipRect.width || 160;
      const tipHeight = tipRect.height || 28;
      const left = Math.min(
        Math.max(margin, cx + 18),
        Math.max(margin, window.innerWidth - tipWidth - margin),
      );
      const belowTop = cy + 20;
      const aboveTop = Math.max(margin, cy - tipHeight - 10);
      const top =
        belowTop + tipHeight + margin <= window.innerHeight ? belowTop : aboveTop;
      tooltip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    } else {
      tooltip.style.display = "none";
    }
  };

  const overlay = mountOverlay(CURSOR_STYLES, () => position(false));
  overlay.shadow.append(layer);

  const resizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => position(false))
      : null;

  return {
    host: overlay.host,
    attach: (target: Element, tone: CursorTone, label: string | null, viewport: boolean) => {
      viewportTarget = viewport;
      resizeObserver?.disconnect();
      currentTarget = new WeakRef(target);
      layer.dataset.tone = tone;
      tooltip.textContent = label ?? "";
      lastKey = "";
      position(true);
      resizeObserver?.observe(target);
    },
    cleanup: () => {
      resizeObserver?.disconnect();
      overlay.cleanup();
    },
  };
}

/**
 * Scroll target into view (including inner scrollable containers), wait up to
 * 1 s for 3 stable frames, check elementFromPoint occlusion, and lock the
 * ghost cursor onto it on scroll/resize/target-resize.
 */
export async function showCursor(
  options: CursorShowOptions,
): Promise<CursorMoveResult> {
  const token = ++moveToken;
  const isCancelled = (): boolean =>
    token !== moveToken || (options.isStillValid ? !options.isStillValid() : false);

  const { target } = options;
  if (!getVisibleRect(target)) {
    clearCursor();
    return { ok: false, error: "not_found" };
  }

  if (!options.viewport) target.scrollIntoView({
    block: "center",
    inline: "nearest",
    behavior: "instant",
  });

  const settled = await waitForStableRect(target, isCancelled);
  if (isCancelled()) return { ok: false, error: "cancelled" };
  if (!settled || settled.width <= 0 || settled.height <= 0) {
    clearCursor();
    return { ok: false, error: "not_found" };
  }

  const occluded = !options.viewport && isElementOccluded(target);
  const effectiveTone: CursorTone = occluded ? "amber" : options.tone;
  const tooltipText =
    options.tooltip?.trim() || (occluded ? "Element is covered" : null);

  if (!activeCursor || !activeCursor.host.isConnected) {
    activeCursor?.cleanup();
    activeCursor = createCursorHost();
  }
  activeCursor.attach(target, effectiveTone, tooltipText, options.viewport ?? false);

  // Let the green pointer arrive before a Do action and allow Stop to cancel it.
  if (effectiveTone === "do") {
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (isCancelled()) return { ok: false, error: "cancelled" };
  }
  return { ok: true, occluded };
}

/** Hide and remove the ghost cursor overlay and cancel any pending move. */
export function clearCursor(): void {
  moveToken += 1;
  activeCursor?.cleanup();
  activeCursor = null;
}
