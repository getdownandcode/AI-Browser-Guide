import { test } from "node:test";
import assert from "node:assert/strict";
import { isRestrictedUrl } from "../src/core/restricted-urls.ts";
import {
  MAX_ALERTS,
  MAX_HEADINGS,
  MAX_LABEL_LENGTH,
  MAX_OPTIONS,
  MAX_PAGE_ELEMENTS,
  MAX_PAGE_TEXT_LENGTH,
  MAX_VALUE_LENGTH,
  capOptions,
  chooseLabel,
  createElementMap,
  createSnapshotId,
  isSensitiveValueText,
  normalizeWhitespace,
  observe,
  rankCandidates,
  stripUrlQueryAndFragment,
  truncateText,
  withFieldsetLegend,
} from "../src/core/page-observer.ts";
import {
  MAX_TEXT_LENGTH,
  isTrustedExtensionSender,
  isValidRunId,
  validateMessage,
  validateMessageForRun,
} from "../src/core/messages.ts";

test("isRestrictedUrl allows ordinary http(s) web pages", () => {
  const allowed = [
    "https://example.com",
    "http://example.com/path?query=1#section",
    "http://localhost:5173/form",
    "https://docs.google.com/forms/d/e/abc/viewform",
    "https://mail.google.com/mail/u/0/",
    "https://chrome.google.com/other",
    "https://chromewebstore.google.com.evil.example/",
    "https://example.com/not-a-pdf?file=report.pdf",
    "https://example.com/pdf-viewer",
  ];

  for (const url of allowed) {
    assert.equal(isRestrictedUrl(url), false, `expected allowed: ${url}`);
  }
});

test("isRestrictedUrl rejects browser-internal, extension, file, and bad URLs", () => {
  const restricted = [
    "chrome://extensions",
    "chrome://newtab/",
    "chrome-extension://abcdefghijklmnop/sidepanel.html",
    "about:blank",
    "file:///Users/me/page.html",
    "",
    "   ",
    "not a url",
    undefined,
    null,
    "javascript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "view-source:https://example.com",
  ];

  for (const url of restricted) {
    assert.equal(isRestrictedUrl(url), true, `expected restricted: ${String(url)}`);
  }
});

test("isRestrictedUrl rejects Chrome Web Store and PDF URLs", () => {
  const restricted = [
    "https://chromewebstore.google.com/",
    "https://chromewebstore.google.com/detail/abc",
    "https://chrome.google.com/webstore",
    "https://chrome.google.com/webstore/",
    "https://chrome.google.com/webstore/category/extensions",
    "https://chrome.google.com/WEBSTORE/detail/x",
    "https://example.com/file.pdf",
    "https://example.com/file.PDF",
    "https://example.com/docs/report.pdf?download=1#page=2",
    "http://localhost:5173/sample.pdf",
    "chrome://pdf-viewer/index.html",
    "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?file=https://example.com/a.pdf",
  ];

  for (const url of restricted) {
    assert.equal(isRestrictedUrl(url), true, `expected restricted: ${url}`);
  }
});

test("validateMessage accepts valid messages from every channel", () => {
  const validState = {
    type: "STATE_UPDATED",
    run_id: 1,
    status: "waiting_user",
    reason: "guide_action",
    pause_reason: null,
    amber_warning: false,
    message: "Click the search field",
    ui_log: ["Step 1: click search"],
    pending_confirm: null,
    last_error: null,
  };
  const binding = {
    run_id: 1,
    snapshot_id: "s1",
    element_id: 4,
    url: "https://example.com",
    fingerprint: "button|submit",
  };
  const action = { snapshot_id: "s1", action: "click", element_id: 4 };
  const pageElement = {
    id: 1,
    tag: "input",
    role: "textbox",
    input_type: "text",
    label: "From",
    value: "",
    filled: false,
    checked: null,
    expanded: null,
    disabled: false,
    required: true,
    options: null,
    options_truncated: false,
    in_viewport: true,
    sensitive: null,
    error: null,
  };
  const pageState = {
    snapshot_id: "s1",
    url: "https://example.com/path",
    title: "Example",
    headings: ["Book tickets"],
    alerts: ["Date is required"],
    text: "Step 1 of 3",
    omitted_count: 0,
    has_captcha: false,
    has_payment_frame: false,
    iframe_count: 0,
    elements: [pageElement],
  };

  const validMessages = [
    { type: "START_TASK", goal: "Fill the form", mode: "guide", run_id: 1 },
    { type: "SET_MODE", mode: "do", run_id: 1 },
    { type: "PAUSE", run_id: 1 },
    { type: "RESUME", run_id: 2 },
    { type: "STOP", run_id: 1 },
    { type: "USER_REPLY", text: "Use the Friday bus", run_id: 1 },
    { type: "CONTINUE", run_id: 1 },
    { type: "CONFIRM", decision: "approve", run_id: 1 },
    { type: "GET_STATE", run_id: 1 },
    { type: "TEST_PING_ACTIVE_TAB", run_id: 1 },
    { type: "TEST_OBSERVE_ACTIVE_TAB", run_id: 1 },
    validState,
    { ...validState, pending_confirm: binding },
    { type: "TEST_PING_RESULT", run_id: 1, result: "connected" },
    {
      type: "TEST_OBSERVE_RESULT",
      run_id: 1,
      result: "connected",
      count: 1,
      omitted_count: 0,
    },
    { type: "PING", run_id: 1 },
    { type: "OBSERVE", snapshot_id: "s1", sticky_sensitive_ids: [2, 3], run_id: 1 },
    { type: "TEST_OBSERVE", snapshot_id: "s1", run_id: 1 },
    { type: "TEST_OBSERVE_COUNT", count: 3, omitted_count: 1, run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action, amber_warning: true, run_id: 1 },
    { type: "ACT", snapshot_id: "s1", action, resolved_value: null, run_id: 1 },
    { type: "CLEAR_CURSOR", run_id: 1 },
    { type: "CHECK_CONFIRM_TARGET", binding, run_id: 1 },
    { type: "PONG", run_id: 1 },
    {
      type: "PAGE_STATE",
      page_state: pageState,
      redaction_notes: ["email redacted"],
      run_id: 1,
    },
    { type: "GUIDE_EVENT", event: "url_changed", snapshot_id: "s1", run_id: 1 },
    {
      type: "ACTION_RESULT",
      success: false,
      error: "occluded",
      state_changed: false,
      target_label: "Search",
      run_id: 1,
    },
    {
      type: "ACTION_RESULT",
      success: true,
      error: null,
      state_changed: true,
      target_label: "Search",
      run_id: 1,
    },
  ];

  for (const message of validMessages) {
    const result = validateMessage(message);
    assert.equal(result.ok, true, `expected valid: ${message.type}`);
    if (result.ok) {
      assert.equal(result.message.type, message.type);
    }
  }
});

