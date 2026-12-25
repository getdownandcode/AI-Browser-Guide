import type { ActionType, GuideEventType } from "./core/messages";
import { OBSERVER_ATTRIBUTE, readSensitiveKind, type StickySensitiveStore } from "./core/page-observer";

const QUIET_MS = 500;
const MAX_SETTLE_MS = 5000;
const OVERLAY = "[" + OBSERVER_ATTRIBUTE + "]";
const CHANGE_INPUT_TYPES = new Set([
  "checkbox", "radio", "date", "datetime-local", "month", "week", "time", "color", "range",
]);
const CLICK_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);

type GuideSignal = Exclude<GuideEventType, "occluded">;

export function isUnwatchableGuideTarget(target: Element, stickySensitive: StickySensitiveStore): boolean {
  return readSensitiveKind(target, stickySensitive) !== null ||
    (target instanceof HTMLInputElement && ["file", "hidden"].includes(target.type));
}

/** Watch one trusted interaction, without reading any field values or acting on the page. */
export function watchGuideSignal(
  target: Element | null,
  action: ActionType,
  expectedUrl: string,
  stickySensitive: StickySensitiveStore,
  report: (signal: GuideSignal) => void,
): AbortController {
  const controller = new AbortController();
  const protectedTarget = (): boolean => {
    if (!target || !isUnwatchableGuideTarget(target, stickySensitive)) return false;
    controller.abort();
    return true;
  };
  if (protectedTarget()) return controller;
  const options = { capture: true, signal: controller.signal };
  const finish = (signal: GuideSignal): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    report(signal);
  };
  const checkUrl = (): void => {
    if (location.href !== expectedUrl && !protectedTarget()) finish("url_changed");
  };

  // Chrome's Navigation API detects same-document History API changes, even
  // when no click was aimed at the highlighted target. Tabs handles reloads.
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener("currententrychange", checkUrl, options);
  if (!target) return controller;

  const handle = (event: Event): void => {
    if (!event.isTrusted || !target.isConnected ||
        !event.composedPath().includes(target) || protectedTarget()) return;
    if (event instanceof KeyboardEvent &&
        (event.key !== "Enter" || event.isComposing || event.repeat)) return;
    finish("acted");
  };

  const inputType = target instanceof HTMLInputElement ? target.type : null;
  const changeOnly = target instanceof HTMLSelectElement ||
    (inputType !== null && CHANGE_INPUT_TYPES.has(inputType));
  const text = target instanceof HTMLTextAreaElement ||
    (inputType !== null && !CLICK_INPUT_TYPES.has(inputType) && !changeOnly) ||
    (target instanceof HTMLElement && target.isContentEditable);

  // An editable ARIA combobox/date-menu can still require a user click to
  // open its custom popup before a separate typing/option-selection step.
  // Native change-only controls keep their own signal even if they have roles.
  const role = target.getAttribute("role")?.trim().toLowerCase().split(/\s+/)[0];
  const popup = target.getAttribute("aria-haspopup")?.trim().toLowerCase();
  const clickToOpen = action === "click" && text && !changeOnly &&
    (role === "combobox" || ["true", "menu", "listbox", "tree", "grid", "dialog"].includes(popup ?? ""));
  if (clickToOpen) {
    window.addEventListener("click", handle, options);
    return controller;
  }
  if (changeOnly || text) {
    // Native change events in shadow DOM can be non-composed.
    target.getRootNode().addEventListener("change", handle, options);
  }
  if (text) window.addEventListener("keydown", handle, options);
  if (!changeOnly && !text) window.addEventListener("click", handle, options);
  return controller;
}

function isOverlay(node: Node): boolean {
  return !!(node instanceof Element ? node : node.parentElement)?.closest(OVERLAY);
}

/** Debounce real DOM changes without allowing continuously mutating pages to starve a read. */
export function waitForDomQuiet(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);

  return new Promise((resolve) => {
    const roots = new WeakSet<Document | ShadowRoot>();
    let quietTimer: number;
    const resetQuietTimer = (): void => {
      window.clearTimeout(quietTimer);
      quietTimer = window.setTimeout(() => finish(true), QUIET_MS);
    };
    const scan = (parent: Document | ShadowRoot | Element): void => {
      if (parent instanceof Element && parent.shadowRoot && !isOverlay(parent)) {
        watchRoot(parent.shadowRoot);
      }
      for (const element of parent.querySelectorAll("*")) {
        if (element.shadowRoot && !isOverlay(element)) watchRoot(element.shadowRoot);
      }
    };
    const watchRoot = (root: Document | ShadowRoot): void => {
      if (roots.has(root)) return;
      roots.add(root);
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      scan(root);
    };
    const observer = new MutationObserver((records) => {
      let changed = false;
      for (const record of records) {
        if (isOverlay(record.target)) continue;
        if (record.type !== "childList") {
          changed = true;
          continue;
        }
        for (const node of record.addedNodes) {
          if (isOverlay(node)) continue;
          changed = true;
          if (node instanceof Element) scan(node);
        }
        for (const node of record.removedNodes) {
          if (!isOverlay(node)) changed = true;
        }
      }
      if (changed) resetQuietTimer();
    });
    const finish = (settled: boolean): void => {
      observer.disconnect();
      window.clearTimeout(quietTimer);
      window.clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
      resolve(settled);
    };
    const cancel = (): void => finish(false);
    const deadline = window.setTimeout(() => finish(true), MAX_SETTLE_MS);
    signal.addEventListener("abort", cancel, { once: true });
    watchRoot(document);
    resetQuietTimer();
  });
}
