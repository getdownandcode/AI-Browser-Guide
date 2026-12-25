/**
 * Shared overlay host helper for thin content-script adapters
 * (`content-cursor.ts` and `content-highlights.ts`).
 * Mounts inside a flagged shadow root (and manual top-layer popover when
 * supported) so host CSS is isolated, native modals are painted over, clicks
 * pass straight through, and the Page Observer ignores the overlay.
 */
import { OBSERVER_ATTRIBUTE } from "./core/page-observer";

export type PopoverElement = HTMLDivElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

export interface OverlayMount {
  host: PopoverElement;
  shadow: ShadowRoot;
  cleanup: () => void;
}

export function mountOverlay(styles: string, onViewportChange: () => void): OverlayMount {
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
  style.textContent = styles;
  shadow.append(style);

  let frameId: number | null = null;
  const schedule = (): void => {
    if (frameId !== null) return;
    frameId = requestAnimationFrame(() => {
      frameId = null;
      onViewportChange();
    });
  };

  window.addEventListener("scroll", schedule, { capture: true, passive: true });
  window.addEventListener("resize", schedule, { passive: true });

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

  return {
    host,
    shadow,
    cleanup: () => {
      window.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      if (frameId !== null) cancelAnimationFrame(frameId);
      frameId = null;
      try {
        if (host.matches(":popover-open")) host.hidePopover?.();
      } catch {
        // Removing host still tears down the overlay if popover state changed.
      }
      host.remove();
    },
  };
}

export function getVisibleRect(element: Element | null | undefined): DOMRect | null {
  if (!element || !element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

export function positionOverlayBox(box: HTMLDivElement, rect: DOMRect, pad = 0): void {
  box.style.display = "block";
  box.style.transform = `translate(${Math.round(rect.left - pad)}px, ${Math.round(rect.top - pad)}px)`;
  box.style.width = `${Math.ceil(rect.width + pad * 2)}px`;
  box.style.height = `${Math.ceil(rect.height + pad * 2)}px`;
}