test("validateMessage rejects missing or invalid run_id values", () => {
  const invalidRunIds = [
    undefined,
    null,
    "",
    "   ",
    "1",
    " 1 ",
    "run-1",
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    true,
    {},
    [],
  ];

  for (const runId of invalidRunIds) {
    const result = validateMessage({ type: "PING", run_id: runId });
    assert.equal(result.ok, false, `expected invalid run_id: ${String(runId)}`);
  }

  assert.equal(validateMessage({ type: "PING" }).ok, false);
  assert.equal(isValidRunId(0), true);
  assert.equal(isValidRunId(7), true);
  assert.equal(isValidRunId(-1), false);
  assert.equal(isValidRunId(1.5), false);
  assert.equal(isValidRunId("run-1"), false);
  assert.equal(isValidRunId(Number.NaN), false);
});

test("validateMessage rejects unknown types and non-object messages", () => {
  assert.equal(validateMessage({ type: "WAIT", run_id: 1 }).ok, false);
  assert.equal(validateMessage({ type: 42, run_id: 1 }).ok, false);
  assert.equal(validateMessage({ run_id: 1 }).ok, false);
  assert.equal(validateMessage(null).ok, false);
  assert.equal(validateMessage("PING").ok, false);
  assert.equal(validateMessage([]).ok, false);
});

