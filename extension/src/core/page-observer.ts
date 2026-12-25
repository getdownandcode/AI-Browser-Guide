/**
 * Pure Page Observer (DOM-only, no chrome.* APIs).
 *
 * Walks the top document and open shadow roots, labels visible interactive
 * controls per docs/edges.md, ranks them modal -> viewport -> form fields -> rest,
 * caps/extracts PageState per docs/architecture.md, and returns a fresh
 * Map<id, WeakRef<Element>> for every snapshot.
 */
import type { PageElement, PageState } from "./messages";

export const MAX_PAGE_ELEMENTS = 150;
export const MAX_LABEL_LENGTH = 80;
export const MAX_VALUE_LENGTH = 80;
export const MAX_OPTIONS = 30;
export const MAX_HEADINGS = 10;
export const MAX_ALERTS = 5;
export const MAX_PAGE_TEXT_LENGTH = 2000;
const MAX_TEXT_COLLECT_LENGTH = 4000;

export const OBSERVER_ATTRIBUTE = "data-ai-browser-guide";
const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_DOCUMENT = 9;
const NODE_DOCUMENT_FRAGMENT = 11;
const SKIP_TEXT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "title",
  "meta",
  "link",
  "input",
  "textarea",
  "option",
  "select",
  "svg",
]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "tab",
  "treeitem",
]);
const FORM_FIELD_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
]);
const CHECKABLE_ROLES = new Set([
  "checkbox",
  "radio",
  "switch",
  "menuitemcheckbox",
  "menuitemradio",
]);
const NON_VALUE_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "image",
  "hidden",
  "file",
]);
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset", "image"]);

export interface LabelCandidates {
  labelledBy?: string | null;
  ariaLabel?: string | null;
  label?: string | null;
  placeholder?: string | null;
  title?: string | null;
  text?: string | null;
  imgAlt?: string | null;
  buttonValue?: string | null;
  name?: string | null;
}

