/**
 * Thin browser adapter for the Ticket 04 side-panel debug trigger.
 * Outlines every listed PageState element and labels it with its element_id.
 * Lives in a flagged shadow root (and top-layer manual popover when supported)
 * so the Page Observer ignores the overlay while it still paints over native
 * modal dialogs without blocking pointer input.
 */
import { OBSERVER_ATTRIBUTE } from "./core/page-observer";
import type { PageElement } from "./core/messages";

interface HighlightEntry {
  element: WeakRef<Element>;
  box: HTMLDivElement;
}

type PopoverElement = HTMLDivElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

let cleanupActive: (() => void) | null = null;

function clearDebugHighlights(): void {
  cleanupActive?.();
  cleanupActive = null;
}

export function highlightObservedElements(
  pageElements: readonly PageElement[],
  elementMap: Map<number, WeakRef<Element>>,
  triggerMap?: Map<number, WeakRef<Element>>,
): void {
  clearDebugHighlights();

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
    :host { all: initial; display: block; }
    .layer { position: fixed; inset: 0; pointer-events: none; }
    .box {
      position: fixed;
      left: 0;
      top: 0;
      display: none;
      box-sizing: border-box;
      border: 2px solid rgba(37, 99, 235, 0.95);
      border-radius: 4px;
      background: rgba(37, 99, 235, 0.12);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.65);
      pointer-events: none;
    }
    .badge {
      position: absolute;
      top: -18px;
      left: -2px;
      padding: 1px 5px;
      border-radius: 3px 3px 3px 0;
      background: #1d4ed8;
      color: #ffffff;
      font: 600 10px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      letter-spacing: 0.02em;
      white-space: nowrap;
      pointer-events: none;
    }
  `;
  const layer = document.createElement("div");
  layer.className = "layer";
  shadow.append(style, layer);

  const entries: HighlightEntry[] = [];
  for (const item of pageElements) {
    const element =
      triggerMap?.get(item.id)?.deref() ?? elementMap.get(item.id)?.deref();
    if (!element || !element.isConnected) continue;

    const box = document.createElement("div");
    box.className = "box";
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = String(item.id);
    box.append(badge);
    layer.append(box);
    entries.push({ element: new WeakRef(element), box });
  }

  const render = (): void => {
    for (const entry of entries) {
      const element = entry.element.deref();
      if (!element || !element.isConnected) {
        entry.box.style.display = "none";
        continue;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        entry.box.style.display = "none";
        continue;
      }
      entry.box.style.display = "block";
      entry.box.style.transform = `translate(${Math.round(rect.left)}px, ${Math.round(rect.top)}px)`;
      entry.box.style.width = `${Math.ceil(rect.width)}px`;
      entry.box.style.height = `${Math.ceil(rect.height)}px`;
    }
  };

  let frameId: number | null = null;
  const scheduleRender = (): void => {
    if (frameId !== null) return;
    frameId = requestAnimationFrame(() => {
      frameId = null;
      render();
    });
  };

  window.addEventListener("scroll", scheduleRender, {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", scheduleRender, { passive: true });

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
  render();

  cleanupActive = () => {
    window.removeEventListener("scroll", scheduleRender, { capture: true });
    window.removeEventListener("resize", scheduleRender);
    if (frameId !== null) cancelAnimationFrame(frameId);
    try {
      if (host.matches(":popover-open")) host.hidePopover?.();
    } catch {
      // Remove still tears down the overlay if popover state is unavailable.
    }
    host.remove();
  };
}