test("validateMessage rejects malformed payloads", () => {
  const validState = {
    type: "STATE_UPDATED",
    run_id: 1,
    status: "idle",
    reason: null,
    pause_reason: null,
    amber_warning: false,
    message: null,
    ui_log: [],
    pending_confirm: null,
    last_error: null,
  };

  const invalidMessages = [
    { type: "START_TASK", goal: "   ", mode: "guide", run_id: 1 },
    { type: "START_TASK", goal: "a".repeat(MAX_TEXT_LENGTH + 1), mode: "guide", run_id: 1 },
    { type: "START_TASK", goal: "Goal", mode: "fast", run_id: 1 },
    { type: "START_TASK", goal: 42, mode: "guide", run_id: 1 },
    { type: "SET_MODE", mode: "auto", run_id: 1 },
    { type: "USER_REPLY", text: 42, run_id: 1 },
    { type: "USER_REPLY", text: "a".repeat(MAX_TEXT_LENGTH + 1), run_id: 1 },
    { type: "CONFIRM", decision: "maybe", run_id: 1 },
    { ...validState, status: "busy" },
    { ...validState, reason: "nope" },
    { ...validState, pause_reason: "nope" },
    { ...validState, amber_warning: "no" },
    { ...validState, message: 42 },
    { ...validState, ui_log: [42] },
    { ...validState, pending_confirm: { run_id: 1 } },
    { ...validState, last_error: 42 },
    { type: "TEST_PING_RESULT", result: "ok", run_id: 1 },
    { type: "TEST_OBSERVE", snapshot_id: 5, run_id: 1 },
    { type: "TEST_OBSERVE_COUNT", count: -1, omitted_count: 0, run_id: 1 },
    { type: "TEST_OBSERVE_COUNT", count: 0, omitted_count: 1.5, run_id: 1 },
    { type: "TEST_OBSERVE_COUNT", count: "0", omitted_count: 0, run_id: 1 },
    {
      type: "TEST_OBSERVE_RESULT",
      result: "ok",
      count: 0,
      omitted_count: 0,
      run_id: 1,
    },
    {
      type: "TEST_OBSERVE_RESULT",
      result: "connected",
      count: -1,
      omitted_count: 0,
      run_id: 1,
    },
    {
      type: "TEST_OBSERVE_RESULT",
      result: "connected",
      count: 0,
      omitted_count: 1.5,
      run_id: 1,
    },
    { type: "OBSERVE", snapshot_id: 5, sticky_sensitive_ids: [], run_id: 1 },
    { type: "OBSERVE", snapshot_id: "s1", sticky_sensitive_ids: ["1"], run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action: { snapshot_id: "s1", action: "hover" }, amber_warning: false, run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action: { snapshot_id: "s1", action: "click" }, amber_warning: "no", run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action: { snapshot_id: "s1", action: "click", element_id: 1.5 }, amber_warning: false, run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action: { snapshot_id: "s1", action: "type", value: "a".repeat(MAX_TEXT_LENGTH + 1) }, amber_warning: false, run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action: { snapshot_id: "s1", action: "click", risk: "critical" }, amber_warning: false, run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action: { snapshot_id: "s1", action: "scroll", direction: "left" }, amber_warning: false, run_id: 1 },
    { type: "ACT", snapshot_id: "s1", action: { snapshot_id: "s1", action: "type" }, resolved_value: 5, run_id: 1 },
    { type: "CHECK_CONFIRM_TARGET", binding: { run_id: 1, snapshot_id: "s1", element_id: 2, url: "https://example.com" }, run_id: 1 },
    { type: "PAGE_STATE", page_state: { snapshot_id: "s1", url: "https://example.com" }, redaction_notes: [], run_id: 1 },
    { type: "PAGE_STATE", page_state: { snapshot_id: "s1", url: "https://example.com", title: "x" }, redaction_notes: "none", run_id: 1 },
    {
      type: "PAGE_STATE",
      page_state: {
        snapshot_id: "s1",
        url: "https://example.com",
        title: "Example",
        headings: [],
        alerts: [],
        text: "",
        omitted_count: 0,
        has_captcha: false,
        has_payment_frame: false,
        iframe_count: 0,
        elements: [
          {
            id: 1,
            tag: "input",
            role: "textbox",
            input_type: "text",
            label: "From",
            value: "",
            filled: false,
            checked: null,
            expanded: null,
            disabled: false,
            required: false,
            options: null,
            options_truncated: false,
            in_viewport: true,
            sensitive: "unknown",
            error: null,
          },
        ],
      },
      redaction_notes: [],
      run_id: 1,
    },
    { type: "GUIDE_EVENT", event: "clicked", snapshot_id: "s1", run_id: 1 },
    { type: "GUIDE_EVENT", event: "acted", snapshot_id: 5, run_id: 1 },
    { type: "ACTION_RESULT", success: true, error: null, target_label: null, run_id: 1 },
    { type: "ACTION_RESULT", success: true, error: 5, state_changed: false, target_label: null, run_id: 1 },
    { type: "ACTION_RESULT", success: false, error: "made_up_error", state_changed: false, target_label: null, run_id: 1 },
  ];

  for (const message of invalidMessages) {
    assert.equal(validateMessage(message).ok, false, `expected invalid: ${JSON.stringify(message)}`);
  }
});

test("validateMessageForRun matches run_id exactly", () => {
  const pong = { type: "PONG", run_id: 7 };

  assert.equal(validateMessageForRun(pong, 7).ok, true);
  assert.equal(validateMessageForRun(pong, 8).ok, false);
  assert.equal(validateMessageForRun({ type: "PONG", run_id: "7" }, 7).ok, false);
  assert.equal(validateMessageForRun({ type: "NOPE", run_id: 7 }, 7).ok, false);
});

test("validateMessage enforces 500-char boundary limits", () => {
  const maxText = "a".repeat(MAX_TEXT_LENGTH);
  assert.equal(
    validateMessage({ type: "START_TASK", goal: maxText, mode: "guide", run_id: 1 }).ok,
    true,
  );
  assert.equal(
    validateMessage({ type: "USER_REPLY", text: maxText, run_id: 1 }).ok,
    true,
  );
  assert.equal(
    validateMessage({
      type: "GUIDE",
      snapshot_id: "s1",
      action: { snapshot_id: "s1", action: "type", value: maxText },
      amber_warning: false,
      run_id: 1,
    }).ok,
    true,
  );
});