const LABEL_PRIORITY: ReadonlyArray<keyof LabelCandidates> = [
  "labelledBy",
  "ariaLabel",
  "label",
  "placeholder",
  "title",
  "text",
  "imgAlt",
  "buttonValue",
  "name",
];

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function truncateText(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/** Strip URL query strings and fragments without touching the origin/path. */
export function stripUrlQueryAndFragment(url: string): string {
  const trimmed = url.trim();
  const cut = trimmed.search(/[?#]/);
  return cut === -1 ? trimmed : trimmed.slice(0, cut);
}

/** Pick the first non-empty label candidate in docs/edges.md priority order. */
export function chooseLabel(candidates: LabelCandidates): string {
  for (const key of LABEL_PRIORITY) {
    const normalized = normalizeWhitespace(candidates[key] ?? "");
    if (normalized.length > 0) {
      return truncateText(normalized, MAX_LABEL_LENGTH);
    }
  }
  return "";
}

/** Prefix the fieldset legend on radios/checkboxes (e.g. "Delivery: Express"). */
export function withFieldsetLegend(label: string, legend: string): string {
  const cleanLabel = normalizeWhitespace(label);
  const cleanLegend = normalizeWhitespace(legend);
  if (!cleanLegend) return truncateText(cleanLabel, MAX_LABEL_LENGTH);
  if (!cleanLabel) return truncateText(cleanLegend, MAX_LABEL_LENGTH);
  return truncateText(`${cleanLegend}: ${cleanLabel}`, MAX_LABEL_LENGTH);
}

/** Cap option labels at 30 entries and report whether the original list overflowed. */
export function capOptions(options: readonly string[]): {
  options: string[];
  options_truncated: boolean;
} {
  const cleaned = options.map((option) =>
    truncateText(normalizeWhitespace(option), MAX_LABEL_LENGTH),
  );
  return {
    options: cleaned.slice(0, MAX_OPTIONS),
    options_truncated: cleaned.length > MAX_OPTIONS,
  };
}

export interface RankableCandidate {
  inModal: boolean;
  inViewport: boolean;
  isFormField: boolean;
}

/**
 * Stable priority sort: inside open modal -> in viewport -> form fields -> rest.
 * Ties preserve original DOM order.
 */
export function rankCandidates<T extends RankableCandidate>(
  candidates: readonly T[],
): T[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => {
      const modalDiff = Number(b.candidate.inModal) - Number(a.candidate.inModal);
      if (modalDiff !== 0) return modalDiff;
      const viewportDiff =
        Number(b.candidate.inViewport) - Number(a.candidate.inViewport);
      if (viewportDiff !== 0) return viewportDiff;
      const fieldDiff =
        Number(b.candidate.isFormField) - Number(a.candidate.isFormField);
      if (fieldDiff !== 0) return fieldDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.candidate);
}

export function createElementMap<T extends object>(
  entries: Iterable<readonly [number, T]>,
): Map<number, WeakRef<T>> {
  const map = new Map<number, WeakRef<T>>();
  for (const [id, element] of entries) {
    map.set(id, new WeakRef(element));
  }
  return map;
}

let snapshotSequence = 0;

export function createSnapshotId(): string {
  snapshotSequence += 1;
  return `s${snapshotSequence}`;
}

export interface ObserveOptions {
  snapshotId?: string;
  // Hook points for Tickets 05/22 (sticky sensitive marking, profile redaction).
  profile?: Readonly<Record<string, string>>;
  stickySensitive?: ReadonlySet<Element>;
}

export interface ObserveResult {
  pageState: PageState;
  elementMap: Map<number, WeakRef<Element>>;
  redactions: string[];
}

interface CandidateMeta extends RankableCandidate {
  element: Element;
  tag: string;
  inputType: string | null;
  role: string;
}

/**
 * Pure Page Observer seam from docs/architecture.md. `profile` and
 * `stickySensitive` are accepted for the later safety/redaction tickets.
 */
export function observe(
  doc: Document,
  options: ObserveOptions = {},
): ObserveResult {
  const snapshotId = options.snapshotId ?? createSnapshotId();
  const view = doc.defaultView;
  const visibility = new WeakMap<Element, boolean>();
  const sensitivity = new WeakMap<Element, boolean>();
  const headings: string[] = [];
  const alerts: string[] = [];
  const seenAlerts = new Set<string>();
  const candidates: CandidateMeta[] = [];

  const isVisible = (element: Element): boolean => {
    const cached = visibility.get(element);
    if (cached !== undefined) return cached;
    const visible = isElementVisible(element);
    visibility.set(element, visible);
    return visible;
  };

  const isSensitive = (element: Element): boolean => {
    const cached = sensitivity.get(element);
    if (cached !== undefined) return cached;
    const result = isSensitiveControlElement(element);
    sensitivity.set(element, result);
    return result;
  };

  walkElements(doc, (element) => {
    const tag = element.localName.toLowerCase();
    const explicitRole = firstRoleToken(element);
    const inputType = tag === "input" ? inputTypeOf(element) : null;
    const interactive = isInteractiveElement(element, tag, inputType, explicitRole);
    const isHeading = /^h[1-6]$/.test(tag) || explicitRole === "heading";
    const isAlert =
      explicitRole === "alert" ||
      (element.getAttribute("aria-live") ?? "").toLowerCase() === "assertive";

    if (!isHeading && !isAlert && !interactive) return;

    const isHiddenFileInput = tag === "input" && inputType === "file";
    if (!isHiddenFileInput && !isVisible(element)) return;

    if (isHeading && headings.length < MAX_HEADINGS) {
      const headingText = visibleText(element, isSensitive);
      if (headingText) headings.push(headingText);
    }
    if (isAlert && alerts.length < MAX_ALERTS) {
      const alertText = visibleText(element, isSensitive);
      if (alertText && !seenAlerts.has(alertText)) {
        seenAlerts.add(alertText);
        alerts.push(alertText);
      }
    }

    if (!interactive) return;

    const role = roleOf(element, tag, inputType, explicitRole);
    candidates.push({
      element,
      tag,
      inputType,
      role,
      inModal: isInsideOpenModal(element),
      inViewport: isElementInViewport(element, view),
      isFormField: isFormField(element, tag, role, inputType),
    });
  });

  const selected = rankCandidates(candidates).slice(0, MAX_PAGE_ELEMENTS);
  const elements: PageElement[] = [];
  const mapEntries: Array<readonly [number, Element]> = [];

  selected.forEach((candidate, index) => {
    const id = index + 1;
    elements.push(buildPageElement(candidate, id, isSensitive));
    mapEntries.push([id, candidate.element]);
  });

  const pageState: PageState = {
    snapshot_id: snapshotId,
    url: stripUrlQueryAndFragment(doc.URL ?? doc.location?.href ?? ""),
    title: normalizeWhitespace(doc.title ?? ""),
    headings,
    alerts,
    text: collectPageText(doc, isSensitive),
    omitted_count: Math.max(0, candidates.length - selected.length),
    // Ticket 05 fills CAPTCHA/payment iframe flags; iframe reading is out of scope here.
    has_captcha: false,
    has_payment_frame: false,
    iframe_count: 0,
    elements,
  };

  return {
    pageState,
    elementMap: createElementMap(mapEntries),
    redactions: [],
  };
}

/** Shared DOM + open shadow-root DFS walker; return `false` from visit to stop early. */
function walkElements(
  root: ParentNode,
  visit: (element: Element) => boolean | void,
): void {
  const stack: Element[] = [];
  const pushChildren = (parent: ParentNode): void => {
    const children = parent.children;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index] as Element);
    }
  };
  pushChildren(root);
  const rootShadow = (root as Element).shadowRoot;
  if (rootShadow) pushChildren(rootShadow);
  while (stack.length > 0) {
    const element = stack.pop();
    if (!element || element.hasAttribute(OBSERVER_ATTRIBUTE)) continue;
    if (visit(element) === false) return;
    // Push light children first so open shadow-root content is visited first.
    pushChildren(element);
    if (element.shadowRoot) pushChildren(element.shadowRoot);
  }
}

