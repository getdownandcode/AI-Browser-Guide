/**
 * Pure Page Observer (DOM-only, no chrome.* APIs).
 *
 * Walks the top document and open shadow roots, labels visible interactive
 * controls per docs/edges.md, ranks them modal -> viewport -> form fields -> rest,
 * caps/extracts PageState per docs/architecture.md, and returns a fresh
 * Map<id, WeakRef<Element>> for every snapshot.
 */
import type { Action, PageElement, PageState, SensitiveKind } from "./messages";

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

/**
 * Stable page hash for before/after change checks (docs/edges.md).
 * Excludes snapshot_id and other observation-only fields so unchanged pages match.
 */
export function hashPageState(page: PageState, scrollX = 0, scrollY = 0): string {
  const canonical = JSON.stringify([
    page.url,
    page.elements.map((element) => [
      element.role,
      element.label,
      element.value,
      element.checked,
      element.expanded,
    ]),
    page.headings,
    page.alerts,
    page.text,
    scrollX, scrollY,
  ]);
  return hashText(canonical);
}

/** Positions among otherwise identical controls survive snapshot ID changes. */
export function hashAction(action: Action, page: PageState): string {
  const target = page.elements.find((item) => item.id === action.element_id);
  const identity = (item: PageElement) => [item.role, item.label, item.tag, item.input_type];
  let index = 0;
  if (target) {
    for (const item of page.elements) {
      if (item === target) break;
      if (item.role === target.role && item.label === target.label &&
          item.tag === target.tag && item.input_type === target.input_type) index++;
    }
  }
  return hashText(JSON.stringify([
    action.action, target && identity(target), index, action.value, action.direction, page.url,
  ]));
}