test("isTrustedExtensionSender allows only own extension context without a tab", () => {
  const extId = "abcdefghijklmnop";
  assert.equal(isTrustedExtensionSender({ id: extId }, extId), true);
  assert.equal(isTrustedExtensionSender({ id: extId, tab: undefined }, extId), true);
  assert.equal(isTrustedExtensionSender({ id: extId, tab: { id: 1 } }, extId), false);
  assert.equal(isTrustedExtensionSender({ id: "other-extension" }, extId), false);
  assert.equal(isTrustedExtensionSender({}, extId), false);
  assert.equal(isTrustedExtensionSender(undefined, extId), false);
});

test("stripUrlQueryAndFragment removes query strings and fragments", () => {
  assert.equal(
    stripUrlQueryAndFragment("https://site.com/path?utm=1#hero"),
    "https://site.com/path",
  );
  assert.equal(
    stripUrlQueryAndFragment("http://localhost:5173/form?query=1#section"),
    "http://localhost:5173/form",
  );
  assert.equal(
    stripUrlQueryAndFragment("https://site.com/path#frag?notquery"),
    "https://site.com/path",
  );
  assert.equal(stripUrlQueryAndFragment("https://site.com/path?"), "https://site.com/path");
  assert.equal(stripUrlQueryAndFragment("https://site.com/path"), "https://site.com/path");
  assert.equal(
    stripUrlQueryAndFragment(" https://site.com/a%3Fb?x=1 "),
    "https://site.com/a%3Fb",
  );
});

test("PageState caps, truncation and whitespace normalization match the contract", () => {
  assert.equal(MAX_PAGE_ELEMENTS, 150);
  assert.equal(MAX_LABEL_LENGTH, 80);
  assert.equal(MAX_VALUE_LENGTH, 80);
  assert.equal(MAX_OPTIONS, 30);
  assert.equal(MAX_HEADINGS, 10);
  assert.equal(MAX_ALERTS, 5);
  assert.equal(MAX_PAGE_TEXT_LENGTH, 2000);

  assert.equal(truncateText("a".repeat(95), MAX_LABEL_LENGTH), "a".repeat(80));
  assert.equal(truncateText("short", MAX_VALUE_LENGTH), "short");
  assert.equal(normalizeWhitespace("  A\n\t  B   C  "), "A B C");
});

test("chooseLabel follows docs/edges.md priority and truncates at 80 chars", () => {
  const candidates = {
    labelledBy: "Labelled by",
    ariaLabel: "Aria label",
    label: "Label text",
    placeholder: "Placeholder",
    title: "Title text",
    text: "Visible text",
    imgAlt: "Alt text",
    buttonValue: "Button value",
    name: "field_name",
  };
  const keys = [
    "labelledBy",
    "ariaLabel",
    "label",
    "placeholder",
    "title",
    "text",
    "imgAlt",
    "buttonValue",
    "name",
  ] as const;

  for (const key of keys) {
    assert.equal(chooseLabel(candidates), candidates[key], `expected ${key}`);
    delete candidates[key];
  }
  assert.equal(chooseLabel({}), "");
  assert.equal(chooseLabel({ label: "   ", name: "  Field\n\tName  " }), "Field Name");

  const long = "x".repeat(100);
  assert.equal(chooseLabel({ label: long }).length, 80);
  assert.equal(chooseLabel({ placeholder: long }).length, 80);
});

test("withFieldsetLegend prefixes radio/checkbox labels and caps at 80 chars", () => {
  assert.equal(withFieldsetLegend("Express", "Delivery"), "Delivery: Express");
  assert.equal(withFieldsetLegend("Express", "   "), "Express");
  assert.equal(withFieldsetLegend("", "Delivery"), "Delivery");
  assert.equal(withFieldsetLegend("", ""), "");
  assert.equal(withFieldsetLegend("  Express\n delivery ", "  Delivery   mode "), "Delivery mode: Express delivery");

  const prefixed = withFieldsetLegend("a".repeat(80), "Delivery");
  assert.equal(prefixed.length, 80);
  assert.ok(prefixed.startsWith("Delivery: "));
});

test("capOptions keeps 30 labels and flags truncation", () => {
  const thirty = Array.from({ length: 30 }, (_, index) => `Option ${index + 1}`);
  const exact = capOptions(thirty);
  assert.equal(exact.options.length, 30);
  assert.equal(exact.options_truncated, false);
  assert.equal(exact.options[29], "Option 30");

  const thirtyOne = [...thirty, "Option 31"];
  const overflow = capOptions(thirtyOne);
  assert.equal(overflow.options.length, 30);
  assert.equal(overflow.options_truncated, true);
  assert.equal(overflow.options[29], "Option 30");
  assert.equal(thirtyOne.length, 31);

  const long = capOptions(["x".repeat(100)]);
  assert.equal(long.options[0].length, 80);

  const withBlank = capOptions(Array.from({ length: 31 }, (_, index) => (index === 0 ? "" : `Item ${index}`)));
  assert.equal(withBlank.options.length, 30);
  assert.equal(withBlank.options_truncated, true);
});