function composedParent(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const parent = element.parentNode;
  if (typeof ShadowRoot !== "undefined" && parent instanceof ShadowRoot) {
    return parent.host;
  }
  return null;
}

/**
 * Shared visibility check: hidden/inert subtrees, display:none, own
 * visibility/collapse, zero opacity (including ancestors), and optional layout box.
 */
function isElementVisible(element: Element, requireLayout = true): boolean {
  const view = element.ownerDocument?.defaultView;
  if (!view) return false;
  for (let node: Element | null = element; node; node = composedParent(node)) {
    if (
      node.hasAttribute("hidden") ||
      node.getAttribute("aria-hidden") === "true" ||
      node.hasAttribute("inert")
    ) {
      return false;
    }
    const style = view.getComputedStyle(node);
    if (style.display === "none" || Number.parseFloat(style.opacity) === 0) {
      return false;
    }
    if (
      node === element &&
      (style.visibility === "hidden" || style.visibility === "collapse")
    ) {
      return false;
    }
  }
  if (!requireLayout) return true;
  const rects = element.getClientRects();
  for (let index = 0; index < rects.length; index += 1) {
    const rect = rects[index];
    if (rect.width > 0 && rect.height > 0) return true;
  }
  return false;
}

function firstRoleToken(element: Element): string {
  const raw = element.getAttribute("role");
  if (!raw) return "";
  const first = raw.trim().toLowerCase().split(/\s+/)[0];
  return first ?? "";
}

function inputTypeOf(element: Element): string {
  const type = (element as HTMLInputElement).type;
  return (type || "text").toLowerCase();
}

function roleOf(
  element: Element,
  tag: string,
  inputType: string | null,
  explicitRole: string,
): string {
  if (explicitRole && explicitRole !== "none" && explicitRole !== "presentation") {
    return explicitRole;
  }
  if (tag === "a" || tag === "area") {
    return element.hasAttribute("href") ? "link" : "generic";
  }
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "textarea") return "textbox";
  if (tag === "select") {
    const size = Number(element.getAttribute("size") ?? "0");
    return element.hasAttribute("multiple") || size > 1 ? "listbox" : "combobox";
  }
  if (tag === "input") {
    switch (inputType) {
      case "checkbox":
        return "checkbox";
      case "radio":
        return "radio";
      case "range":
        return "slider";
      case "number":
        return "spinbutton";
      case "search":
        return "searchbox";
      case "file":
      case "button":
      case "submit":
      case "reset":
      case "image":
        return "button";
      default:
        return "textbox";
    }
  }
  if (isContentEditableHost(element)) return "textbox";
  return "generic";
}

function isContentEditableHost(element: Element): boolean {
  const attr = element.getAttribute("contenteditable");
  if (attr === null) return false;
  const value = attr.trim().toLowerCase();
  return value === "" || value === "true" || value === "plaintext-only";
}

