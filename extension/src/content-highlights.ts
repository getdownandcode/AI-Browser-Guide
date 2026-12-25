/**
 * Thin browser adapter for the Ticket 04 side-panel debug trigger.
 * Outlines every listed PageState element (or a hidden file input's visible
 * trigger) and labels it with its element_id.
 */
import type { PageElement } from "./core/messages";
import { getVisibleRect, mountOverlay, positionOverlayBox } from "./content-overlay";

interface HighlightEntry {
  element: WeakRef<Element>;
  box: HTMLDivElement;
}

const HIGHLIGHT_STYLES = `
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

  const layer = document.createElement("div");
  layer.className = "layer";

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
      const rect = getVisibleRect(entry.element.deref());
      if (!rect) {
        entry.box.style.display = "none";
        continue;
      }
      positionOverlayBox(entry.box, rect, 0);
    }
  };

  const overlay = mountOverlay(HIGHLIGHT_STYLES, render);
  overlay.shadow.append(layer);
  render();
  cleanupActive = overlay.cleanup;
}