test("rankCandidates orders modal -> viewport -> form fields -> rest stably", () => {
  const candidates = [
    { id: "rest", inModal: false, inViewport: false, isFormField: false },
    { id: "field", inModal: false, inViewport: false, isFormField: true },
    { id: "viewport-rest-a", inModal: false, inViewport: true, isFormField: false },
    { id: "viewport-field-a", inModal: false, inViewport: true, isFormField: true },
    { id: "modal-field", inModal: true, inViewport: false, isFormField: true },
    { id: "modal-rest", inModal: true, inViewport: false, isFormField: false },
    { id: "viewport-rest-b", inModal: false, inViewport: true, isFormField: false },
    { id: "field-b", inModal: false, inViewport: false, isFormField: true },
  ];
  const ranked = rankCandidates(candidates).map((candidate) => candidate.id);
  assert.deepEqual(ranked, [
    "modal-field",
    "modal-rest",
    "viewport-field-a",
    "viewport-rest-a",
    "viewport-rest-b",
    "field",
    "field-b",
    "rest",
  ]);
  assert.equal(rankCandidates(candidates)[0].id, "modal-field");
});

test("element map and snapshot ids are rebuilt fresh for each snapshot", () => {
  const firstElement = { name: "first" };
  const secondElement = { name: "second" };
  const firstMap = createElementMap([[1, firstElement]]);
  const secondMap = createElementMap([[1, secondElement]]);

  assert.ok(firstMap !== secondMap);
  assert.ok(firstMap.get(1) instanceof WeakRef);
  assert.equal(firstMap.get(1)?.deref(), firstElement);
  assert.equal(secondMap.get(1)?.deref(), secondElement);

  const sameElementA = createElementMap([[1, firstElement]]);
  const sameElementB = createElementMap([[1, firstElement]]);
  assert.notEqual(sameElementA.get(1), sameElementB.get(1));

  const idA = createSnapshotId();
  const idB = createSnapshotId();
  assert.ok(idA.length > 0);
  assert.notEqual(idA, idB);
});

test("isSensitiveValueText tokenizes camelCase, underscores, and hyphens", () => {
  const sensitive = [
    "user_password",
    "userPassword",
    "user-password",
    "login_otp",
    "card_number",
    "cardNumber",
    "upi_pin",
    "m_pin",
    "one-time-code",
  ];
  for (const value of sensitive) {
    assert.equal(isSensitiveValueText(value), true, `expected sensitive: ${value}`);
  }
  const safe = ["pin code", "pincode", "pin_code", "pin-code", "PIN code"];
  for (const value of safe) {
    assert.equal(isSensitiveValueText(value), false, `expected non-sensitive: ${value}`);
  }
});

const TEST_RECT = { width: 48, height: 24, top: 8, left: 8, right: 56, bottom: 32 };
const ZERO_RECT = { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };

class FakeText {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.ownerDocument = null;
    this.parentNode = null;
    this.nextSibling = null;
  }
}