function isInteractiveElement(
  element: Element,
  tag: string,
  inputType: string | null,
  explicitRole: string,
): boolean {
  if (tag === "input") return inputType !== "hidden";
  if (
    tag === "textarea" ||
    tag === "select" ||
    tag === "button" ||
    tag === "summary"
  ) {
    return true;
  }
  if ((tag === "a" || tag === "area") && element.hasAttribute("href")) {
    return true;
  }
  if (isContentEditableHost(element)) return true;
  return explicitRole.length > 0 && INTERACTIVE_ROLES.has(explicitRole);
}

function isFormField(
  element: Element,
  tag: string,
  role: string,
  inputType: string | null,
): boolean {
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    return inputType !== null && !BUTTON_INPUT_TYPES.has(inputType) && inputType !== "hidden";
  }
  if (isContentEditableHost(element)) return true;
  return FORM_FIELD_ROLES.has(role);
}

function isOpenModal(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  if (tag === "dialog") {
    if (!(element as HTMLDialogElement).open) return false;
    // `.open` is also true for modeless show(); only :modal marks showModal().
    return element.matches(":modal");
  }
  const role = firstRoleToken(element);
  return (
    (role === "dialog" || role === "alertdialog") &&
    element.getAttribute("aria-modal") === "true"
  );
}

function isInsideOpenModal(element: Element): boolean {
  for (let node: Element | null = element; node; node = composedParent(node)) {
    if (isOpenModal(node)) return true;
  }
  return false;
}

function isElementInViewport(element: Element, view: Window | null): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const doc = element.ownerDocument;
  const viewportWidth = view?.innerWidth || doc.documentElement?.clientWidth || 0;
  const viewportHeight = view?.innerHeight || doc.documentElement?.clientHeight || 0;
  return (
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < viewportHeight &&
    rect.left < viewportWidth
  );
}

interface VisibleTextOptions {
  followShadowRoots?: boolean;
  maxLength?: number;
  skipElement?: (element: Element) => boolean;
  requireVisibility?: boolean;
}

const DESCRIPTOR_SKIP_TAGS = new Set(["input", "textarea", "select", "option"]);
const DESCRIPTOR_SKIP_ROLES = new Set([
  "textbox",
  "searchbox",
  "spinbutton",
  "combobox",
  "listbox",
]);

/** Exclude value-bearing form controls and editable subtrees from label text. */
function isDescriptorExcluded(element: Element): boolean {
  if (DESCRIPTOR_SKIP_TAGS.has(element.localName.toLowerCase())) return true;
  if (isContentEditableHost(element)) return true;
  return DESCRIPTOR_SKIP_ROLES.has(firstRoleToken(element));
}