function hashText(canonical: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Pick the first non-empty label candidate in docs/edges.md priority order. */
export function chooseLabel(candidates: LabelCandidates): string {
  return firstLabel(LABEL_PRIORITY.map((key) => () => candidates[key]));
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

export type StickySensitiveStore =
  | WeakMap<Element, SensitiveKind>
  | Map<Element, SensitiveKind>;

export interface ObserveOptions {
  snapshotId?: string;
  // Hook point for Ticket 22 (profile redaction).
  profile?: Readonly<Record<string, string>>;
  stickySensitive?: StickySensitiveStore;
}

export interface ObserveResult {
  pageState: PageState;
  elementMap: Map<number, WeakRef<Element>>;
  // Visible button/label targets for hidden <input type="file"> controls.
  triggerMap: Map<number, WeakRef<Element>>;
  redactions: string[];
}

interface CandidateMeta extends RankableCandidate {
  element: Element;
  trigger: Element | null;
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
  const baseUrl = doc.URL ?? doc.location?.href ?? "";
  const visibility = new WeakMap<Element, boolean>();
  const sensitivity = new WeakMap<Element, SensitiveKind | null>();
  const labelForCache = new WeakMap<Document | ShadowRoot, Map<string, Element[]>>();
  const headings: string[] = [];
  const alerts: string[] = [];
  const seenAlerts = new Set<string>();
  const candidates: CandidateMeta[] = [];
  let iframeCount = 0;
  let hasCaptcha = false;
  let hasPaymentFrame = false;

  const getLabelsByFor = (root: Document | ShadowRoot): Map<string, Element[]> => {
    const cached = labelForCache.get(root);
    if (cached) return cached;
    const map = indexLabelsByFor(root);
    labelForCache.set(root, map);
    return map;
  };

  const isVisible = (element: Element): boolean => {
    const cached = visibility.get(element);
    if (cached !== undefined) return cached;
    const visible = isElementVisible(element);
    visibility.set(element, visible);
    return visible;
  };

  const sensitiveKindOf = (element: Element): SensitiveKind | null => {
    const cached = sensitivity.get(element);
    if (cached !== undefined) return cached;
    const kind = readSensitiveKind(element, options.stickySensitive, getLabelsByFor);
    sensitivity.set(element, kind);
    return kind;
  };

  const isSensitiveControl = (element: Element): boolean =>
    isSensitiveTargetControl(element) && sensitiveKindOf(element) !== null;

  walkElements(doc, (element) => {
    const tag = element.localName.toLowerCase();
    // Inspect iframe src hostname/path only; never touch contentDocument/contentWindow.
    if (tag === "iframe") {
      if (!isVisible(element)) return;
      iframeCount += 1;
      const frameFlag = classifyIframeUrl(element.getAttribute("src"), baseUrl);
      if (frameFlag === "captcha") hasCaptcha = true;
      if (frameFlag === "payment") hasPaymentFrame = true;
      return;
    }

    const explicitRole = firstRoleToken(element);
    const inputType = tag === "input" ? inputTypeOf(element) : null;
    const interactive = isInteractiveElement(element, tag, inputType, explicitRole);
    const isHeading = /^h[1-6]$/.test(tag) || explicitRole === "heading";
    const isAlert =
      explicitRole === "alert" ||
      (element.getAttribute("aria-live") ?? "").toLowerCase() === "assertive";

    if (!isHeading && !isAlert && !interactive) return;

    const isFileInput = tag === "input" && inputType === "file";
    const elementVisible = isVisible(element);
    if (!isFileInput && !elementVisible) return;

    if (isHeading && headings.length < MAX_HEADINGS) {
      const headingText = visibleText(element, isSensitiveControl);
      if (headingText) headings.push(headingText);
    }
    if (isAlert && alerts.length < MAX_ALERTS) {
      const alertText = visibleText(element, isSensitiveControl);
      if (alertText && !seenAlerts.has(alertText)) {
        seenAlerts.add(alertText);
        alerts.push(alertText);
      }
    }

    if (!interactive) return;

    const trigger =
      isFileInput && !elementVisible
        ? findFileInputTrigger(element, isVisible, getLabelsByFor)
        : null;
    const role = roleOf(element, tag, inputType, explicitRole);
    candidates.push({
      element,
      trigger,
      tag,
      inputType,
      role,
      inModal: isInsideOpenModal(trigger ?? element),
      inViewport: isElementInViewport(trigger ?? element, view),
      isFormField: isFormField(element, tag, role, inputType),
    });
  });

  // A file picker has one manual-only entry. Its visible trigger must not also
  // appear as an ordinary clickable button (including nested interactive nodes).
  const fileTriggers = new Set(candidates.flatMap(({ trigger }) => trigger ? [trigger] : []));
  const uniqueCandidates = fileTriggers.size === 0 ? candidates : candidates.filter(({ element, trigger }) => {
    if (trigger) return true;
    for (let node: Element | null = element; node; node = composedParent(node)) {
      if (fileTriggers.has(node)) return false;
    }
    return true;
  });
  const selected = rankCandidates(uniqueCandidates).slice(0, MAX_PAGE_ELEMENTS);
  const elements: PageElement[] = [];
  const mapEntries: Array<readonly [number, Element]> = [];
  const triggerEntries: Array<readonly [number, Element]> = [];

  selected.forEach((candidate, index) => {
    const id = index + 1;
    elements.push(
      buildPageElement(
        candidate,
        id,
        sensitiveKindOf,
        isSensitiveControl,
        getLabelsByFor,
      ),
    );
    mapEntries.push([id, candidate.element]);
    if (candidate.trigger) {
      triggerEntries.push([id, candidate.trigger]);
    }
  });

  const pageState: PageState = {
    snapshot_id: snapshotId,
    url: stripUrlQueryAndFragment(baseUrl),
    title: normalizeWhitespace(doc.title ?? ""),
    headings,
    alerts,
    text: collectPageText(doc, isSensitiveControl),
    omitted_count: Math.max(0, uniqueCandidates.length - selected.length),
    has_captcha: hasCaptcha,
    has_payment_frame: hasPaymentFrame,
    iframe_count: iframeCount,
    elements,
  };

  return {
    pageState,
    elementMap: createElementMap(mapEntries),
    triggerMap: createElementMap(triggerEntries),
    redactions: [],
  };
}

/** Recheck frame metadata without reading controls or entering an iframe. */
export function readVisibleFrameFlags(doc: Document): { has_captcha: boolean; has_payment_frame: boolean } {
  const flags = { has_captcha: false, has_payment_frame: false };
  walkElements(doc, (element) => {
    if (element.localName.toLowerCase() !== "iframe" || !isElementVisible(element)) return;
    const kind = classifyIframeUrl(element.getAttribute("src"), doc.URL ?? doc.location?.href ?? "");
    if (kind === "captcha") flags.has_captcha = true;
    if (kind === "payment") flags.has_payment_frame = true;
  });
  return flags;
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

export function composedParent(element: Element): Element | null {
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
export function isElementVisible(element: Element, requireLayout = true): boolean {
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

const VALUE_CONTROL_TAGS = new Set(["input", "textarea", "select"]);
const SENSITIVE_CONTROL_ROLES = new Set(["textbox", "searchbox", "spinbutton"]);
const DESCRIPTOR_SKIP_ROLES = new Set([
  ...SENSITIVE_CONTROL_ROLES,
  "combobox",
  "listbox",
]);

function isSensitiveTargetControl(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  return (
    VALUE_CONTROL_TAGS.has(tag) ||
    isContentEditableHost(element) ||
    SENSITIVE_CONTROL_ROLES.has(firstRoleToken(element))
  );
}

/** Exclude value-bearing form controls and editable subtrees from label text. */
function isDescriptorExcluded(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  return (
    VALUE_CONTROL_TAGS.has(tag) ||
    tag === "option" ||
    isContentEditableHost(element) ||
    DESCRIPTOR_SKIP_ROLES.has(firstRoleToken(element))
  );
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

type LabelForLookup = (root: Document | ShadowRoot) => Map<string, Element[]>;

function indexLabelsByFor(root: Document | ShadowRoot): Map<string, Element[]> {
  const map = new Map<string, Element[]>();
  for (const label of Array.from(root.querySelectorAll("label[for]"))) {
    const targetId = label.getAttribute("for");
    if (!targetId) continue;
    const list = map.get(targetId);
    if (list) list.push(label);
    else map.set(targetId, [label]);
  }
  return map;
}

function buildPageElement(
  candidate: CandidateMeta,
  id: number,
  sensitiveKindOf: (element: Element) => SensitiveKind | null,
  isSensitiveControl: (element: Element) => boolean,
  getLabelsByFor: LabelForLookup,
): PageElement {
  const { element, tag, inputType, role, inViewport } = candidate;
  const sensitiveKind = sensitiveKindOf(element);
  const sensitive = sensitiveKind !== null;
  const baseLabel = elementBaseLabel(
    element,
    tag,
    inputType,
    role,
    isSensitiveControl,
    getLabelsByFor,
  );
  const checkable = isCheckable(tag, inputType, role);
  const legend = checkable ? fieldsetLegendFor(element) : "";
  const label = legend ? withFieldsetLegend(baseLabel, legend) : baseLabel;
  const optionsInfo = readOptions(element, tag, sensitive);
  const value = readValue(element, tag, inputType, sensitive, isSensitiveControl);
  const checked = readChecked(element, tag, inputType, role);
  // A file picker exposes attachment presence only, never a filename or fake path.
  const filled = !sensitive && tag === "input" && inputType === "file"
    ? ((element as HTMLInputElement).files?.length ?? 0) > 0
    : readFilled(element, tag, role, value, checked);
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
    sensitive: sensitiveKind,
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

function ariaLabelledByElements(element: Element): Element[] {
  const attr = element.getAttribute("aria-labelledby");
  if (!attr) return [];
  const root = rootOf(element);
  const elements: Element[] = [];
  for (const id of attr.trim().split(/\s+/)) {
    if (!id) continue;
    const referenced = root.getElementById(id);
    if (referenced) elements.push(referenced);
  }
  return elements;
}

function ariaLabelledByText(element: Element): string {
  const parts: string[] = [];
  for (const referenced of ariaLabelledByElements(element)) {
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

function labelsFor(element: Element, getLabelsByFor: LabelForLookup): Element[] {
  const collected: Element[] = [];
  const seen = new Set<Element>();
  const add = (label: Element): void => {
    if (seen.has(label)) return;
    seen.add(label);
    collected.push(label);
  };
  const nativeLabels = (element as HTMLInputElement).labels;
  if (nativeLabels) {
    for (const label of Array.from(nativeLabels)) add(label);
  }
  for (let node = composedParent(element); node; node = composedParent(node)) {
    if (node.localName.toLowerCase() === "label") add(node);
  }
  const id = element.getAttribute("id");
  if (id) {
    const indexed = getLabelsByFor(rootOf(element)).get(id);
    if (indexed) {
      for (const label of indexed) add(label);
    }
  }
  return collected;
}

function labelTextFor(element: Element, getLabelsByFor: LabelForLookup): string {
  for (const label of labelsFor(element, getLabelsByFor)) {
    const text = labelText(label);
    if (text) return text;
  }
  return "";
}

const FILE_TRIGGER_PATTERN = /\b(?:upload|attach|choose|browse|resume|cv|file|select)\b/i;
const GENERIC_FORM_BUTTON_PATTERN =
  /\b(?:submit|cancel|save|close|delete|remove|reset|pay|buy|send|confirm|ok|next|back)\b/i;

function isFileTriggerButton(element: Element): boolean {
  const tag = element.localName.toLowerCase();
  if (tag === "button") return true;
  if (tag === "input") return BUTTON_INPUT_TYPES.has(inputTypeOf(element));
  return firstRoleToken(element) === "button";
}

function findFileInputTrigger(
  element: Element,
  isVisible: (node: Element) => boolean,
  getLabelsByFor: LabelForLookup,
): Element | null {
  for (const label of labelsFor(element, getLabelsByFor)) {
    if (isVisible(label)) return label;
  }
  for (const referenced of ariaLabelledByElements(element)) {
    if (referenced !== element && isVisible(referenced)) return referenced;
  }

  const parent = composedParent(element);
  if (!parent) return null;
  const parentTag = parent.localName.toLowerCase();
  if (parentTag === "body" || parentTag === "html") return null;

  const candidateButtons: Array<{ node: Element; text: string }> = [];
  walkElements(parent, (node) => {
    if (node === element || !isFileTriggerButton(node) || !isVisible(node)) return;
    const text = [
      node.getAttribute("aria-label"),
      node.getAttribute("title"),
      buttonValueOf(node, node.localName.toLowerCase(), inputTypeOf(node)),
      collectVisibleText(node, { skipElement: isDescriptorExcluded }),
    ]
      .filter(Boolean)
      .join(" ");
    candidateButtons.push({ node, text });
  });
  const matching = candidateButtons.find(({ text }) => FILE_TRIGGER_PATTERN.test(text));
  if (matching) return matching.node;
  if (
    candidateButtons.length === 1 &&
    parentTag !== "form" &&
    !GENERIC_FORM_BUTTON_PATTERN.test(candidateButtons[0].text)
  ) {
    return candidateButtons[0].node;
  }
  return null;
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
  maxLength = MAX_LABEL_LENGTH,
): string {
  for (const source of sources) {
    const normalized = normalizeWhitespace(source() ?? "");
    if (normalized) return truncateText(normalized, maxLength);
  }
  return "";
}

// Use the complete label, not the model's 80-character truncation. A button's
// name or submission value alone is not an accessible label for an icon.
export function readConfirmLabel(element: Element): string {
  const tag = element.localName;
  const inputType = tag === "input" ? inputTypeOf(element) : null;
  return firstLabel([
    () => ariaLabelledByText(element),
    () => element.getAttribute("aria-label"),
    () => labelTextFor(element, (root) => {
      const id = element.getAttribute("id");
      if (!id) return new Map();
      const labels = Array.from(root.querySelectorAll("label[for]"))
        .filter((label) => label.getAttribute("for") === id);
      return new Map([[id, labels]]);
    }),
    () => element.getAttribute("placeholder"),
    () => element.getAttribute("title"),
    () => visibleText(element, isDescriptorExcluded),
    () => childImageAlt(element, inputType),
    // For these input types only, the value ATTRIBUTE renders as the button caption.
    () => tag === "input" && /^(button|reset|submit)$/.test(inputType ?? "")
      ? element.getAttribute("value")
      : "",
    () => tag === "input" && !BUTTON_INPUT_TYPES.has(inputType ?? "")
      ? element.getAttribute("name")
      : "",
  ], Number.POSITIVE_INFINITY);
}

function elementBaseLabel(
  element: Element,
  tag: string,
  inputType: string | null,
  role: string,
  isSensitive: (element: Element) => boolean,
  getLabelsByFor: LabelForLookup,
): string {
  const textLabelable =
    !VALUE_CONTROL_TAGS.has(tag) &&
    !isContentEditableHost(element) &&
    !SENSITIVE_CONTROL_ROLES.has(role) &&
    role !== "listbox";
  return firstLabel([
    () => ariaLabelledByText(element),
    () => element.getAttribute("aria-label"),
    () => labelTextFor(element, getLabelsByFor),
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

const CAPTCHA_WIDGET_CLASSES = new Set(["g-recaptcha", "h-captcha", "cf-turnstile"]);
const CAPTCHA_IFRAME_DOMAINS = ["recaptcha.net", "hcaptcha.com", "challenges.cloudflare.com"];
const PAYMENT_IFRAME_DOMAINS = ["razorpay.com", "stripe.com", "payu.in", "paypal.com"];

const CARD_PATTERN = /\b(?:card (?:number|no)|cvv|cvc|expiry|name on card|upi pin)\b/;
const OTP_PATTERN = /\b(?:otp|one time (?:password|code)|verification code|2fa)\b/;
const QUALIFIED_PIN_CODE_PATTERN = /\b(?:m|t|atm) pin code\b/;
const PASSWORD_PATTERN = /\b(?:password|passcode|passwd|pwd|mpin|tpin|pin)\b/;

function matchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Visible iframe hostname/path classifier from docs/safety.md.
 * Checks src URL only — never reads inside cross-origin or same-origin iframes.
 */
export function classifyIframeUrl(
  rawSrc: string | null | undefined,
  baseUrl?: string,
): "captcha" | "payment" | null {
  if (!rawSrc) return null;
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(rawSrc, baseUrl) : new URL(rawSrc);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const pathname = parsed.pathname.toLowerCase();
  if (
    matchesDomain(hostname, "google.com") &&
    (pathname === "/recaptcha" || pathname.startsWith("/recaptcha/"))
  ) {
    return "captcha";
  }
  if (CAPTCHA_IFRAME_DOMAINS.some((domain) => matchesDomain(hostname, domain))) {
    return "captcha";
  }
  if (PAYMENT_IFRAME_DOMAINS.some((domain) => matchesDomain(hostname, domain))) {
    return "payment";
  }
  return null;
}

function tokenizeSensitiveWords(value: string): string[] {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-zA-Z])([0-9])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function normalizeSensitiveTokens(value: string): string {
  const words = tokenizeSensitiveWords(value).join(" ");
  return ` ${words} `
    .replace(/\bpass word\b/g, "password")
    .replace(/\bpass code\b/g, "passcode");
}

function classifyNormalizedDescriptors(
  descriptors: readonly string[],
  autocompleteTokens: readonly string[],
  isInput: boolean,
  inputType: string | null,
): SensitiveKind | null {
  // Specificity order: captcha -> card -> otp (inputs only) -> password (excluding pin code/pincode).
  if (descriptors.some((text) => text.toLowerCase().includes("captcha"))) {
    return "captcha";
  }
  if (autocompleteTokens.some((token) => token.startsWith("cc-"))) {
    return "card";
  }
  const tokenized = descriptors.map(normalizeSensitiveTokens);
  if (tokenized.some((text) => CARD_PATTERN.test(text))) {
    return "card";
  }
  if (isInput) {
    if (autocompleteTokens.includes("one-time-code")) {
      return "otp";
    }
    if (tokenized.some((text) => OTP_PATTERN.test(text))) {
      return "otp";
    }
  }
  if ((inputType ?? "").toLowerCase() === "password") return "password";
  if (
    autocompleteTokens.some(
      (token) => token === "current-password" || token === "new-password",
    )
  ) {
    return "password";
  }
  if (
    tokenized.some(
      (text) =>
        QUALIFIED_PIN_CODE_PATTERN.test(text) ||
        PASSWORD_PATTERN.test(text.replace(/\bpin code\b/g, " ")),
    )
  ) {
    return "password";
  }
  return null;
}

/**
 * Deterministic sensitive-field text classifier matching docs/safety.md.
 * Priority: captcha -> card -> otp (inputs only) -> password (excluding "pin code"/"pincode").
 */
export function classifySensitiveText(
  value: string,
  isInput = true,
): SensitiveKind | null {
  return classifyNormalizedDescriptors([value], [], isInput, null);
}

/** Pure sensitive-word boolean helper (kept for backwards compatibility with Ticket 04 tests). */
export function isSensitiveValueText(value: string): boolean {
  return classifySensitiveText(value, true) !== null;
}

function isInsideCaptchaWidget(element: Element): boolean {
  for (let node: Element | null = element; node; node = composedParent(node)) {
    const rawClass = node.getAttribute("class");
    if (!rawClass) continue;
    const classes = rawClass.trim().split(/\s+/);
    if (classes.some((name) => CAPTCHA_WIDGET_CLASSES.has(name))) return true;
  }
  return false;
}

/**
 * Classify from full (uncapped) descriptors before any value, editable text,
 * page text, or select option reads. Captcha widget containers mark any descendant.
 */
function classifySensitiveElement(
  element: Element,
  getLabelsByFor: LabelForLookup,
): SensitiveKind | null {
  if (isInsideCaptchaWidget(element)) return "captcha";
  if (!isSensitiveTargetControl(element)) return null;
  const tag = element.localName.toLowerCase();
  const autocompleteTokens = (element.getAttribute("autocomplete") ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const descriptors = [
    ariaLabelledByText(element),
    element.getAttribute("aria-label"),
    labelTextFor(element, getLabelsByFor),
    element.getAttribute("placeholder"),
    element.getAttribute("name"),
    element.getAttribute("id"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  return classifyNormalizedDescriptors(
    descriptors,
    autocompleteTokens,
    tag === "input",
    tag === "input" ? inputTypeOf(element) : null,
  );
}

/** Re-check current control metadata only, and retain any detected sensitivity for this node. */
export function readSensitiveKind(
  element: Element,
  stickySensitive?: StickySensitiveStore,
  getLabelsByFor: LabelForLookup = indexLabelsByFor,
): SensitiveKind | null {
  const sticky = stickySensitive?.get(element);
  if (sticky !== undefined) return sticky;
  const kind = classifySensitiveElement(element, getLabelsByFor);
  if (kind !== null) stickySensitive?.set(element, kind);
  return kind;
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

export function readDisabled(element: Element): boolean {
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