class FakeElement {
  constructor(tag, options = {}) {
    this.nodeType = 1;
    this.localName = tag;
    this.attributes = { ...(options.attrs ?? {}) };
    this.textContent = options.text ?? null;
    this.style = {
      display: options.display ?? "block",
      visibility: "visible",
      opacity: options.opacity ?? "1",
    };
    this.rect = options.rect === undefined ? TEST_RECT : options.rect;
    this.type = options.type;
    this.isModal = options.isModal ?? false;
    this.value = options.value;
    this.open = options.open ?? false;
    this.options = options.options;
    this.selectedOptions = options.selectedOptions;
    this.labels = options.labels;
    this.children = [];
    this.childNodes = [];
    this.parentElement = null;
    this.parentNode = null;
    this.ownerDocument = null;
    this.shadowRoot = null;
    this.firstChild = null;
    this.lastChild = null;
    this.nextSibling = null;
    if (options.text !== undefined && options.text !== null) {
      linkChild(this, new FakeText(String(options.text)));
    }
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  getClientRects() {
    return this.rect && this.rect.width > 0 && this.rect.height > 0 ? [this.rect] : [];
  }

  getBoundingClientRect() {
    return this.rect ?? ZERO_RECT;
  }

  matches(selector) {
    return selector === ":modal" && this.isModal;
  }

  getRootNode() {
    return this.ownerDocument;
  }

  querySelectorAll() {
    return [];
  }
}

function linkChild(parent, child) {
  const previous = parent.lastChild ?? null;
  if (previous) previous.nextSibling = child;
  else parent.firstChild = child;
  parent.lastChild = child;
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function collectFakeElements(root) {
  const found = [];
  const stack = [...(root.children ?? [])].reverse();
  while (stack.length > 0) {
    const element = stack.pop();
    if (!element || element.nodeType !== 1) continue;
    found.push(element);
    const children = element.children ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return found;
}

function createFakeDocument() {
  const doc = {
    nodeType: 9,
    URL: "https://example.com/form?x=1#frag",
    title: "Fake page",
    children: [],
    childNodes: [],
    firstChild: null,
    lastChild: null,
    documentElement: { clientWidth: 1024, clientHeight: 768 },
    defaultView: {
      innerWidth: 1024,
      innerHeight: 768,
      getComputedStyle: (element) => ({
        display: element.style.display,
        visibility: element.style.visibility,
        opacity: element.style.opacity,
      }),
    },
  };
  doc.getElementById = (id) =>
    collectFakeElements(doc).find((element) => element.getAttribute("id") === id) ??
    null;
  doc.querySelectorAll = (selector) => {
    if (selector !== "label[for]") return [];
    return collectFakeElements(doc).filter(
      (element) =>
        element.localName.toLowerCase() === "label" &&
        element.hasAttribute("for"),
    );
  };
  return doc;
}

function makeElement(doc, tag, options = {}) {
  const element = new FakeElement(tag, options);
  element.ownerDocument = doc;
  for (const child of element.childNodes) child.ownerDocument = doc;
  return element;
}

function append(parent, child) {
  child.ownerDocument = parent.nodeType === 9 ? parent : parent.ownerDocument;
  child.parentElement = parent.nodeType === 1 ? parent : null;
  linkChild(parent, child);
  if (child.nodeType === 1) parent.children.push(child);
  return child;
}

function appendText(parent, value) {
  const text = new FakeText(value);
  text.ownerDocument = parent.nodeType === 9 ? parent : parent.ownerDocument;
  return linkChild(parent, text);
}

test("observe lists hidden file inputs, skips ancestor opacity 0, and reports omitted_count", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const dialog = append(body, makeElement(doc, "dialog", { open: true, isModal: true }));
  const fileInput = append(
    dialog,
    makeElement(doc, "input", {
      type: "file",
      attrs: { "aria-label": "Resume upload" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );
  for (let index = 1; index <= 150; index += 1) {
    append(body, makeElement(doc, "button", { text: `Button ${index}` }));
  }
  const faded = append(body, makeElement(doc, "div", { opacity: "0" }));
  append(faded, makeElement(doc, "button", { text: "Hidden opacity button" }));

  const result = observe(doc, { snapshotId: "s1" });
  const state = result.pageState;
  assert.equal(state.snapshot_id, "s1");
  assert.equal(state.url, "https://example.com/form");
  assert.equal(state.title, "Fake page");
  assert.equal(state.elements.length, 150);
  assert.equal(state.omitted_count, 1);
  assert.equal(state.elements[0].label, "Resume upload");
  assert.equal(state.elements[0].tag, "input");
  assert.equal(state.elements[0].input_type, "file");
  assert.equal(state.elements[0].in_viewport, false);
  assert.equal(state.elements[0].value, null);
  assert.equal(result.elementMap.get(1)?.deref(), fileInput);
  assert.equal(
    state.elements.some((element) => element.label === "Hidden opacity button"),
    false,
  );
});

test("observe never reads sensitive select value or options", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const blankOption = {
    label: "",
    textContent: "",
    getAttribute: () => null,
  };
  const upiOption = {
    label: "UPI",
    textContent: "UPI",
    getAttribute: (name) => (name === "value" ? "UPI" : null),
  };
  const select = append(
    body,
    makeElement(doc, "select", {
      attrs: { "aria-label": "UPI PIN" },
      options: [blankOption, upiOption],
      selectedOptions: [upiOption],
    }),
  );
  for (const property of ["value", "options", "selectedOptions"]) {
    Object.defineProperty(select, property, {
      configurable: true,
      get() {
        throw new Error(`sensitive select ${property} read`);
      },
    });
  }

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.equal(state.elements.length, 1);
  assert.equal(state.elements[0].label, "UPI PIN");
  assert.equal(state.elements[0].tag, "select");
  assert.equal(state.elements[0].value, null);
  assert.equal(state.elements[0].filled, false);
  assert.equal(state.elements[0].options, null);
  assert.equal(state.elements[0].options_truncated, false);
});

test("observe classifies from full descriptors before reading values, text, or options", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  append(body, makeElement(doc, "p", { text: "Public copy" }));
  const longLabel = `${"x".repeat(90)} password`;
  const input = append(
    body,
    makeElement(doc, "input", {
      type: "text",
      attrs: { "aria-label": longLabel },
    }),
  );
  const select = append(
    body,
    makeElement(doc, "select", {
      attrs: { "aria-label": "UPI PIN" },
    }),
  );
  const editor = append(
    body,
    makeElement(doc, "div", {
      attrs: {
        contenteditable: "",
        "aria-label": "Password",
        role: "textbox",
      },
    }),
  );
  const wrappedLabel = makeElement(doc, "label", {
    text: `${"y".repeat(85)} password`,
  });
  const wrappedInput = append(
    body,
    makeElement(doc, "input", { type: "text", labels: [wrappedLabel] }),
  );
  for (const [element, properties] of [
    [input, ["value"]],
    [select, ["value", "options", "selectedOptions"]],
    [editor, ["textContent"]],
    [wrappedInput, ["value"]],
  ]) {
    for (const property of properties) {
      Object.defineProperty(element, property, {
        configurable: true,
        get() {
          throw new Error(`sensitive ${element.localName}.${property} read`);
        },
      });
    }
  }

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.equal(state.text, "Public copy");
  assert.equal(state.elements.length, 4);
  assert.equal(state.elements[0].label.length, MAX_LABEL_LENGTH);
  assert.equal(state.elements[0].value, null);
  assert.equal(state.elements[1].options, null);
  assert.equal(state.elements[1].value, null);
  assert.equal(state.elements[2].label, "Password");
  assert.equal(state.elements[2].value, null);
  assert.equal(state.elements[2].filled, false);
  assert.equal(state.elements[3].label.length, MAX_LABEL_LENGTH);
  assert.equal(state.elements[3].value, null);
  assert.equal(state.elements[3].filled, false);
});

test("observe omits sensitive editable text from page text, headings, alerts, and outer editors", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  append(body, makeElement(doc, "p", { text: "Public copy" }));
  const heading = append(body, makeElement(doc, "h2"));
  append(heading, makeElement(doc, "span", { text: "Public heading" }));
  const sensitiveAttrs = {
    contenteditable: "",
    "aria-label": "Password",
    role: "textbox",
  };
  append(
    heading,
    makeElement(doc, "div", { attrs: sensitiveAttrs, text: "heading-secret" }),
  );
  const alert = append(body, makeElement(doc, "div", { attrs: { role: "alert" } }));
  append(alert, makeElement(doc, "span", { text: "Public alert" }));
  append(
    alert,
    makeElement(doc, "div", { attrs: sensitiveAttrs, text: "alert-secret" }),
  );
  const outer = append(
    body,
    makeElement(doc, "div", {
      attrs: { contenteditable: "", "aria-label": "Notes", role: "textbox" },
    }),
  );
  append(outer, makeElement(doc, "span", { text: "Public outer" }));
  append(
    outer,
    makeElement(doc, "div", { attrs: sensitiveAttrs, text: "nested-secret" }),
  );

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.deepEqual(state.headings, ["Public heading"]);
  assert.deepEqual(state.alerts, ["Public alert"]);
  assert.equal(state.text, "Public copy Public heading Public alert Public outer");
  const notes = state.elements.find((element) => element.label === "Notes");
  assert.ok(notes);
  assert.equal(notes.value, "Public outer");
  assert.equal(notes.filled, true);
  const sensitiveEditors = state.elements.filter(
    (element) => element.label === "Password",
  );
  assert.equal(sensitiveEditors.length, 3);
  for (const editor of sensitiveEditors) {
    assert.equal(editor.value, null);
    assert.equal(editor.filled, false);
  }
  for (const secret of ["heading-secret", "alert-secret", "nested-secret"]) {
    assert.equal(JSON.stringify(state).includes(secret), false);
    assert.equal(state.text.includes(secret), false);
  }
});

test("observe keeps combobox button captions and leaves sensitive editors unread", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  append(
    body,
    makeElement(doc, "button", {
      attrs: { role: "combobox", "aria-expanded": "false" },
      text: "Choose a date",
    }),
  );
  append(
    body,
    makeElement(doc, "div", {
      attrs: {
        contenteditable: "",
        "aria-label": "Password",
        role: "textbox",
      },
      text: "do-not-read",
    }),
  );

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.equal(state.elements[0].role, "combobox");
  assert.equal(state.elements[0].label, "Choose a date");
  assert.equal(state.elements[0].expanded, false);
  assert.equal(state.elements[1].label, "Password");
  assert.equal(state.elements[1].value, null);
  assert.equal(state.elements[1].filled, false);
});

test("observe reports an empty-value required select placeholder as unfilled", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const placeholder = {
    label: "Choose a country",
    textContent: "Choose a country",
    value: "",
    getAttribute: (name) => (name === "value" ? "" : null),
  };
  append(
    body,
    makeElement(doc, "select", {
      attrs: { "aria-label": "Country", required: "" },
      options: [placeholder],
      selectedOptions: [placeholder],
    }),
  );

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.equal(state.elements[0].label, "Country");
  assert.equal(state.elements[0].required, true);
  assert.equal(state.elements[0].filled, false);
  assert.equal(state.elements[0].value, "Choose a country");
});