/** Shared visible-text extractor for labels, headings/alerts, editors, and page text. */
function collectVisibleText(root: Node, options: VisibleTextOptions = {}): string {
  const chunks: string[] = [];
  const maxLength = options.maxLength ?? Number.POSITIVE_INFINITY;
  const requireVisibility = options.requireVisibility ?? true;
  let collected = 0;

  const appendBoundary = (): void => {
    const last = chunks[chunks.length - 1];
    if (!last || /\s$/.test(last)) return;
    chunks.push(" ");
  };
  const appendText = (value: string): void => {
    if (!value) return;
    if (/^\s+$/.test(value)) {
      appendBoundary();
      return;
    }
    chunks.push(value);
    const meaningful = value.replace(/\s+/g, "");
    collected += meaningful.length + 1;
  };
  const isBlockLike = (element: Element): boolean => {
    const display = element.ownerDocument?.defaultView?.getComputedStyle?.(
      element,
    ).display;
    return (
      typeof display === "string" &&
      display.length > 0 &&
      display !== "none" &&
      display !== "contents" &&
      !display.startsWith("inline")
    );
  };

  const visit = (node: Node): void => {
    if (collected >= maxLength) return;
    if (node.nodeType === NODE_TEXT) {
      appendText(node.nodeValue ?? "");
      return;
    }
    const isElement = node.nodeType === NODE_ELEMENT;
    if (
      !isElement &&
      node.nodeType !== NODE_DOCUMENT &&
      node.nodeType !== NODE_DOCUMENT_FRAGMENT
    ) {
      return;
    }
    let block = false;
    if (isElement) {
      const element = node as Element;
      const tag = element.localName.toLowerCase();
      if (SKIP_TEXT_TAGS.has(tag) || element.hasAttribute(OBSERVER_ATTRIBUTE)) return;
      if (options.skipElement?.(element)) return;
      if (requireVisibility && !isElementVisible(element, false)) return;
      if (tag === "br") {
        appendBoundary();
        return;
      }
      block = isBlockLike(element);
      if (block) appendBoundary();
      if (options.followShadowRoots && element.shadowRoot) {
        visit(element.shadowRoot);
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      visit(child);
      if (collected >= maxLength) break;
    }
    if (block) appendBoundary();
  };

  visit(root);
  return normalizeWhitespace(chunks.join(""));
}

function visibleText(
  element: Element,
  skipElement?: (element: Element) => boolean,
): string {
  return collectVisibleText(element, { skipElement });
}

function buildPageElement(
  candidate: CandidateMeta,
  id: number,
  isSensitive: (element: Element) => boolean,
): PageElement {
  const { element, tag, inputType, role, inViewport } = candidate;
  const sensitive = isSensitive(element);
  const baseLabel = elementBaseLabel(element, tag, inputType, role, isSensitive);
  const checkable = isCheckable(tag, inputType, role);
  const legend = checkable ? fieldsetLegendFor(element) : "";
  const label = legend ? withFieldsetLegend(baseLabel, legend) : baseLabel;
  const optionsInfo = readOptions(element, tag, sensitive);
  const value = readValue(element, tag, inputType, sensitive, isSensitive);
  const checked = readChecked(element, tag, inputType, role);
  const filled = readFilled(element, tag, role, value, checked);
  return {
    id,
    tag,
    role,
    input_type: inputType,
    label,
    value,
    filled,
    checked,
    expanded: readExpanded(element, tag),
    disabled: readDisabled(element),
    required: readRequired(element),
    options: optionsInfo.options,
    options_truncated: optionsInfo.options_truncated,
    in_viewport: inViewport,
    sensitive: null,
    error: null,
  };
}

function isCheckable(tag: string, inputType: string | null, role: string): boolean {
  return (
    (tag === "input" && (inputType === "checkbox" || inputType === "radio")) ||
    CHECKABLE_ROLES.has(role)
  );
}

function rootOf(element: Element): Document | ShadowRoot {
  const root = element.getRootNode();
  if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) return root;
  if (typeof Document !== "undefined" && root instanceof Document) return root;
  return element.ownerDocument;
}

function ariaLabelledByText(element: Element): string {
  const attr = element.getAttribute("aria-labelledby");
  if (!attr) return "";
  const root = rootOf(element);
  const parts: string[] = [];
  for (const id of attr.trim().split(/\s+/)) {
    if (!id) continue;
    const referenced = root.getElementById(id);
    if (!referenced) continue;
    const text =
      collectVisibleText(referenced, {
        skipElement: isDescriptorExcluded,
        requireVisibility: false,
      }) || normalizeWhitespace(referenced.getAttribute("aria-label") ?? "");
    if (text) parts.push(text);
  }
  return parts.join(" ");
}

function labelText(label: Element): string {
  return collectVisibleText(label, { skipElement: isDescriptorExcluded });
}

function labelTextFor(element: Element): string {
  const nativeLabels = (element as HTMLInputElement).labels;
  if (nativeLabels) {
    for (const label of Array.from(nativeLabels)) {
      const text = labelText(label);
      if (text) return text;
    }
  }
  for (let node = composedParent(element); node; node = composedParent(node)) {
    if (node.localName.toLowerCase() === "label") {
      const text = labelText(node);
      if (text) return text;
    }
  }
  const id = element.getAttribute("id");
  if (!id) return "";
  const root = rootOf(element);
  for (const label of Array.from(root.querySelectorAll("label[for]"))) {
    if (label.getAttribute("for") === id) {
      const text = labelText(label);
      if (text) return text;
    }
  }
  return "";
}

function fieldsetLegendFor(element: Element): string {
  for (let node = composedParent(element); node; node = composedParent(node)) {
    if (node.localName.toLowerCase() !== "fieldset") continue;
    for (const child of Array.from(node.children)) {
      if (child.localName.toLowerCase() === "legend") {
        return collectVisibleText(child, {
          skipElement: isDescriptorExcluded,
          requireVisibility: false,
        });
      }
    }
    return "";
  }
  return "";
}

