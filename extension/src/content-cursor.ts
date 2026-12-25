/**
 * Thin browser adapter for the ghost cursor overlay (Ticket 06).
 *
 * Mounts inside a flagged shadow root (and manual top-layer popover when
 * supported) with pointer-events: none so page clicks pass straight through
 * and the Page Observer ignores it. Scrolls targets to center, waits for 3
 * stable animation frames (max 1 s), checks elementFromPoint occlusion, and
 * tracks scroll/resize with requestAnimationFrame.
 */
import { OBSERVER_ATTRIBUTE } from "./core/page-observer";

export type CursorTone = "guide" | "do" | "amber";

export interface CursorShowOptions {
  target: Element;
  tone: CursorTone;
  tooltip?: string | null;
  isStillValid?: () => boolean;
}

export type CursorMoveResult =
  | { ok: true; occluded: boolean }
  | { ok: false; error: "not_found" | "cancelled" };

type PopoverElement = HTMLDivElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

interface ActiveCursor {
  host: PopoverElement;
  ring: HTMLDivElement;
  pointer: HTMLDivElement;
  tooltip: HTMLDivElement;
  target: WeakRef<Element>;
  cleanup: () => void;
}

const STABLE_FRAMES_REQUIRED = 3;
const STABILITY_TIMEOUT_MS = 1000;
const STABILITY_TOLERANCE_PX = 1;
const MAX_SHADOW_HIT_DEPTH = 10;

let activeCursor: ActiveCursor | null = null;
let moveToken = 0;

function composedParent(node: Node | null): Node | null {
  if (!node) return null;
  if (node instanceof ShadowRoot) return node.host;
  return node.parentNode;
}

function isComposedDescendant(ancestor: Element, node: Element): boolean {
  for (let current: Node | null = node; current; current = composedParent(current)) {
    if (current === ancestor) return true;
  }
  return false;
}

function isLabelForTarget(hit: Element, target: Element): boolean {
  for (let node: Node | null = hit; node; node = composedParent(node)) {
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
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return true;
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

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function waitForStableRect(
  target: Element,
  isCancelled: () => boolean,
): Promise<DOMRect | null> {
  const startedAt = performance.now();
  let previous = target.getBoundingClientRect();
  let stableFrames = 0;

  while (performance.now() - startedAt < STABILITY_TIMEOUT_MS) {
    await nextFrame();
    if (isCancelled() || !target.isConnected) return null;
    const current = target.getBoundingClientRect();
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
  const host = document.createElement("div") as PopoverElement;
  host.setAttribute(OBSERVER_ATTRIBUTE, "");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "display:block;position:fixed;inset:0;width:100vw;height:100vh;" +
    "max-width:none;max-height:none;margin:0;padding:0;border:0;" +
    "background:transparent;overflow:visible;pointer-events:none;" +
    "z-index:2147483647;";

  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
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
  shadow.append(style, layer);

  const supportsPopover = typeof host.showPopover === "function";
  if (supportsPopover) {
    host.setAttribute("popover", "manual");
  }
  document.documentElement.append(host);
  if (supportsPopover) {
    try {
      host.showPopover?.();
    } catch {
      host.removeAttribute("popover");
    }
  }

  let rafId: number | null = null;
  let lastKey = "";
  let currentTarget = new WeakRef<Element>(document.documentElement);

  const position = (animatePointer: boolean): void => {
    const element = currentTarget.deref();
    if (!element || !element.isConnected) {
      ring.style.display = "none";
      pointer.style.display = "none";
      tooltip.style.display = "none";
      return;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      ring.style.display = "none";
      pointer.style.display = "none";
      tooltip.style.display = "none";
      return;
    }
    const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`;
    if (!animatePointer && key === lastKey) return;
    lastKey = key;

    const pad = 3;
    ring.style.display = "block";
    ring.style.transform = `translate(${Math.round(rect.left - pad)}px, ${Math.round(rect.top - pad)}px)`;
    ring.style.width = `${Math.ceil(rect.width + pad * 2)}px`;
    ring.style.height = `${Math.ceil(rect.height + pad * 2)}px`;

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
      const rawLeft = cx + 18;
      const left = Math.min(
        Math.max(margin, rawLeft),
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

  const trackLoop = (): void => {
    position(false);
    rafId = requestAnimationFrame(trackLoop);
  };

  const onViewportChange = (): void => {
    position(false);
  };

  window.addEventListener("scroll", onViewportChange, {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", onViewportChange, { passive: true });

  const cursor: ActiveCursor = {
    host,
    ring,
    pointer,
    tooltip,
    target: currentTarget,
    cleanup: () => {
      window.removeEventListener("scroll", onViewportChange, { capture: true });
      window.removeEventListener("resize", onViewportChange);
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = null;
      try {
        if (host.matches(":popover-open")) host.hidePopover?.();
      } catch {
        // Removing host still tears down the overlay if popover state changed.
      }
      host.remove();
    },
  };

  // Internal setter invoked by showCursor() once target rect settles.
  (cursor as ActiveCursor & {
    attach: (target: Element, tone: CursorTone, label: string | null) => void;
  }).attach = (target: Element, tone: CursorTone, label: string | null) => {
    currentTarget = new WeakRef(target);
    cursor.target = currentTarget;
    layer.dataset.tone = tone;
    tooltip.textContent = label ?? "";
    lastKey = "";
    position(true);
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(trackLoop);
  };

  return cursor;
}

type AttachableCursor = ActiveCursor & {
  attach?: (target: Element, tone: CursorTone, label: string | null) => void;
};

/**
 * Scroll target into view (including inner scrollable containers), wait up to
 * 1 s for 3 stable frames, check elementFromPoint occlusion, and lock the
 * ghost cursor onto it with rAF tracking.
 */
export async function showCursor(
  options: CursorShowOptions,
): Promise<CursorMoveResult> {
  const token = ++moveToken;
  const isCancelled = (): boolean =>
    token !== moveToken || (options.isStillValid ? !options.isStillValid() : false);

  const { target } = options;
  if (!target.isConnected) {
    return { ok: false, error: "not_found" };
  }
  const initialRect = target.getBoundingClientRect();
  if (initialRect.width <= 0 || initialRect.height <= 0) {
    return { ok: false, error: "not_found" };
  }

  target.scrollIntoView({
    block: "center",
    inline: "nearest",
    behavior: "instant",
  });

  const settled = await waitForStableRect(target, isCancelled);
  if (isCancelled()) return { ok: false, error: "cancelled" };
  if (!settled || settled.width <= 0 || settled.height <= 0) {
    return { ok: false, error: "not_found" };
  }

  const occluded = isElementOccluded(target);
  const effectiveTone: CursorTone = occluded ? "amber" : options.tone;
  const tooltipText =
    options.tooltip?.trim() || (occluded ? "Element is covered" : null);

  if (!activeCursor || !activeCursor.host.isConnected) {
    activeCursor?.cleanup();
    activeCursor = createCursorHost();
  }
  (activeCursor as AttachableCursor).attach?.(target, effectiveTone, tooltipText);

  return { ok: true, occluded };
}

/** Hide and remove the ghost cursor overlay and cancel any pending move. */
export function clearCursor(): void {
  moveToken += 1;
  activeCursor?.cleanup();
  activeCursor = null;
}