test("observe ranks open native and ARIA modals first but not modeless dialogs", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  append(body, makeElement(doc, "button", { text: "Outside" }));
  const modeless = append(body, makeElement(doc, "dialog", { open: true }));
  append(modeless, makeElement(doc, "button", { text: "Modeless" }));
  const modal = append(body, makeElement(doc, "dialog", { open: true, isModal: true }));
  append(modal, makeElement(doc, "button", { text: "Modal" }));
  const ariaModal = append(
    body,
    makeElement(doc, "div", {
      attrs: { role: "dialog", "aria-modal": "true" },
    }),
  );
  append(ariaModal, makeElement(doc, "button", { text: "ARIA modal" }));

  const labels = observe(doc, { snapshotId: "s1" }).pageState.elements.map(
    (element) => element.label,
  );
  assert.deepEqual(labels, ["Modal", "ARIA modal", "Outside", "Modeless"]);
});

test("ARIA labels and fieldset legends skip editable and form-control subtrees", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));

  const ariaSource = append(
    body,
    makeElement(doc, "span", { attrs: { id: "account-descriptor" } }),
  );
  append(ariaSource, makeElement(doc, "span", { text: "Account " }));
  const ariaEditor = append(
    ariaSource,
    makeElement(doc, "span", {
      attrs: { contenteditable: "", hidden: "" },
      text: "aria-editor-secret",
    }),
  );
  const ariaSelect = append(
    ariaSource,
    makeElement(doc, "select", {
      attrs: { hidden: "" },
      text: "aria-select-secret",
    }),
  );
  append(ariaSource, makeElement(doc, "span", { text: " password" }));
  for (const nested of [ariaEditor, ariaSelect]) {
    for (const property of ["firstChild", "textContent"]) {
      Object.defineProperty(nested, property, {
        configurable: true,
        get() {
          throw new Error(`nested aria ${nested.localName}.${property} read`);
        },
      });
    }
  }
  const accountInput = append(
    body,
    makeElement(doc, "input", {
      type: "text",
      attrs: { "aria-labelledby": "account-descriptor", id: "account-input" },
    }),
  );
  Object.defineProperty(accountInput, "value", {
    configurable: true,
    get() {
      throw new Error("sensitive account value read");
    },
  });

  const fieldset = append(body, makeElement(doc, "fieldset"));
  const legend = append(fieldset, makeElement(doc, "legend"));
  append(legend, makeElement(doc, "span", { text: "Pay " }));
  const legendEditor = append(
    legend,
    makeElement(doc, "span", {
      attrs: { contenteditable: "", hidden: "" },
      text: "legend-editor-secret",
    }),
  );
  const legendTextarea = append(
    legend,
    makeElement(doc, "textarea", {
      attrs: { hidden: "" },
      text: "legend-textarea-secret",
    }),
  );
  append(legend, makeElement(doc, "span", { text: " now" }));
  for (const nested of [legendEditor, legendTextarea]) {
    for (const property of ["firstChild", "textContent"]) {
      Object.defineProperty(nested, property, {
        configurable: true,
        get() {
          throw new Error(`nested legend ${nested.localName}.${property} read`);
        },
      });
    }
  }
  const optionLabel = append(fieldset, makeElement(doc, "label", { text: "Yes" }));
  const radio = append(
    optionLabel,
    makeElement(doc, "input", { type: "radio", attrs: { name: "payment-mode" } }),
  );
  assert.ok(radio);

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  const account = state.elements.find(
    (element) => element.label === "Account password",
  );
  assert.ok(account);
  assert.equal(account.value, null);
  assert.equal(account.filled, false);
  const payment = state.elements.find(
    (element) => element.label === "Pay now: Yes",
  );
  assert.ok(payment);
  assert.equal(payment.tag, "input");
  assert.equal(payment.input_type, "radio");
  const serialized = JSON.stringify(state);
  for (const secret of [
    "aria-editor-secret",
    "aria-select-secret",
    "legend-editor-secret",
    "legend-textarea-secret",
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
    assert.equal(state.text.includes(secret), false, `leaked ${secret} in text`);
  }
});