function childImageAlt(element: Element, inputType: string | null): string {
  const tag = element.localName.toLowerCase();
  if (tag === "input" && inputType === "image") {
    return normalizeWhitespace(element.getAttribute("alt") ?? "");
  }
  let alt = "";
  walkElements(element, (node) => {
    if (node.localName.toLowerCase() !== "img") return;
    alt = normalizeWhitespace(node.getAttribute("alt") ?? "");
    if (alt) return false;
  });
  return alt;
}

function buttonValueOf(element: Element, tag: string, inputType: string | null): string {
  if (tag === "button") {
    return normalizeWhitespace((element as HTMLButtonElement).value ?? "");
  }
  if (tag === "input" && inputType !== null && BUTTON_INPUT_TYPES.has(inputType)) {
    return normalizeWhitespace((element as HTMLInputElement).value ?? "");
  }
  return "";
}

/** Evaluate label sources in priority order, stopping at the first non-empty match. */
function firstLabel(
  sources: ReadonlyArray<() => string | null | undefined>,
): string {
  for (const source of sources) {
    const normalized = normalizeWhitespace(source() ?? "");
    if (normalized) return truncateText(normalized, MAX_LABEL_LENGTH);
  }
  return "";
}

function elementBaseLabel(
  element: Element,
  tag: string,
  inputType: string | null,
  role: string,
  isSensitive: (element: Element) => boolean,
): string {
  const textLabelable =
    tag !== "input" &&
    tag !== "textarea" &&
    tag !== "select" &&
    !isContentEditableHost(element) &&
    role !== "textbox" &&
    role !== "searchbox" &&
    role !== "spinbutton" &&
    role !== "listbox";
  return firstLabel([
    () => ariaLabelledByText(element),
    () => element.getAttribute("aria-label"),
    () => labelTextFor(element),
    () => element.getAttribute("placeholder"),
    () => element.getAttribute("title"),
    () => (textLabelable ? visibleText(element, isSensitive) : ""),
    () => childImageAlt(element, inputType),
    () => buttonValueOf(element, tag, inputType),
    () => element.getAttribute("name"),
  ]);
}

function optionLabel(option: HTMLOptionElement): string {
  for (const candidate of [option.label, option.textContent, option.getAttribute("value")]) {
    const text = normalizeWhitespace(candidate ?? "");
    if (text) return text;
  }
  return "";
}

function readOptions(
  element: Element,
  tag: string,
  sensitive: boolean,
): { options: string[] | null; options_truncated: boolean } {
  if (tag !== "select" || sensitive) {
    return { options: null, options_truncated: false };
  }
  return capOptions(Array.from((element as HTMLSelectElement).options).map(optionLabel));
}

function tokenizeSensitiveWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Pure sensitive-word classifier from docs/safety.md (splits camelCase, `_`, `-`). */
export function isSensitiveValueText(value: string): boolean {
  const normalized = ` ${tokenizeSensitiveWords(value).join(" ")} `;
  const withoutPinCode = normalized.replace(/\bpin code\b/g, " ");
  return (
    /\b(?:password|passcode|passwd|pwd|mpin|tpin|pin)\b/.test(withoutPinCode) ||
    /\b(?:otp|one time (?:password|code)|verification code|2fa)\b/.test(normalized) ||
    /\b(?:card (?:number|no)|cvv|cvc|expiry|name on card|upi pin)\b/.test(normalized)
  );
}

interface SensitiveFieldSources {
  type: string | null;
  autocomplete: string | null;
  labelledBy: string;
  ariaLabel: string | null;
  label: string;
  placeholder: string | null;
  name: string | null;
  id: string | null;
}

