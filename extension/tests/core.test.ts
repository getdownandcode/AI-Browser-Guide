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
    this.value = options.value;
    this.open = options.open ?? false;
    this.options = options.options;
    this.selectedOptions = options.selectedOptions;
    this.labels = options.labels;
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.ownerDocument = null;
    this.shadowRoot = null;
    this.firstChild = null;
    this.nextSibling = null;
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

  matches() {
    return false;
  }

  getRootNode() {
    return this.ownerDocument;
  }

  querySelectorAll() {
    return [];
  }
}

function createFakeDocument() {
  return {
    nodeType: 9,
    URL: "https://example.com/form?x=1#frag",
    title: "Fake page",
    children: [],
    firstChild: null,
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
}

function makeElement(doc, tag, options = {}) {
  const element = new FakeElement(tag, options);
  element.ownerDocument = doc;
  return element;
}

function append(parent, child) {
  child.ownerDocument = parent.nodeType === 9 ? parent : parent.ownerDocument;
  child.parentNode = parent;
  child.parentElement = parent.nodeType === 1 ? parent : null;
  parent.children.push(child);
  if (parent.firstChild === null) {
    parent.firstChild = child;
  } else {
    parent.children[parent.children.length - 2].nextSibling = child;
  }
  return child;
}

test("observe lists hidden file inputs, skips ancestor opacity 0, and reports omitted_count", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const dialog = append(body, makeElement(doc, "dialog", { open: true }));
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

test("observe guards sensitive select values and keeps blank options", () => {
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
  append(
    body,
    makeElement(doc, "select", {
      attrs: { "aria-label": "UPI PIN" },
      options: [blankOption, upiOption],
      selectedOptions: [upiOption],
    }),
  );

  const state = observe(doc, { snapshotId: "s1" }).pageState;
  assert.equal(state.elements.length, 1);
  assert.equal(state.elements[0].label, "UPI PIN");
  assert.equal(state.elements[0].tag, "select");
  assert.equal(state.elements[0].value, null);
  assert.equal(state.elements[0].filled, false);
  assert.deepEqual(state.elements[0].options, ["", "UPI"]);
  assert.equal(state.elements[0].options_truncated, false);
});