test("visible text keeps inline adjacency and separates block content", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const inlineButton = append(body, makeElement(doc, "button"));
  append(inlineButton, makeElement(doc, "span", { display: "inline", text: "Proto" }));
  append(inlineButton, makeElement(doc, "strong", { display: "inline", text: "type" }));

  const spacedButton = append(body, makeElement(doc, "button"));
  append(spacedButton, makeElement(doc, "span", { display: "inline", text: "Plan" }));
  appendText(spacedButton, " ");
  append(spacedButton, makeElement(doc, "span", { display: "inline", text: "type" }));

  const blockButton = append(body, makeElement(doc, "button"));
  append(blockButton, makeElement(doc, "span", { display: "block", text: "Line one" }));
  append(blockButton, makeElement(doc, "span", { display: "block", text: "Line two" }));

  const heading = append(body, makeElement(doc, "h2"));
  append(heading, makeElement(doc, "span", { display: "inline", text: "Pro" }));
  append(heading, makeElement(doc, "em", { display: "inline", text: "file" }));

  const paragraph = append(body, makeElement(doc, "p"));
  append(paragraph, makeElement(doc, "span", { display: "inline", text: "Proto" }));
  append(paragraph, makeElement(doc, "strong", { display: "inline", text: "type" }));
  appendText(paragraph, " ");
  append(paragraph, makeElement(doc, "span", { display: "inline", text: "rocks" }));

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.deepEqual(
    state.elements.map((element) => element.label),
    ["Prototype", "Plan type", "Line one Line two"],
  );
  assert.deepEqual(state.headings, ["Profile"]);
  assert.ok(state.text.includes("Prototype rocks"));
});