function isSensitiveFieldDescriptor(sources: SensitiveFieldSources): boolean {
  if ((sources.type ?? "").toLowerCase() === "password") return true;
  const autocompleteTokens = (sources.autocomplete ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (
    autocompleteTokens.some(
      (token) => token.startsWith("cc-") || isSensitiveValueText(token),
    )
  ) {
    return true;
  }
  return [
    sources.labelledBy,
    sources.ariaLabel,
    sources.label,
    sources.placeholder,
    sources.name,
    sources.id,
  ].some(
    (descriptor) =>
      typeof descriptor === "string" &&
      descriptor.length > 0 &&
      isSensitiveValueText(descriptor),
  );
}

/**
 * Conservative pre-Ticket-05 guard: classify from full (uncapped) descriptors
 * before any value, editable text, page text, or select option reads.
 */
function isSensitiveControlElement(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  const role = firstRoleToken(element);
  const isControl =
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    isContentEditableHost(element) ||
    role === "textbox" ||
    role === "searchbox" ||
    role === "spinbutton";
  if (!isControl) return false;
  return isSensitiveFieldDescriptor({
    type: tag === "input" ? inputTypeOf(element) : null,
    autocomplete: element.getAttribute("autocomplete"),
    labelledBy: ariaLabelledByText(element),
    ariaLabel: element.getAttribute("aria-label"),
    label: labelTextFor(element),
    placeholder: element.getAttribute("placeholder"),
    name: element.getAttribute("name"),
    id: element.getAttribute("id"),
  });
}

function selectedOptionsOf(element: Element): HTMLOptionElement[] {
  return Array.from((element as HTMLSelectElement).selectedOptions);
}

function readValue(
  element: Element,
  tag: string,
  inputType: string | null,
  sensitive: boolean,
  isSensitive: (element: Element) => boolean,
): string | null {
  if (sensitive) return null;
  if (tag === "input") {
    if (inputType === null || NON_VALUE_INPUT_TYPES.has(inputType)) return null;
    return truncateText((element as HTMLInputElement).value, MAX_VALUE_LENGTH);
  }
  if (tag === "textarea") {
    return truncateText((element as HTMLTextAreaElement).value, MAX_VALUE_LENGTH);
  }
  if (tag === "select") {
    const selected = selectedOptionsOf(element)
      .map(optionLabel)
      .filter((value) => value.length > 0);
    return truncateText(selected.join(", "), MAX_VALUE_LENGTH);
  }
  if (isContentEditableHost(element)) {
    return truncateText(visibleText(element, isSensitive), MAX_VALUE_LENGTH);
  }
  return null;
}

function readChecked(
  element: Element,
  tag: string,
  inputType: string | null,
  role: string,
): boolean | null {
  if (tag === "input" && (inputType === "checkbox" || inputType === "radio")) {
    return (element as HTMLInputElement).checked;
  }
  if (CHECKABLE_ROLES.has(role)) {
    const ariaChecked = element.getAttribute("aria-checked");
    if (ariaChecked === "true") return true;
    if (ariaChecked === "false") return false;
    if (ariaChecked === "mixed") return null;
    return false;
  }
  return null;
}

function readFilled(
  element: Element,
  tag: string,
  role: string,
  value: string | null,
  checked: boolean | null,
): boolean {
  if (CHECKABLE_ROLES.has(role)) return checked === true;
  if (value === null) return false;
  if (tag === "select") {
    const selected = selectedOptionsOf(element);
    return (
      selected.length > 0 &&
      selected.some((option) => option.value.trim().length > 0)
    );
  }
  return value.length > 0;
}

function readExpanded(element: Element, tag: string): boolean | null {
  const ariaExpanded = element.getAttribute("aria-expanded");
  if (ariaExpanded === "true") return true;
  if (ariaExpanded === "false") return false;
  if (tag === "summary") {
    const parent = composedParent(element);
    if (parent?.localName.toLowerCase() === "details") {
      return (parent as HTMLDetailsElement).open;
    }
  }
  return null;
}

function readDisabled(element: Element): boolean {
  const nativeDisabled = (element as HTMLInputElement).disabled;
  if (typeof nativeDisabled === "boolean" && nativeDisabled) return true;
  if (element.hasAttribute("disabled")) return true;
  if (element.getAttribute("aria-disabled") === "true") return true;
  return element.matches(":disabled");
}

function readRequired(element: Element): boolean {
  const nativeRequired = (element as HTMLInputElement).required;
  return (
    (typeof nativeRequired === "boolean" && nativeRequired) ||
    element.hasAttribute("required") ||
    element.getAttribute("aria-required") === "true"
  );
}

function collectPageText(
  doc: Document,
  isSensitive: (element: Element) => boolean,
): string {
  const text = collectVisibleText(doc, {
    followShadowRoots: true,
    maxLength: MAX_TEXT_COLLECT_LENGTH,
    skipElement: isSensitive,
  });
  return truncateText(text, MAX_PAGE_TEXT_LENGTH);
}
