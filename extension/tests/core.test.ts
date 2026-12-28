import { promptIntent } from "../src/core/intent.ts";
import { test } from "node:test";
import { ACTION_FAILED, FIELD_VERIFIED, TARGET_CHANGED, progressItems, runtimeProgressEntry, shouldSendOnEnter, taskPresentation } from "../src/core/task-presentation.ts";
import assert from "node:assert/strict";
import { PROFILE_KEYS, normalizeProfile, profileKeys, profilePermissions, resolveProfileValue } from "../src/core/profile.ts";
import { isRestrictedUrl } from "../src/core/restricted-urls.ts";
import { canReadTabDocument, resolveFocusedTabId } from "../src/core/tab-lifecycle.ts";
import {
  confirmFingerprint,
  confirmFocusIsCurrent,
  implicitSubmission,
  isConfirmTargetCurrent,
  isSubmitControl,
  noteConfirmFocus,
  requiresConfirm,
  verifyFocusedConfirm,
} from "../src/core/confirm.ts";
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
  classifyIframeUrl,
  classifySensitiveText,
  createElementMap,
  createSnapshotId,
  hashPageState, hashAction,
  isSensitiveValueText,
  normalizeWhitespace,
  observe,
  rankCandidates,
  readSensitiveKind,
  readVisibleFrameFlags,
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
import {
  CONTENT_SILENCE_MESSAGE,
  INITIAL_TASK_SESSION,
  buildStepPayload,
  fetchStepWithRetry,
  reduceTask,
} from "../src/core/task-controller.ts";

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

test("classifySensitiveText implements docs/safety.md rules and fixes 2FA/pinCode1 edge cases", () => {
  const passwordCases = [
    "password",
    "passcode",
    "passWord",
    "passCode",
    "userPassWord",
    "passwd",
    "pwd",
    "mpin",
    "tpin",
    "pin",
    "m_pin",
    "t-pin",
    "mPINCode",
    "tPinCode",
    "atmPinCode",
    "userPassword",
    "user_password",
    "user-password",
    "shipping_pin_code_password",
  ];
  for (const value of passwordCases) {
    assert.equal(classifySensitiveText(value, true), "password", `expected password: ${value}`);
    assert.equal(isSensitiveValueText(value), true, `expected sensitive: ${value}`);
  }

  const otpCases = [
    "otp",
    "OTP",
    "login_otp",
    "otp2",
    "one-time password",
    "one-time code",
    "oneTimeCode",
    "verification code",
    "verification_code",
    "2FA",
    "login_2FA",
    "enter2FA",
    "pinCode2FA",
  ];
  for (const value of otpCases) {
    assert.equal(classifySensitiveText(value, true), "otp", `expected otp for input: ${value}`);
  }
  // OTP keywords apply to inputs only.
  for (const value of ["otp", "one-time code", "verification code", "2FA", "login_2FA"]) {
    assert.equal(classifySensitiveText(value, false), null, `expected null for non-input: ${value}`);
  }
  // "one-time password" still trips the password rule on non-inputs.
  assert.equal(classifySensitiveText("one-time password", false), "password");

  const cardCases = [
    "card number",
    "card_number",
    "card-number",
    "cardNo",
    "card_no",
    "cvv",
    "cvc",
    "expiry",
    "cardExpiry",
    "name on card",
    "nameOnCard",
    "upi pin",
    "upi_pin",
    "upiPin",
  ];
  for (const value of cardCases) {
    assert.equal(classifySensitiveText(value, true), "card", `expected card: ${value}`);
  }

  const captchaCases = ["captcha", "Enter CAPTCHA", "reCAPTCHA", "hcaptcha_response"];
  for (const value of captchaCases) {
    assert.equal(classifySensitiveText(value, true), "captcha", `expected captcha: ${value}`);
  }

  const nonSensitive = [
    "pin code",
    "pincode",
    "pin_code",
    "pin-code",
    "PIN code",
    "pinCode1",
    "PINCode2",
    "pin_code_1",
    "pincode123",
    "shippingPinCode",
    "pinCodeInput",
    "pincode1",
    "email",
    "full name",
    "destination",
    "opinion",
    "spinning",
    "pine tree",
  ];
  for (const value of nonSensitive) {
    assert.equal(classifySensitiveText(value, true), null, `expected non-sensitive: ${value}`);
    assert.equal(isSensitiveValueText(value), false, `expected non-sensitive bool: ${value}`);
  }
});

test("observe classifies autocomplete, captcha widgets, input-only OTP, and keeps pinCode1 safe", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  append(body, makeElement(doc, "input", { type: "text", attrs: { id: "pinCode1", "aria-label": "Postal PIN code" }, value: "560001" }));
  append(body, makeElement(doc, "input", { type: "text", attrs: { autocomplete: "current-password", "aria-label": "Pass" } }));
  append(body, makeElement(doc, "input", { type: "text", attrs: { autocomplete: "section-billing cc-csc", "aria-label": "Code" } }));
  append(body, makeElement(doc, "input", { type: "text", attrs: { autocomplete: "one-time-code", "aria-label": "Code" } }));
  append(body, makeElement(doc, "textarea", { attrs: { "aria-label": "2FA recovery notes" }, value: "public note" }));
  const widget = append(body, makeElement(doc, "div", { attrs: { class: "g-recaptcha" } }));
  append(widget, makeElement(doc, "input", { type: "text", attrs: { "aria-label": "Response" } }));

  const elements = observe(doc, { snapshotId: "s-sens" }).pageState.elements;
  const byLabel = (label) => elements.find((item) => item.label === label);
  assert.equal(byLabel("Postal PIN code")?.sensitive, null);
  assert.equal(byLabel("Postal PIN code")?.value, "560001");
  assert.equal(byLabel("Pass")?.sensitive, "password");
  assert.equal(byLabel("Pass")?.value, null);
  assert.equal(byLabel("2FA recovery notes")?.sensitive, null);
  assert.equal(byLabel("2FA recovery notes")?.value, "public note");
  assert.equal(byLabel("Response")?.sensitive, "captcha");
  assert.equal(byLabel("Response")?.value, null);
  const codes = elements.filter((item) => item.label === "Code").map((item) => item.sensitive);
  assert.deepEqual(codes, ["card", "otp"]);
});

test("readSensitiveKind rechecks live descriptors without reading field values and stays sticky", () => {
  const doc = createFakeDocument();
  const container = append(doc, makeElement(doc, "div"));
  const sticky = new WeakMap();
  const candidates = [
    ["aria-label", "Verification code", "otp"],
    ["placeholder", "Password", "password"],
    ["name", "cardNumber", "card"],
    ["id", "otpInput", "otp"],
    ["autocomplete", "one-time-code", "otp"],
  ];
  for (const [attribute, modified, kind] of candidates) {
    const field = append(container, makeElement(doc, "input", { type: "text" }));
    Object.defineProperty(field, "value", {
      get() { throw new Error("live sensitive kind must not read field value"); },
    });
    assert.equal(readSensitiveKind(field, sticky), null);
    field.attributes[attribute] = modified;
    assert.equal(readSensitiveKind(field, sticky), kind);
    delete field.attributes[attribute];
    assert.equal(readSensitiveKind(field, sticky), kind, "sensitivity survives relabeling");
  }

  const reference = append(container, makeElement(doc, "input", {
    type: "text", attrs: { id: "field" },
  }));
  assert.equal(readSensitiveKind(reference, sticky), null);
  append(container, makeElement(doc, "label", {
    attrs: { for: "field" }, text: "Card number",
  }));
  assert.equal(readSensitiveKind(reference, sticky), "card");

  const labelled = append(container, makeElement(doc, "input", { type: "text" }));
  append(container, makeElement(doc, "span", {
    attrs: { id: "otp-caption" }, text: "Verification code",
  }));
  assert.equal(readSensitiveKind(labelled, sticky), null);
  labelled.attributes["aria-labelledby"] = "otp-caption";
  assert.equal(readSensitiveKind(labelled, sticky), "otp");

  const captchaField = append(container, makeElement(doc, "input", { type: "text" }));
  assert.equal(readSensitiveKind(captchaField, sticky), null);
  container.attributes.class = "g-recaptcha";
  assert.equal(readSensitiveKind(captchaField, sticky), "captcha");
});

test("observe keeps sticky sensitive nodes marked after toggling type=text without reading value", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const input = append(
    body,
    makeElement(doc, "input", {
      type: "password",
      attrs: { "aria-label": "Secret" },
    }),
  );
  Object.defineProperty(input, "value", {
    configurable: true,
    get() {
      throw new Error("sticky sensitive value must never be read");
    },
  });

  const stickySensitive = new WeakMap();
  const first = observe(doc, { snapshotId: "s-sticky-1", stickySensitive });
  assert.equal(first.pageState.elements[0].sensitive, "password");
  assert.equal(first.pageState.elements[0].value, null);

  // Simulate a "show password" toggle that flips type=text and rewrites the label.
  input.type = "text";
  input.attributes["aria-label"] = "Visible text";
  const second = observe(doc, { snapshotId: "s-sticky-2", stickySensitive });
  assert.equal(second.pageState.elements[0].label, "Visible text");
  assert.equal(second.pageState.elements[0].sensitive, "password");
  assert.equal(second.pageState.elements[0].value, null);
  assert.equal(second.pageState.elements[0].filled, false);
});

test("classifyIframeUrl and observe compute iframe flags without reading inside iframes", () => {
  const base = "https://shop.example.com/checkout";
  const captchaUrls = [
    "https://www.google.com/recaptcha/api2/anchor?k=abc",
    "https://google.com/recaptcha",
    "https://www.recaptcha.net/recaptcha/api2/bframe",
    "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html",
    "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b",
  ];
  for (const url of captchaUrls) {
    assert.equal(classifyIframeUrl(url, base), "captcha", `expected captcha: ${url}`);
  }
  const paymentUrls = [
    "https://api.razorpay.com/v1/checkout/embedded",
    "https://js.stripe.com/v3/elements-inner-card.html",
    "https://secure.payu.in/_payment",
    "https://www.paypal.com/checkoutnow",
  ];
  for (const url of paymentUrls) {
    assert.equal(classifyIframeUrl(url, base), "payment", `expected payment: ${url}`);
  }
  const neutralUrls = [
    "https://www.google.com/search?q=recaptcha",
    "https://evilgoogle.com/recaptcha/api2",
    "https://evil-stripe.com/pay",
    "https://example.com/?next=https://razorpay.com",
    "about:blank",
    "javascript:void(0)",
    "",
    null,
  ];
  for (const url of neutralUrls) {
    assert.equal(classifyIframeUrl(url, base), null, `expected null: ${String(url)}`);
  }

  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const captchaFrame = append(
    body,
    makeElement(doc, "iframe", {
      attrs: { src: "https://www.google.com/recaptcha/api2/anchor?k=1" },
    }),
  );
  const paymentFrame = append(
    body,
    makeElement(doc, "iframe", {
      attrs: { src: "https://checkout.stripe.com/v3/frame" },
    }),
  );
  append(body, makeElement(doc, "iframe", { attrs: { src: "about:blank" } }));
  // Hidden iframe must not be counted or raise flags.
  append(
    body,
    makeElement(doc, "iframe", {
      attrs: { src: "https://api.razorpay.com/v1/checkout" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );
  for (const frame of [captchaFrame, paymentFrame]) {
    for (const property of ["contentDocument", "contentWindow"]) {
      Object.defineProperty(frame, property, {
        configurable: true,
        get() {
          throw new Error(`iframe ${property} must never be read`);
        },
      });
    }
  }

  const state = observe(doc, { snapshotId: "s-iframes" }).pageState;
  assert.equal(state.iframe_count, 3);
  assert.equal(state.has_captcha, true);
  assert.equal(state.has_payment_frame, true);
  assert.deepEqual(readVisibleFrameFlags(doc), { has_captcha: true, has_payment_frame: true });
  captchaFrame.style.display = "none";
  paymentFrame.style.display = "none";
  assert.deepEqual(readVisibleFrameFlags(doc), { has_captcha: false, has_payment_frame: false });
  paymentFrame.style.display = "block";
  assert.deepEqual(readVisibleFrameFlags(doc), { has_captcha: false, has_payment_frame: true });
});

test("observe maps hidden file inputs to their visible label or sibling trigger button", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));

  // Case 1: label[for] trigger.
  const labelFor = append(
    body,
    makeElement(doc, "label", { attrs: { for: "resume-id" }, text: "Upload resume" }),
  );
  const fileWithLabel = append(
    body,
    makeElement(doc, "input", {
      type: "file",
      attrs: { id: "resume-id" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );

  // Case 2: sibling button inside a wrapper div.
  const wrapper = append(body, makeElement(doc, "div"));
  const fileWithButton = append(
    wrapper,
    makeElement(doc, "input", {
      type: "file",
      attrs: { "aria-label": "Cover letter" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );
  const uploadButton = append(
    wrapper,
    makeElement(doc, "button", { text: "Choose file" }),
  );

  // Case 3: direct child of <body> with an unrelated button must not bind to it.
  const orphanFile = append(
    body,
    makeElement(doc, "input", {
      type: "file",
      attrs: { "aria-label": "Orphan file" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );
  append(body, makeElement(doc, "button", { text: "Upload logo" }));

  // Case 4: sole unrelated button inside <form> must not bind as file trigger.
  const form = append(body, makeElement(doc, "form"));
  const formFile = append(
    form,
    makeElement(doc, "input", {
      type: "file",
      attrs: { "aria-label": "Form attachment" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );
  append(form, makeElement(doc, "button", { text: "Submit" }));

  // Case 5: sole generic Cancel button inside a wrapper div must not bind either.
  const cancelWrap = append(body, makeElement(doc, "div"));
  const cancelFile = append(
    cancelWrap,
    makeElement(doc, "input", {
      type: "file",
      attrs: { "aria-label": "Cancel wrap attachment" },
      display: "none",
      rect: ZERO_RECT,
    }),
  );
  append(cancelWrap, makeElement(doc, "button", { text: "Cancel" }));

  const result = observe(doc, { snapshotId: "s-files" });
  const findByLabel = (label) =>
    result.pageState.elements.find((item) => item.label === label);

  const resumeItem = findByLabel("Upload resume");
  assert.ok(resumeItem);
  assert.equal(resumeItem.in_viewport, true);
  assert.equal(result.elementMap.get(resumeItem.id)?.deref(), fileWithLabel);
  assert.equal(result.triggerMap.get(resumeItem.id)?.deref(), labelFor);

  const coverItem = findByLabel("Cover letter");
  assert.ok(coverItem);
  assert.equal(coverItem.in_viewport, true);
  assert.equal(result.elementMap.get(coverItem.id)?.deref(), fileWithButton);
  assert.equal(result.triggerMap.get(coverItem.id)?.deref(), uploadButton);

  const orphanItem = findByLabel("Orphan file");
  assert.ok(orphanItem);
  assert.equal(orphanItem.in_viewport, false);
  assert.equal(result.elementMap.get(orphanItem.id)?.deref(), orphanFile);
  assert.equal(result.triggerMap.get(orphanItem.id), undefined);

  const formItem = findByLabel("Form attachment");
  assert.ok(formItem);
  assert.equal(formItem.in_viewport, false);
  assert.equal(result.elementMap.get(formItem.id)?.deref(), formFile);
  assert.equal(result.triggerMap.get(formItem.id), undefined);

  const cancelItem = findByLabel("Cancel wrap attachment");
  assert.ok(cancelItem);
  assert.equal(cancelItem.in_viewport, false);
  assert.equal(result.elementMap.get(cancelItem.id)?.deref(), cancelFile);
  assert.equal(result.triggerMap.get(cancelItem.id), undefined);
});

test("reduceTask enforces docs/behavior.md transitions, Pause/Resume, Stop finality, and SET_MODE", () => {
  assert.equal("history" in INITIAL_TASK_SESSION, false);

  const started = reduceTask(INITIAL_TASK_SESSION, {
    type: "START",
    goal: "Book bus",
    mode: "guide",
    tab_id: 7,
  });
  assert.equal(started.nextState.status, "running");
  assert.equal(started.nextState.run_id, 1);
  assert.ok(started.effects.some((e) => e.type === "CREATE_TASK"));

  const created = reduceTask(started.nextState, {
    type: "TASK_CREATED",
    run_id: 1,
    task_id: "t-1",
  });
  assert.equal(created.nextState.task_id, "t-1");
  assert.ok(created.effects.some((e) => e.type === "REQUEST_STEP" && e.mode === "guide"));

  // SET_MODE takes effect on the next REQUEST_STEP without aborting current run.
  const switched = reduceTask(created.nextState, { type: "SET_MODE", mode: "do" });
  assert.equal(switched.nextState.mode, "do");
  assert.equal(switched.nextState.run_id, 1);

  const guided = reduceTask(switched.nextState, {
    type: "GUIDE_STEP",
    run_id: 1,
    step: 1,
    action: { snapshot_id: "s1", action: "click", element_id: 1, reason: "Click From" },
    amber_warning: false,
    message: "Click From",
    log_entry: "Step 1: click",
  });
  assert.equal(guided.nextState.status, "waiting_user");
  assert.equal(guided.nextState.reason, "guide_action");
  assert.ok(guided.effects.some((e) => e.type === "SHOW_GUIDE"));

  // Pause is resumable and increments run_id + clears cursor + aborts fetch.
  const paused = reduceTask(guided.nextState, { type: "PAUSE" });
  assert.equal(paused.nextState.status, "paused");
  assert.equal(paused.nextState.pause_reason, "user");
  assert.equal(paused.nextState.run_id, 2);
  assert.ok(paused.effects.some((e) => e.type === "ABORT_FETCH"));
  assert.ok(paused.effects.some((e) => e.type === "CLEAR_CURSOR"));

  const resumed = reduceTask(paused.nextState, { type: "RESUME" });
  assert.equal(resumed.nextState.status, "running");
  assert.equal(resumed.nextState.pause_reason, null);
  assert.equal(resumed.nextState.request_id, null);
  assert.equal(resumed.nextState.run_id, 3);
  assert.ok(resumed.effects.some((e) => e.type === "REQUEST_STEP" && e.mode === "do"));

  // Reject x2 in a row pauses with pause_reason: user.
  const safety1 = reduceTask(resumed.nextState, {
    type: "SAFETY_STOP",
    run_id: 3,
    step: 2,
    action: { snapshot_id: "s2", action: "click", element_id: 2 },
    message: "Confirm submit?",
    pending_confirm: { run_id: 3, snapshot_id: "s2", element_id: 2, url: "https://example.com", fingerprint: "submit" },
    log_entry: "Safety stop 1",
  });
  const rej1 = reduceTask(safety1.nextState, {
    type: "CONFIRM",
    run_id: 3,
    decision: "reject",
  });
  assert.equal(rej1.nextState.status, "running");
  assert.equal(rej1.nextState.reject_streak, 1);
  const safety2 = reduceTask(rej1.nextState, {
    type: "SAFETY_STOP",
    run_id: rej1.nextState.run_id,
    step: 3,
    action: { snapshot_id: "s3", action: "click", element_id: 2 },
    message: "Confirm again?",
    pending_confirm: {
      run_id: rej1.nextState.run_id, snapshot_id: "s3", element_id: 2,
      url: "https://example.com", fingerprint: "submit",
    },
    log_entry: "Safety stop 2",
  });
  const rej2 = reduceTask(safety2.nextState, {
    type: "CONFIRM",
    run_id: safety2.nextState.run_id,
    decision: "reject",
  });
  assert.equal(rej2.nextState.status, "paused");
  assert.equal(rej2.nextState.pause_reason, "user");

  // Stop is final: subsequent RESUME, CONTINUE, and stale GUIDE_STEP are ignored.
  const stopped = reduceTask(rej2.nextState, { type: "STOP" });
  assert.equal(stopped.nextState.status, "stopped");
  assert.ok(stopped.effects.some((e) => e.type === "END_TASK" && e.status === "stopped"));
  assert.deepEqual(stopped.effects.find((e) => e.type === "END_TASK")?.previous, {
    step: 3, success: false, error: "user_rejected", state_changed: false,
  });
  assert.deepEqual(reduceTask(stopped.nextState, { type: "RESUME" }).effects, []);
  assert.deepEqual(
    reduceTask(stopped.nextState, { type: "CONTINUE", run_id: stopped.nextState.run_id }).effects,
    [],
  );
  assert.deepEqual(
    reduceTask(stopped.nextState, {
      type: "GUIDE_STEP",
      run_id: stopped.nextState.run_id,
      step: 9,
      action: { snapshot_id: "s9", action: "click", element_id: 1 },
      amber_warning: false,
      message: null,
      log_entry: "late",
    }).effects,
    [],
  );

  // Stale run_id on CONTINUE / USER_REPLY / CONFIRM is ignored cleanly.
  const waiting = guided.nextState;
  assert.deepEqual(reduceTask(waiting, { type: "CONTINUE", run_id: waiting.run_id - 1 }).effects, []);
  assert.deepEqual(
    reduceTask(waiting, { type: "USER_REPLY", run_id: waiting.run_id + 99, text: "stale" }).effects,
    [],
  );
  assert.deepEqual(
    reduceTask(waiting, { type: "CONFIRM", run_id: waiting.run_id - 1, decision: "approve" }).effects,
    [],
  );
});

test("Confirm rules use exact commit words and whole safe labels", () => {
  const guarded = [
    "Pay now", "Buy", "Purchase", "Place order", "Checkout", "Submit application",
    "Apply now", "Confirm", "Delete", "Remove", "Send", "Post", "Publish",
    "Register", "Sign up", "Unsubscribe", "Cancel order", "Cancel booking",
    "Cancel subscription", "Book now", "Book tickets", "Book ticket",
    "Send OTP", "Get OTP", "Resend OTP", "Request OTP", " \n Resend \t  OTP ",
    "Next: submit", "Apply filters and submit", "Search flights and book tickets",
  ];
  const safe = ["Search", "Search flights", "Search buses", "Search trains",
    " FIND ", "Next", "Back", "Apply filter", " \n Apply \t filters "];
  for (const label of guarded) assert.equal(requiresConfirm(label, false, false), true, label);
  for (const label of safe) assert.equal(requiresConfirm(label, true, true), false, label);
  for (const label of ["buyers", "repurchase", "publisher", "cancel trip", "book a room",
    "enter OTP", "Get OTPs", "Resend notification", "Open menu"]) {
    assert.equal(requiresConfirm(label, false, true), false, label);
  }
  assert.equal(requiresConfirm("Proceed", true, false), true, "POST alone is enough");
  assert.equal(requiresConfirm("   ", false, true), true, "unlabeled button");
  assert.equal(requiresConfirm("", false, false), false, "an empty label alone is not enough");
});

test("Enter uses the first form-owned submitter, and supports implicit submit without one", () => {
  assert.equal(isSubmitControl("button", ""), true);
  assert.equal(isSubmitControl("button", "invalid"), true);
  assert.equal(isSubmitControl("button", "submit", true), true);
  assert.equal(isSubmitControl("button", "", true), false, "command is not a submitter");
  assert.equal(isSubmitControl("button", "", false, true), false, "custom select face");
  assert.equal(isSubmitControl("button", "button"), false);
  assert.equal(isSubmitControl("button", "reset"), false);
  assert.equal(isSubmitControl("input", "image"), true);
  const field = { node: "text", blocksImplicitSubmit: true, submit: false, disabled: false };
  const first = { node: "external-image", blocksImplicitSubmit: false, submit: true, disabled: false };
  const second = { ...first, node: "inner-submit" };
  assert.deepEqual(implicitSubmission([first, field, second], field.node), { kind: "button", node: first.node });
  assert.deepEqual(implicitSubmission([{ ...first, disabled: true }, field, second], field.node), { kind: "none" });
  assert.deepEqual(implicitSubmission([field], field.node), { kind: "form" });
  assert.deepEqual(implicitSubmission([field, { ...field, node: "number" }], field.node), { kind: "none" });
  assert.deepEqual(implicitSubmission([], field.node), { kind: "none" });
});

test("Confirm identity rejects a visually identical replacement and every stale binding field", () => {
  const fields = { tag: "button", type: "submit", label: "Send OTP", formaction: "/send", method: "post" };
  const captured = {
    run_id: 7, snapshot_id: "snapshot", element_id: 12, url: "https://example.com/?tab=otp#send",
    fingerprint: confirmFingerprint(fields),
  };
  const target = {
    node: {}, form: {}, activationNode: {},
    connected: true, visible: true, enabled: true, fingerprint: captured.fingerprint,
  };
  const current = (requested = captured, live = target, url = captured.url) =>
    isConfirmTargetCurrent(requested, captured, target, live, url);
  assert.equal(current(), true);
  for (const changed of [{ run_id: 8 }, { snapshot_id: "new" }, { element_id: 11 },
    { url: "https://example.com/" }, { fingerprint: "changed" }]) {
    assert.equal(current({ ...captured, ...changed }), false);
  }
  for (const changed of [{ node: {} }, { activationNode: {} }, { form: {} },
    { connected: false }, { visible: false }, { enabled: false }]) {
    assert.equal(current(captured, { ...target, ...changed }), false);
  }
  for (const changed of [{ tag: "input" }, { type: "button" }, { label: "Buy" },
    { formaction: "/changed" }, { method: "get" }]) {
    assert.equal(current(captured, { ...target, fingerprint: confirmFingerprint({ ...fields, ...changed }) }), false);
  }
  assert.equal(current(captured, target, "https://example.com/?tab=otp#changed"), false);
});

test("confirmation replies are scoped and safety messages carry no model values", () => {
  const binding = { run_id: 7, snapshot_id: "s7", element_id: 2, url: "https://example.com/", fingerprint: "submit" };
  assert.equal(validateMessage({ type: "CHECK_CONFIRM_TARGET", run_id: 8, binding }).ok, false);
  const result = validateMessage({
    type: "CHECK_ACTION_SAFETY", run_id: 7, snapshot_id: "s7",
    action: { action: "type", element_id: 2, press_enter: true, value: "never forward this" },
  });
  assert.ok(result.ok && result.message.type === "CHECK_ACTION_SAFETY");
  assert.deepEqual(result.message.action, { action: "type", element_id: 2, press_enter: true });
  for (const action of [
    { action: "type", element_id: 2 },
    { action: "type", element_id: 2, press_enter: false },
    { action: "select", element_id: 2, press_enter: true },
    { action: "scroll", element_id: 2 },
    { action: "click", element_id: 0 },
    { action: "click", element_id: null },
  ]) assert.equal(validateMessage({
    type: "CHECK_ACTION_SAFETY", run_id: 7, snapshot_id: "s7", action,
  }).ok, false);
  assert.equal(validateMessage({
    type: "CHECK_ACTION_SAFETY", run_id: 7, snapshot_id: "s7", action: { action: "click", element_id: 2 },
  }).ok, true);
  const reply = { type: "ACTION_SAFETY_RESULT", run_id: 7, snapshot_id: "s7", status: "confirm", binding, target_label: "Submit" };
  assert.equal(validateMessage(reply).ok, true);
  assert.equal(validateMessage({ ...reply, status: "clear" }).ok, false);
  assert.equal(validateMessage({ ...reply, snapshot_id: "s8" }).ok, false);
  assert.equal(validateMessage({ type: "CONFIRM_TARGET_RESULT", run_id: 7, valid: "true" }).ok, false);
});

test("Confirm cannot proceed before validation, and a stale result discards and requests a fresh page", () => {
  const binding = { run_id: 7, snapshot_id: "s7", element_id: 2, url: "https://example.com/", fingerprint: "submit" };
  const running = {
    ...INITIAL_TASK_SESSION, status: "running" as const, run_id: 7, tab_id: 90,
    mode: "do" as const, last_error: "stale_snapshot", task_id: "t-confirm",
  };
  const action = { snapshot_id: "s7", action: "click" as const, element_id: 2 };
  const { nextState: waiting } = reduceTask(running, {
    type: "SAFETY_STOP", run_id: 7, step: 2, action,
    pending_confirm: binding, message: "Confirm?", log_entry: "Confirm",
  });
  assert.equal(waiting.last_error, null, "fresh safety step clears the previous stale error");
  for (const event of [
    { type: "CONTINUE", run_id: 7 }, { type: "USER_ACTED", run_id: 7, snapshot_id: "s7" },
    { type: "USER_REPLY", run_id: 7, text: "yes" },
  ] as const) assert.deepEqual(reduceTask(waiting, event).effects, []);
  const approving = reduceTask(waiting, { type: "CONFIRM", run_id: 7, decision: "approve" });
  assert.equal(approving.nextState, waiting);
  assert.deepEqual(approving.effects, [{ type: "VERIFY_CONFIRM", binding, tab_id: 90 }]);
  const checked = { type: "CONFIRM_TARGET_CHECKED", binding, valid: true, tab_active: true } as const;
  assert.deepEqual(reduceTask(waiting, { ...checked, binding: { ...binding, element_id: 3 } }).effects, []);
  const paused = reduceTask(waiting, { type: "PAUSE" }).nextState;
  assert.deepEqual(reduceTask(paused, checked).effects, [], "late check cannot outrun Pause");
  const stale = reduceTask(waiting, { ...checked, valid: false });
  assert.equal(stale.nextState.status, "running");
  assert.equal(stale.nextState.pending_confirm, null);
  assert.equal(stale.nextState.pending_action, null);
  assert.equal(stale.nextState.run_id, 8);
  assert.ok(stale.effects.some((effect) => effect.type === "REQUEST_STEP" && effect.run_id === 8));
  const verified = reduceTask({ ...waiting, last_error: "stale_snapshot" }, checked);
  assert.equal(verified.nextState.status, "running");
  assert.equal(verified.nextState.reason, null);
  assert.equal(verified.nextState.pending_confirm, null);
  assert.equal(verified.nextState.last_error, null);
  assert.deepEqual(verified.effects.filter((effect) => effect.type === "ACT"), [
    { type: "ACT", run_id: 7, action, binding },
  ], "only a verified binding may execute, once");
  assert.deepEqual(reduceTask(verified.nextState, checked).effects, [], "a completed check cannot be replayed");
});

test("leaving the task tab discards a pending Confirm and re-reads only after focus returns", () => {
  const binding = { run_id: 7, snapshot_id: "s7", element_id: 2, url: "https://example.com/", fingerprint: "submit" };
  const waiting = {
    ...INITIAL_TASK_SESSION, status: "waiting_user" as const, reason: "safety" as const, run_id: 7,
    tab_id: 90, mode: "do" as const, pending_confirm: binding, task_id: "t-confirm",
    pending_action: { snapshot_id: "s7", action: "click" as const, element_id: 2 },
  };
  const checked = { type: "CONFIRM_TARGET_CHECKED", binding, valid: true, tab_active: true } as const;
  for (const event of [
    { type: "TAB_SWITCHED", active_tab_id: 91 },
    { ...checked, tab_active: false },
  ] as const) {
    const unfocused = reduceTask(waiting, event);
    assert.equal(unfocused.nextState.run_id, 8);
    assert.equal(unfocused.nextState.status, "running");
    assert.equal(unfocused.nextState.waiting_for_tab_focus, true);
    assert.equal(unfocused.nextState.pending_confirm, null);
    assert.equal(unfocused.nextState.pending_action, null);
    assert.equal(unfocused.effects.some((effect) => effect.type === "REQUEST_STEP"), false);
    assert.deepEqual(reduceTask(unfocused.nextState, checked).effects, [], "late approval is dropped");
    assert.deepEqual(reduceTask(unfocused.nextState, { type: "TAB_SWITCHED", active_tab_id: 92 }).effects, []);
    const focused = reduceTask(unfocused.nextState, { type: "TAB_SWITCHED", active_tab_id: 90 });
    assert.equal(focused.nextState.run_id, 9);
    assert.equal(focused.nextState.waiting_for_tab_focus, false);
    assert.ok(focused.effects.some((effect) => effect.type === "REQUEST_STEP" && effect.run_id === 9));
  }
});

test("worker confirmation checks tab focus and URL after awaiting the live target reply", async () => {
  const binding = { run_id: 7, snapshot_id: "s7", element_id: 2, url: "https://example.com/", fingerprint: "submit" };
  let tab: { active: boolean; url: string } | null = { active: true, url: binding.url };
  let current = true;
  let reads = 0;
  let checks = 0;
  const readTab = async () => { reads += 1; return tab; };
  const verify = (change: () => void = () => {}) => verifyFocusedConfirm(binding, () => current, readTab, async () => {
    checks += 1;
    await Promise.resolve();
    change();
    return true;
  });
  assert.equal(await verify(), "valid");
  assert.equal(reads, 2);
  assert.equal(checks, 1);
  assert.equal(await verify(() => { tab = { ...tab!, active: false }; }), "inactive");
  assert.equal(reads, 4, "the worker rechecks focus after a successful target check");
  assert.equal(await verify(), "inactive");
  assert.equal(checks, 2, "never ask an inactive tab to confirm");
  tab = { active: true, url: binding.url };
  assert.equal(await verify(() => { current = false; }), "cancelled");
  assert.equal(reads, 6, "cancelled check drops the result before another await");
  current = true;
  assert.equal(await verify(() => { tab = { active: true, url: binding.url + "#new" }; }), "stale");
  tab = { active: true, url: binding.url };
  assert.equal(await verify(() => { tab = null; }), "tab_closed");
});

test("an observed focus loss remains invalid across quick away-and-back, during or after live verification", async () => {
  const binding = { run_id: 7, snapshot_id: "s7", element_id: 2, url: "https://example.com/", fingerprint: "submit" };
  const original = { binding, tabId: 90, windowId: 12, lost: false };
  let scope = original;
  const observe = (event) => { scope = noteConfirmFocus(scope, event); };
  const current = () => confirmFocusIsCurrent(scope, binding);
  const read = async () => ({ active: true, url: binding.url }); // async focus samples both see A
  observe({ type: "tab", tabId: 99, windowId: 42 });
  assert.equal(scope, original, "an activation in an unrelated background window is not a loss");
  assert.equal(current(), true);

  let finishCheck;
  let startedCheck;
  const started = new Promise<void>((resolve) => { startedCheck = resolve; });
  const checking = verifyFocusedConfirm(binding, current, read, () => {
    startedCheck();
    return new Promise<boolean>((resolve) => { finishCheck = resolve; });
  });
  await started;
  observe({ type: "tab", tabId: 91, windowId: 12 });
  observe({ type: "tab", tabId: 90, windowId: 12 });
  assert.equal(current(), false, "returning to the task tab cannot revive confirmation");
  finishCheck(true);
  assert.equal(await checking, "cancelled", "drop even a successful late reply");

  scope = original;
  assert.equal(await verifyFocusedConfirm(binding, current, read, async () => true), "valid");
  observe({ type: "window", windowId: 42 });
  observe({ type: "window", windowId: 12 });
  assert.equal(current(), false, "the result dispatch must also check the latch");

  const waiting = {
    ...INITIAL_TASK_SESSION, status: "waiting_user" as const, reason: "safety" as const, run_id: 7,
    tab_id: 90, mode: "do" as const, pending_confirm: binding, task_id: "t-confirm",
    pending_action: { snapshot_id: "s7", action: "click" as const, element_id: 2 },
  };
  const loss = { type: "CONFIRM_FOCUS_LOST", binding, tab_id: 90 } as const;
  const discarded = reduceTask(waiting, loss);
  assert.equal(discarded.nextState.pending_confirm, null);
  assert.equal(discarded.nextState.waiting_for_tab_focus, true);
  assert.equal(discarded.effects.some((effect) => effect.type === "REQUEST_STEP"), false);
  assert.deepEqual(reduceTask(discarded.nextState, {
    type: "CONFIRM_TARGET_CHECKED", binding, valid: true, tab_active: true,
  }).effects, []);
  const resumed = reduceTask(discarded.nextState, { type: "TAB_SWITCHED", active_tab_id: 90 });
  assert.ok(resumed.effects.some((effect) => effect.type === "REQUEST_STEP"));

  const freshBinding = { ...binding, run_id: resumed.nextState.run_id, snapshot_id: "s9" };
  const fresh = { ...waiting, run_id: freshBinding.run_id, pending_confirm: freshBinding };
  assert.deepEqual(reduceTask(fresh, loss).effects, [], "old scoped focus loss cannot disturb a new binding");
  assert.equal(confirmFocusIsCurrent({ ...original, binding: freshBinding }, freshBinding), true);
});

test("Stop race aborts in-flight fetch, drops late response, and emits no cursor effect", async () => {
  let state = reduceTask(INITIAL_TASK_SESSION, {
    type: "START",
    goal: "Slow step",
    mode: "guide",
    tab_id: 1,
  }).nextState;
  const startRunId = state.run_id;
  const controller = new AbortController();

  let resolveFetch;
  const slowFetch = (_url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      });
      resolveFetch = () =>
        resolve(new Response(JSON.stringify({ step: 1, action: { snapshot_id: "s1", action: "click", element_id: 1 } }), { status: 200 }));
    });

  const pending = fetchStepWithRetry({
    url: "http://127.0.0.1:8000/tasks/t/step",
    body: { mode: "guide" },
    requestId: "req-1",
    expectedRunId: startRunId,
    getRunId: () => state.run_id,
    signal: controller.signal,
    fetchImpl: slowFetch,
  });

  // User presses Stop while /step is in flight.
  const stopped = reduceTask(state, { type: "STOP" });
  state = stopped.nextState;
  assert.ok(state.run_id > startRunId);
  assert.ok(stopped.effects.some((e) => e.type === "ABORT_FETCH"));
  controller.abort();
  resolveFetch?.();

  const outcome = await pending;
  assert.equal(outcome.kind, "aborted");
  // Even if caller mistakenly dispatched a late GUIDE_STEP with the old run_id, it is dropped.
  const late = reduceTask(state, {
    type: "GUIDE_STEP",
    run_id: startRunId,
    step: 1,
    action: { snapshot_id: "s1", action: "click", element_id: 1 },
    amber_warning: false,
    message: "Too late",
    log_entry: "late",
  });
  assert.deepEqual(late.effects, []);
  assert.equal(late.nextState.status, "stopped");
});

test("fetchStepWithRetry retries once with same request_id on network/502/503/504, handles 429 pause", async () => {
  // 1. Network error -> retries once with identical request_id -> succeeds.
  const seenReqIds = [];
  let calls = 0;
  const flakyNet = async (_url, init) => {
    calls += 1;
    seenReqIds.push(JSON.parse(init.body).request_id);
    if (calls === 1) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ step: 1, action: { snapshot_id: "s1", action: "click", element_id: 1 } }), { status: 200 });
  };
  const netOutcome = await fetchStepWithRetry({
    url: "http://127.0.0.1:8000/tasks/t/step",
    body: { mode: "guide" },
    requestId: "uuid-same",
    expectedRunId: 5,
    getRunId: () => 5,
    signal: new AbortController().signal,
    fetchImpl: flakyNet,
  });
  assert.equal(netOutcome.kind, "ok");
  assert.deepEqual(seenReqIds, ["uuid-same", "uuid-same"]);

  // 2. Repeated 503 retries once (2 total) then returns backend_error.
  let s503Calls = 0;
  const bad503 = await fetchStepWithRetry({
    url: "http://127.0.0.1:8000/tasks/t/step",
    body: { mode: "guide" },
    requestId: "uuid-503",
    expectedRunId: 5,
    getRunId: () => 5,
    signal: new AbortController().signal,
    fetchImpl: async () => {
      s503Calls += 1;
      return new Response("down", { status: 503 });
    },
  });
  assert.equal(s503Calls, 2);
  assert.deepEqual(bad503, { kind: "backend_error", status: 503 });

  // 3. 502 with changed run_id does NOT retry.
  let runId = 5;
  let abortedCalls = 0;
  const noRetry = await fetchStepWithRetry({
    url: "http://127.0.0.1:8000/tasks/t/step",
    body: { mode: "guide" },
    requestId: "uuid-502",
    expectedRunId: 5,
    getRunId: () => runId,
    signal: new AbortController().signal,
    fetchImpl: async () => {
      abortedCalls += 1;
      runId = 6;
      return new Response("bad gateway", { status: 502 });
    },
  });
  assert.equal(abortedCalls, 1);
  assert.equal(noRetry.kind, "aborted");

  // 4. HTTP 429 pauses with pause_reason: rate_limited (preserving Retry-After).
  const rateOutcome = await fetchStepWithRetry({
    url: "http://127.0.0.1:8000/tasks/t/step",
    body: { mode: "guide" },
    requestId: "uuid-429",
    expectedRunId: 1,
    getRunId: () => 1,
    signal: new AbortController().signal,
    fetchImpl: async () =>
      new Response("rate limited", { status: 429, headers: { "Retry-After": "12" } }),
  });
  assert.deepEqual(rateOutcome, { kind: "rate_limited", retryAfterSeconds: 12 });
  const running = reduceTask(INITIAL_TASK_SESSION, {
    type: "START",
    goal: "G",
    mode: "guide",
    tab_id: 1,
  }).nextState;
  const paused429 = reduceTask(running, {
    type: "RATE_LIMITED",
    run_id: running.run_id,
    retry_after_seconds: 12,
  });
  assert.equal(paused429.nextState.status, "paused");
  assert.equal(paused429.nextState.pause_reason, "rate_limited");
  assert.equal(paused429.nextState.last_error, null);
});

test("WORKER_RESTART pauses running tasks without replay and re-reads waiting_user dropping pending_confirm", () => {
  const runningState = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-restart",
    tab_id: 10,
    status: "running",
    run_id: 4,
    request_id: "req-old",
  };
  const recoveredRunning = reduceTask(runningState, { type: "WORKER_RESTART" });
  assert.equal(recoveredRunning.nextState.status, "paused");
  assert.equal(recoveredRunning.nextState.pause_reason, "worker_restart");
  assert.equal(recoveredRunning.nextState.request_id, null);
  assert.equal(recoveredRunning.nextState.run_id, 5);
  assert.ok(recoveredRunning.effects.some((e) => e.type === "ABORT_FETCH"));
  assert.ok(recoveredRunning.effects.some((e) => e.type === "CLEAR_CURSOR"));
  assert.equal(
    recoveredRunning.effects.some((e) => e.type === "REQUEST_STEP" || e.type === "SHOW_GUIDE"),
    false,
  );
  // Resuming after restart asks for a fresh step (new request_id).
  const resumed = reduceTask(recoveredRunning.nextState, { type: "RESUME" });
  assert.equal(resumed.nextState.status, "running");
  assert.equal(resumed.nextState.request_id, null);
  assert.ok(resumed.effects.some((e) => e.type === "REQUEST_STEP"));

  const waitingState = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-wait",
    tab_id: 12,
    status: "waiting_user",
    reason: "safety",
    run_id: 6,
    pending_confirm: {
      run_id: 6,
      snapshot_id: "s1",
      element_id: 2,
      url: "https://example.com",
      fingerprint: "button|submit",
    },
  };
  const recoveredWaiting = reduceTask(waitingState, { type: "WORKER_RESTART" });
  assert.equal(recoveredWaiting.nextState.status, "waiting_user");
  assert.equal(recoveredWaiting.nextState.reason, "safety");
  assert.equal(recoveredWaiting.nextState.pending_confirm, null);
  assert.ok(
    recoveredWaiting.effects.some(
      (e) => e.type === "REINJECT_AND_READ" && e.tab_id === 12,
    ),
  );
});

test("worker restart invalidates old Guide targets and Continue obtains fresh guidance", () => {
  const oldAction = { snapshot_id: "s-old", action: "click" as const, element_id: 2 };
  const waiting = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-guide", tab_id: 10, run_id: 6, step: 1,
    status: "waiting_user" as const, reason: "guide_action" as const,
    pending_action: oldAction, amber_warning: true, message: "This may submit or pay. Check first.",
  };
  const recovered = reduceTask(waiting, { type: "WORKER_RESTART" });
  const state = recovered.nextState;
  assert.equal(state.status, "waiting_user");
  assert.equal(state.reason, "guide_action");
  assert.equal(state.run_id, 7);
  assert.equal(state.pending_action, null);
  assert.equal(state.pending_confirm, null);
  assert.equal(state.amber_warning, false);
  assert.match(state.message, /Press Continue to re-read/);
  assert.deepEqual(recovered.effects.map((effect) => effect.type),
    ["CLEAR_CURSOR", "PERSIST", "EMIT_STATE", "REINJECT_AND_READ"]);

  const oldSignal = { type: "USER_ACTED" as const, run_id: 6, snapshot_id: oldAction.snapshot_id };
  assert.deepEqual(reduceTask(state, oldSignal).effects, []);
  assert.deepEqual(reduceTask(state, { ...oldSignal, run_id: 7 }).effects, []);
  assert.deepEqual(reduceTask(state, { type: "CONTINUE", run_id: 6 }).effects, []);

  const continued = reduceTask(state, { type: "CONTINUE", run_id: 7 });
  assert.equal(continued.nextState.status, "running");
  assert.equal(continued.nextState.run_id, 8);
  assert.equal(continued.nextState.request_id, null);
  assert.ok(continued.effects.some((effect) => effect.type === "REQUEST_STEP" && effect.run_id === 8));
  const fresh = reduceTask(continued.nextState, {
    type: "GUIDE_STEP", run_id: 8, step: 2,
    action: { ...oldAction, snapshot_id: "s-fresh", element_id: 9 },
    message: "Fresh target", amber_warning: false, log_entry: "Step 2",
  });
  assert.ok(fresh.effects.some((effect) => effect.type === "SHOW_GUIDE" && effect.action.snapshot_id === "s-fresh"));
  assert.deepEqual(reduceTask(fresh.nextState, { ...oldSignal, run_id: 8 }).effects, []);
  assert.equal(reduceTask(fresh.nextState, { ...oldSignal, run_id: 8, snapshot_id: "s-fresh" }).nextState.status, "running");

  const question = reduceTask({ ...waiting, reason: "question", message: "What is the date?" },
    { type: "WORKER_RESTART" });
  assert.equal(question.nextState.message, "What is the date?", "a waiting question still needs its reply");
});

test("interrupted task creation restarts from CREATE_TASK on resume, focus return, and popup changes", () => {
  const start = reduceTask(INITIAL_TASK_SESSION, { type: "START", goal: "Find bus", mode: "guide", tab_id: 1 });
  const work = (effects) => effects.filter((effect) => effect.type === "CREATE_TASK" || effect.type === "REQUEST_STEP");
  const expectCreate = (result, tabId = 1) => {
    assert.equal(result.nextState.tab_id, tabId);
    assert.equal(result.nextState.task_id, null);
    assert.deepEqual(work(result.effects), [{
      type: "CREATE_TASK", run_id: result.nextState.run_id, goal: "Find bus", mode: result.nextState.mode,
    }]);
  };
  expectCreate(start);

  const paused = reduceTask(start.nextState, { type: "PAUSE" });
  assert.deepEqual(work(paused.effects), []);
  expectCreate(reduceTask(paused.nextState, { type: "RESUME" }));

  const restarted = reduceTask(start.nextState, { type: "WORKER_RESTART" });
  assert.equal(restarted.nextState.status, "paused");
  assert.deepEqual(work(restarted.effects), []);
  expectCreate(reduceTask(restarted.nextState, { type: "RESUME" }));

  const away = reduceTask(start.nextState, { type: "TAB_SWITCHED", active_tab_id: 99 });
  assert.deepEqual(work(away.effects), []);
  const back = reduceTask(away.nextState, { type: "TAB_SWITCHED", active_tab_id: 1 });
  expectCreate(back);
  assert.deepEqual(work(reduceTask(back.nextState, { type: "TAB_SWITCHED", active_tab_id: 1 }).effects), []);

  // Pausing away from the task tab cannot create until focus returns, and
  // focus changes while paused never start work by themselves.
  const pausedAway = reduceTask(away.nextState, { type: "PAUSE" });
  const resumedAway = reduceTask(pausedAway.nextState, { type: "RESUME" });
  assert.equal(resumedAway.nextState.waiting_for_tab_focus, true);
  assert.deepEqual(work(resumedAway.effects), []);
  expectCreate(reduceTask(resumedAway.nextState, { type: "TAB_SWITCHED", active_tab_id: 1 }));
  const returnedWhilePaused = reduceTask(pausedAway.nextState, { type: "TAB_SWITCHED", active_tab_id: 1 });
  assert.deepEqual(work(returnedWhilePaused.effects), []);
  expectCreate(reduceTask(returnedWhilePaused.nextState, { type: "RESUME" }));

  const popup = reduceTask(start.nextState, { type: "TAB_CREATED", tab_id: 2, opener_tab_id: 1 });
  expectCreate(popup, 2);
  expectCreate(reduceTask(popup.nextState, { type: "TAB_CLOSED", tab_id: 2 }));
  const pausedPopup = reduceTask(paused.nextState, { type: "TAB_CREATED", tab_id: 2, opener_tab_id: 1 });
  assert.deepEqual(work(pausedPopup.effects), []);
  assert.deepEqual(work(reduceTask(pausedPopup.nextState, { type: "TAB_CLOSED", tab_id: 2 }).effects), []);

  const stopped = reduceTask(start.nextState, { type: "STOP" });
  for (const event of [
    { type: "RESUME" },
    { type: "TAB_SWITCHED", active_tab_id: 1 },
    { type: "TAB_CREATED", tab_id: 2, opener_tab_id: 1 },
  ] as const) assert.deepEqual(work(reduceTask(stopped.nextState, event).effects), []);
});

test("task creation claims only the current ID and ends known stale or competing replies", () => {
  const started = reduceTask(INITIAL_TASK_SESSION, { type: "START", goal: "G", mode: "do", tab_id: 1 }).nextState;
  const createdEvent = { type: "TASK_CREATED", run_id: started.run_id, task_id: "task-a" } as const;
  const created = reduceTask(started, createdEvent);
  assert.equal(created.nextState.task_id, "task-a");
  assert.deepEqual(created.effects.filter((effect) => effect.type === "REQUEST_STEP"), [
    { type: "REQUEST_STEP", run_id: started.run_id, mode: "do" },
  ]);
  assert.deepEqual(reduceTask(created.nextState, createdEvent).effects, []);
  const competing = reduceTask(created.nextState, { ...createdEvent, task_id: "task-b" });
  assert.equal(competing.nextState, created.nextState);
  assert.deepEqual(competing.effects, [{ type: "END_TASK", task_id: "task-b", status: "stopped", failure_reason: null }]);

  for (const event of [
    { type: "STOP" }, { type: "PAUSE" }, { type: "WORKER_RESTART" },
    { type: "TAB_SWITCHED", active_tab_id: 99 }, { type: "TAB_CREATED", tab_id: 2, opener_tab_id: 1 },
  ] as const) {
    const interrupted = reduceTask(started, event).nextState;
    const stale = reduceTask(interrupted, createdEvent);
    assert.equal(stale.nextState, interrupted);
    assert.deepEqual(stale.effects, [{ type: "END_TASK", task_id: "task-a", status: "stopped", failure_reason: null }]);
  }
});

test("tab switch waits/resumes, popup follows openerTabId, tab close ends task, restricted URL pauses", () => {
  const running = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-tabs",
    tab_id: 1,
    status: "running",
    run_id: 1,
  };

  // Switching away waits and aborts in-flight work; switching back resumes.
  const away = reduceTask(running, { type: "TAB_SWITCHED", active_tab_id: 99 });
  assert.equal(away.nextState.waiting_for_tab_focus, true);
  assert.ok(away.effects.some((e) => e.type === "ABORT_FETCH"));
  const back = reduceTask(away.nextState, { type: "TAB_SWITCHED", active_tab_id: 1 });
  assert.equal(back.nextState.waiting_for_tab_focus, false);
  assert.ok(back.effects.some((e) => e.type === "REQUEST_STEP"));

  // Popup opened by task tab becomes tracked tab; closing popup returns to opener.
  const unrelated = reduceTask(back.nextState, {
    type: "TAB_CREATED",
    tab_id: 50,
    opener_tab_id: 77,
  });
  assert.equal(unrelated.nextState.tab_id, 1);

  const popupOpened = reduceTask(back.nextState, {
    type: "TAB_CREATED",
    tab_id: 2,
    opener_tab_id: 1,
  });
  assert.equal(popupOpened.nextState.tab_id, 2);
  assert.deepEqual(popupOpened.nextState.tab_stack, [1]);
  assert.ok(popupOpened.effects.some((e) => e.type === "CLEAR_CURSOR" && e.tab_id === 1));

  // Mid-task restricted URL pauses with restricted_page.
  const restricted = reduceTask(popupOpened.nextState, {
    type: "TAB_NAVIGATED",
    tab_id: 2,
    is_restricted: true,
  });
  assert.equal(restricted.nextState.status, "paused");
  assert.equal(restricted.nextState.pause_reason, "restricted_page");
  assert.ok(restricted.effects.some((e) => e.type === "ABORT_FETCH"));
  assert.ok(restricted.effects.some((e) => e.type === "CLEAR_CURSOR"));

  // Closing popup returns tracking to opener tab 1 (even while paused).
  const popupClosed = reduceTask(restricted.nextState, { type: "TAB_CLOSED", tab_id: 2 });
  assert.equal(popupClosed.nextState.tab_id, 1);
  assert.deepEqual(popupClosed.nextState.tab_stack, []);

  // Closing opener tab when no opener remains fails with tab_closed and emits END_TASK.
  const closedFinal = reduceTask(popupClosed.nextState, { type: "TAB_CLOSED", tab_id: 1 });
  assert.equal(closedFinal.nextState.status, "failed");
  assert.equal(closedFinal.nextState.last_error, "tab_closed");
  assert.ok(
    closedFinal.effects.some(
      (e) =>
        e.type === "END_TASK" &&
        e.task_id === "t-tabs" &&
        e.status === "failed" &&
        e.failure_reason === "tab_closed",
    ),
  );

  // Closing an opener buried in tab_stack cleans it out without losing active popup.
  const withStack = { ...running, tab_id: 2, tab_stack: [1] };
  const openerGone = reduceTask(withStack, { type: "TAB_CLOSED", tab_id: 1 });
  assert.equal(openerGone.nextState.tab_id, 2);
  assert.deepEqual(openerGone.nextState.tab_stack, []);
  const thenPopupGone = reduceTask(openerGone.nextState, { type: "TAB_CLOSED", tab_id: 2 });
  assert.equal(thenPopupGone.nextState.status, "failed");
  assert.equal(thenPopupGone.nextState.last_error, "tab_closed");

  // Starting a new task while another task is active ends the previous task cleanly.
  const replaced = reduceTask(running, {
    type: "START",
    goal: "Second goal",
    mode: "do",
    tab_id: 5,
  });
  assert.ok(
    replaced.effects.some(
      (e) => e.type === "END_TASK" && e.task_id === "t-tabs" && e.status === "stopped",
    ),
  );
  assert.equal(replaced.nextState.tab_id, 5);
  assert.deepEqual(replaced.nextState.tab_stack, []);
});

test("only a newly tracked opener popup defers its first complete blank document", () => {
  const blank = { url: "about:blank", status: "complete" };
  const local = { url: "https://example.test/popup", status: "complete" };
  assert.equal(canReadTabDocument(blank, true), false);
  assert.equal(canReadTabDocument({ status: "complete" }, true), false);
  assert.equal(canReadTabDocument({ ...blank, pendingUrl: local.url }, true), false);
  assert.equal(canReadTabDocument({ ...local, status: "loading" }, true), false);
  assert.equal(canReadTabDocument(local, true), true);
  // Ordinary later about:blank still reaches the normal restricted-URL check.
  assert.equal(canReadTabDocument(blank, false), true);
  assert.equal(isRestrictedUrl(blank.url), true);

  const running = { ...INITIAL_TASK_SESSION, tab_id: 1, status: "running", run_id: 2 };
  const opened = reduceTask(running, {
    type: "TAB_CREATED", tab_id: 3, opener_tab_id: 1, awaiting_initial_navigation: true,
  }).nextState;
  assert.deepEqual(opened.pending_initial_popup_ids, [3]);
  assert.deepEqual(reduceTask(opened, { type: "POPUP_READY", run_id: 2, tab_id: 3 }).effects, []);
  assert.deepEqual(reduceTask(opened, { type: "POPUP_READY", run_id: 3, tab_id: 3 }).nextState.pending_initial_popup_ids, []);
  assert.deepEqual(reduceTask(opened, { type: "TAB_CLOSED", tab_id: 3 }).nextState.pending_initial_popup_ids, []);
});

test("hashPageState is stable across observations and reflects visible page changes", () => {
  const element = {
    id: 1, tag: "input", role: "textbox", input_type: "text", label: "From",
    value: "Mysuru", filled: true, checked: null, expanded: null, disabled: false,
    required: false, options: null, options_truncated: false, in_viewport: true,
    sensitive: null, error: null,
  };
  const page = {
    snapshot_id: "s1", url: "https://example.test/search", title: "Search",
    headings: ["Buses"], alerts: [], text: "From Mysuru", omitted_count: 0,
    has_captcha: false, has_payment_frame: false, iframe_count: 0, elements: [element],
  };
  const click = { action: "click", element_id: 1, snapshot_id: "s1" } as const;
  const renumbered = { ...element, id: 8 };
  const later = { ...click, element_id: 8, snapshot_id: "s2" };
  assert.equal(hashAction(click, page), hashAction(later, { ...page, elements: [renumbered] }));
  assert.notEqual(hashAction(click, page), hashAction(later, { ...page, elements: [element, renumbered] }));
  const baseline = hashPageState(page);
  assert.notEqual(hashPageState(page, 0, 100), baseline);
  assert.match(baseline, /^[0-9a-f]{8}$/);
  assert.equal(hashPageState({ ...page, snapshot_id: "s2", title: "Changed title", omitted_count: 4 }), baseline);
  assert.notEqual(hashPageState({ ...page, url: "https://example.test/results" }), baseline);
  assert.notEqual(hashPageState({ ...page, text: "From Bengaluru" }), baseline);
  assert.notEqual(hashPageState({ ...page, headings: ["Trains"] }), baseline);
  assert.notEqual(hashPageState({ ...page, alerts: ["No buses"] }), baseline);
  for (const change of [
    { role: "combobox" }, { label: "To" }, { value: "Bengaluru" },
    { checked: true }, { expanded: true },
  ]) {
    assert.notEqual(
      hashPageState({ ...page, elements: [{ ...element, ...change }] }),
      baseline,
      JSON.stringify(change),
    );
  }
});

test("ask_user replies and Continue report previous state changes and user_reply", () => {
  const running = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-question", tab_id: 10, status: "running" as const,
    run_id: 4, mode: "guide" as const,
  };
  const asked = reduceTask(running, {
    type: "ASK_USER", run_id: 4, step: 3, message: "Which departure?",
    log_entry: "Step 3: ask_user — Which departure?", page_hash: "hash-before",
  });
  assert.equal(asked.nextState.status, "waiting_user");
  assert.equal(asked.nextState.reason, "question");
  assert.equal(asked.nextState.pending_page_hash, "hash-before");

  // Only a question accepts a reply, and only up to 500 characters.
  assert.deepEqual(reduceTask(asked.nextState, {
    type: "USER_ACTED", run_id: 4, snapshot_id: "s-4-3",
  }).effects, []);
  assert.deepEqual(reduceTask(asked.nextState, {
    type: "USER_REPLY", run_id: 4, text: "a".repeat(MAX_TEXT_LENGTH + 1),
  }).effects, []);
  const replied = reduceTask(asked.nextState, {
    type: "USER_REPLY", run_id: 4, text: "The 8:15 bus",
  });
  assert.equal(replied.nextState.status, "running");
  assert.equal(replied.nextState.run_id, 5);
  assert.equal(replied.nextState.pending_page_hash, null);
  assert.ok(replied.nextState.pending_result);
  assert.ok(!replied.nextState.ui_log.join(" ").includes("8:15"));
  const sent = reduceTask(replied.nextState, { type: "RESULT_SENT", run_id: 5 });
  const blocked = reduceTask(sent.nextState, { type: "CONTENT_SILENT", run_id: 5 });
  const retry = reduceTask(blocked.nextState, { type: "CONTINUE", run_id: 6 });
  assert.equal(retry.nextState.pending_result, null);
  assert.deepEqual(buildStepPayload(replied.nextState.pending_result, "hash-before"), {
    previous: { step: 3, success: true, error: null, state_changed: false },
    user_reply: "The 8:15 bus",
  });
  assert.deepEqual(buildStepPayload(replied.nextState.pending_result, "hash-after"), {
    previous: { step: 3, success: true, error: null, state_changed: true },
    user_reply: "The 8:15 bus",
  });

  // Continue on a question sends user_reply: null and compares page hashes.
  const continued = reduceTask(asked.nextState, { type: "CONTINUE", run_id: 4 });
  assert.equal(continued.nextState.status, "running");
  assert.ok(continued.nextState.pending_result);
  assert.deepEqual(buildStepPayload(continued.nextState.pending_result, "hash-after"), {
    previous: { step: 3, success: true, error: null, state_changed: true },
    user_reply: null,
  });
  assert.equal(reduceTask(asked.nextState, {
    type: "USER_REPLY", run_id: 4, text: "b".repeat(MAX_TEXT_LENGTH),
  }).nextState.status, "running");

  // The next model action replaces the unreported result and baseline.
  const nextStep = reduceTask(continued.nextState, {
    type: "GUIDE_STEP", run_id: 5, step: 4,
    action: { snapshot_id: "s-5-4", action: "click", element_id: 1 },
    amber_warning: false, message: "Click Search", log_entry: "Step 4: click",
    page_hash: "hash-next",
  });
  assert.equal(nextStep.nextState.pending_result, null);
  const nextContinue = reduceTask(nextStep.nextState, { type: "CONTINUE", run_id: 5 });
  assert.deepEqual(buildStepPayload(nextContinue.nextState.pending_result, "hash-next"), {
    previous: { step: 4, success: true, error: null, state_changed: false },
    user_reply: null,
  });
});

test("rejected Confirm reports user_rejected and 10s silence offers Continue recovery", () => {
  const waiting = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-safety", tab_id: 10, status: "waiting_user" as const,
    reason: "safety" as const, run_id: 7, step: 2, pending_page_hash: "before",
    pending_confirm: {
      run_id: 7, snapshot_id: "s7", element_id: 2,
      url: "https://example.test/", fingerprint: "submit",
    },
  };
  const rejected = reduceTask(waiting, { type: "CONFIRM", run_id: 7, decision: "reject" });
  assert.ok(rejected.nextState.pending_result);
  assert.deepEqual(buildStepPayload(rejected.nextState.pending_result, "before"), {
    previous: { step: 2, success: false, error: "user_rejected", state_changed: false },
    user_reply: null,
  });

  const running = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-silent", tab_id: 10, status: "running" as const, run_id: 9,
    request_id: "req-in-flight", pending_page_hash: "old",
  };
  const silent = reduceTask(running, { type: "CONTENT_SILENT", run_id: 9 });
  assert.equal(silent.nextState.status, "waiting_user");
  assert.equal(silent.nextState.reason, "guide_action");
  assert.equal(silent.nextState.message, CONTENT_SILENCE_MESSAGE);
  assert.equal(CONTENT_SILENCE_MESSAGE, "Close any dialog, then press Continue");
  assert.equal(silent.nextState.last_error, "timeout");
  assert.equal(silent.nextState.request_id, null);
  assert.equal(silent.nextState.run_id, 10);
  assert.ok(silent.effects.some((effect) => effect.type === "ABORT_FETCH"));
  assert.ok(silent.effects.some((effect) => effect.type === "CLEAR_CURSOR"));
  assert.deepEqual(reduceTask(silent.nextState, { type: "CONTENT_SILENT", run_id: 9 }).effects, []);

  const retried = reduceTask(silent.nextState, { type: "CONTINUE", run_id: 10 });
  assert.equal(retried.nextState.status, "running");
  assert.equal(retried.nextState.run_id, 11);
  assert.equal(retried.nextState.request_id, null);
  assert.ok(retried.effects.some((effect) => effect.type === "REQUEST_STEP" && effect.run_id === 11));
});

test("Pause freezes pending work and Resume re-observes with a new request", () => {
  const running = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-pause", tab_id: 10, status: "running" as const, run_id: 2,
    request_id: "req-2",
    pending_result: {
      step: 1, success: true, error: null, page_hash: "before", user_reply: "Friday",
    },
  };
  const paused = reduceTask(running, { type: "PAUSE" });
  assert.equal(paused.nextState.status, "paused");
  assert.equal(paused.nextState.run_id, 3);
  assert.equal(paused.nextState.request_id, null);
  assert.deepEqual(paused.nextState.pending_result, running.pending_result);
  assert.ok(paused.effects.some((effect) => effect.type === "ABORT_FETCH"));
  assert.deepEqual(reduceTask(paused.nextState, { type: "PAUSE" }).effects, []);

  const resumed = reduceTask(paused.nextState, { type: "RESUME" });
  assert.equal(resumed.nextState.status, "running");
  assert.equal(resumed.nextState.run_id, 4);
  assert.equal(resumed.nextState.request_id, null);
  assert.ok(resumed.effects.some((effect) => effect.type === "REQUEST_STEP" && effect.run_id === 4));
  assert.deepEqual(buildStepPayload(resumed.nextState.pending_result, "after"), {
    previous: { step: 1, success: true, error: null, state_changed: true },
    user_reply: "Friday",
  });
});

test("only the active tab in the currently focused browser window qualifies", async () => {
  let focused = 7;
  const getFocusedWindow = async () => ({ id: focused, focused: focused !== 0 });
  const getActiveTab = async (windowId: number) => ({ id: windowId * 10 });
  assert.equal(await resolveFocusedTabId(getFocusedWindow, getActiveTab), 70);
  focused = 8;
  assert.equal(await resolveFocusedTabId(getFocusedWindow, getActiveTab), 80);
  focused = 7;
  assert.equal(await resolveFocusedTabId(getFocusedWindow, getActiveTab), 70, "window focus alone restores the task tab");
  assert.equal(await resolveFocusedTabId(getFocusedWindow, async (windowId) => {
    focused = 8;
    return { id: windowId * 10 };
  }), null, "ignore a target sampled from a window that lost focus");
  focused = 0;
  assert.equal(await resolveFocusedTabId(getFocusedWindow, getActiveTab), null);
});

test("Confirm goes stale if navigation starts before or during the live target check", async () => {
  const url = "https://example.test/confirm";
  const binding = { run_id: 2, snapshot_id: "s1", element_id: 1, url, fingerprint: "f" };
  const initial = { active: true, url, status: "complete" };
  const navigating = { ...initial, pendingUrl: url, status: "loading" };
  assert.equal(await verifyFocusedConfirm(binding, () => true, async () => navigating, async () => {
    assert.fail("must not check an outgoing document");
  }), "stale");
  let next = initial;
  assert.equal(await verifyFocusedConfirm(binding, () => true, async () => next, async () => {
    next = navigating;
    return true;
  }), "stale");
});


test("payment pauses retain unsent results and manual safety Continue never invents success", () => {
  const pending = { step: 2, success: false, error: "user_rejected" as const, page_hash: "old", user_reply: null };
  const running = {
    ...INITIAL_TASK_SESSION, task_id: "t-payment", tab_id: 10,
    status: "running" as const, run_id: 4, step: 2, pending_result: pending,
  };
  const blocked = reduceTask(running, { type: "PAYMENT_FRAME", run_id: 4 });
  assert.equal(blocked.nextState.status, "waiting_user");
  assert.equal(blocked.nextState.reason, "safety");
  assert.equal(blocked.nextState.pending_result, pending);
  assert.equal(blocked.effects.some((effect) => effect.type === "REQUEST_STEP"), false);
  assert.deepEqual(reduceTask(blocked.nextState, { type: "USER_ACTED", run_id: 4, snapshot_id: "s4" }).effects, []);
  const continued = reduceTask(blocked.nextState, { type: "CONTINUE", run_id: 4 });
  assert.equal(continued.nextState.pending_result, pending);
  assert.deepEqual(buildStepPayload(continued.nextState.pending_result, "new").previous, {
    step: 2, success: false, error: "user_rejected", state_changed: true,
  });
  for (const input of ["password", "otp", "card", "captcha", "file"]) {
    const action = { snapshot_id: "s4", action: "type" as const, element_id: 1 };
    const manual = reduceTask({ ...running, pending_result: null }, {
      type: "SAFETY_STOP", run_id: 4, step: 3, action,
      message: `Complete ${input} manually`, pending_confirm: null, log_entry: "Safety stop",
    });
    assert.equal(manual.nextState.reason, "safety");
    assert.equal(reduceTask(manual.nextState, { type: "CONTINUE", run_id: 4 }).nextState.pending_result, null);
  }
});

test("hidden file triggers and nested interactive captions have no duplicate clickable entry", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const wrapper = append(body, makeElement(doc, "div"));
  const trigger = append(wrapper, makeElement(doc, "button", { text: "Choose file" }));
  append(trigger, makeElement(doc, "span", { attrs: { role: "button" }, text: "Upload" }));
  append(wrapper, makeElement(doc, "input", { type: "file", display: "none", rect: ZERO_RECT }));
  const observed = observe(doc);
  assert.equal(observed.pageState.elements.length, 1);
  assert.equal(observed.pageState.elements[0].input_type, "file");
  assert.equal(observed.triggerMap.get(observed.pageState.elements[0].id)?.deref(), trigger);
  assert.equal(observed.pageState.omitted_count, 0);
});

test("Do reports a no-op click once and drops late results after interruption", () => {
  const running = {
    ...INITIAL_TASK_SESSION, status: "running" as const, task_id: "t-do", tab_id: 10,
    run_id: 3, mode: "do" as const,
  };
  const step = {
    type: "DO_STEP", run_id: 3, step: 1, action: { action: "click", snapshot_id: "s", element_id: 1 },
    message: null, log_entry: "Click",
  } as const;
  const { nextState: acting, effects } = reduceTask(running, step);
  assert.equal(effects.filter((effect) => effect.type === "ACT").length, 1);
  assert.deepEqual(reduceTask(acting, step).effects, []);
  const result = { type: "ACT_FINISHED", run_id: 3, success: true, state_changed: false, error: null } as const;
  const finished = reduceTask(acting, result).nextState;
  assert.deepEqual(buildStepPayload(finished.pending_result, "other").previous, {
    step: 1, success: true, state_changed: false, error: null,
  });
  for (const event of [
    { type: "STOP" }, { type: "PAUSE" }, { type: "TAB_SWITCHED", active_tab_id: 11 },
    { type: "TAB_NAVIGATED", tab_id: 10, is_restricted: false }, { type: "WORKER_RESTART" },
  ] as const) {
    const interrupted = reduceTask(acting, event);
    assert.ok(interrupted.effects.some((effect) => effect.type === "CLEAR_CURSOR"));
    assert.deepEqual(reduceTask(interrupted.nextState, result).effects, []);
  }
});

test("MODEL_STEP fails on third identical action/page pair or 25th response", () => {
  const running = { ...INITIAL_TASK_SESSION, task_id: "t-loop", tab_id: 10, status: "running" as const, run_id: 1 };
  const step = (state: typeof INITIAL_TASK_SESSION, hash: string, run_id = 1) =>
    reduceTask(state, { type: "MODEL_STEP", run_id, step: state.step + 1, action_key: "click", page_hash: hash });
  assert.deepEqual(step(running, "h1", 99).effects, []);
  const checkLimit = (hashes: string[], reason: string) => {
    let state: typeof INITIAL_TASK_SESSION = running;
    for (const hash of hashes.slice(0, -1)) {
      const result = step(state, hash);
      assert.equal(result.nextState.status, "running");
      assert.equal(result.effects.some((effect) => effect.type === "END_TASK"), false);
      state = result.nextState;
    }
    const last = step(state, hashes[hashes.length - 1]);
    assert.equal(last.nextState.status, "failed");
    assert.deepEqual(last.effects.find((effect) => effect.type === "END_TASK"), {
      type: "END_TASK", task_id: "t-loop", status: "failed", failure_reason: reason,
    });
  };
  checkLimit(["h1", "h1", "h2", "h2", "h2"], "repeated_failure");
  checkLimit(Array.from({ length: 25 }, (_, index) => String(index)), "step_limit");
});

test("ACT_FINISHED fails with previous.error on third consecutive failure and ignores user_rejected", () => {
  const act = (
    state: typeof INITIAL_TASK_SESSION,
    step: number,
    outcome: {
      success: boolean;
      error: "occluded" | "not_found" | "value_rejected" | "user_rejected" | null;
    },
  ) => {
    const acting = reduceTask(state, {
      type: "DO_STEP",
      run_id: state.run_id,
      step,
      action: { snapshot_id: `s-${step}`, action: "click", element_id: step },
      message: null,
      log_entry: `Step ${step}`,
    }).nextState;
    return reduceTask(acting, {
      type: "ACT_FINISHED",
      run_id: acting.run_id,
      success: outcome.success,
      error: outcome.error,
      state_changed: outcome.success,
    });
  };

  const running = {
    ...INITIAL_TASK_SESSION,
    task_id: "t-streak",
    tab_id: 10,
    status: "running" as const,
    run_id: 1,
    mode: "do" as const,
  };

  const first = act(running, 1, { success: false, error: "occluded" });
  const second = act(first.nextState, 2, { success: false, error: "not_found" });
  assert.equal(second.nextState.status, "running");
  assert.equal(second.nextState.failure_streak, 2);
  assert.equal(act(second.nextState, 3, { success: true, error: null }).nextState.failure_streak, 0);

  // user_rejected must not increment failure_streak (via ACT_FINISHED or CONFIRM).
  const rejectedAct = act(second.nextState, 3, { success: false, error: "user_rejected" });
  assert.equal(rejectedAct.nextState.status, "running");
  assert.equal(rejectedAct.nextState.failure_streak, 2);
  assert.equal(rejectedAct.effects.some((effect) => effect.type === "END_TASK"), false);

  const waitingConfirm = {
    ...second.nextState, pending_result: null,
    status: "waiting_user" as const,
    reason: "safety" as const,
    pending_confirm: {
      run_id: second.nextState.run_id,
      snapshot_id: "s-confirm",
      element_id: 9,
      url: "https://example.test/",
      fingerprint: "submit",
    },
  };
  const rejectedConfirm = reduceTask(waitingConfirm, {
    type: "CONFIRM",
    run_id: waitingConfirm.run_id,
    decision: "reject",
  });
  assert.equal(rejectedConfirm.nextState.failure_streak, 2);
  assert.equal(rejectedConfirm.effects.some((effect) => effect.type === "END_TASK"), false);

  const third = act(rejectedAct.nextState, 4, { success: false, error: "value_rejected" });
  assert.equal(third.nextState.status, "failed");
  assert.ok(
    third.effects.some(
      (effect) =>
        effect.type === "END_TASK" &&
        effect.task_id === "t-streak" &&
        effect.status === "failed" &&
        effect.previous?.step === 4 &&
        effect.previous?.success === false &&
        effect.previous?.error === "value_rejected" &&
        effect.previous?.state_changed === false,
    ),
  );
});

test("profile normalization keeps exactly the twelve supported populated strings", () => {
  assert.equal(PROFILE_KEYS.length, 12);
  const input = Object.fromEntries(PROFILE_KEYS.map((key) => [key, ` ${key} `]));
  const normalized = normalizeProfile({ ...input, resume: "private.pdf", password: "secret" });
  assert.deepEqual(profileKeys(normalized), [...PROFILE_KEYS]);
  assert.deepEqual(normalized, Object.fromEntries(PROFILE_KEYS.map((key) => [key, key])));
  assert.deepEqual(normalizeProfile(null), {});
  assert.deepEqual(normalizeProfile([]), {});
  assert.deepEqual(normalizeProfile({ email: " ", phone: 123, city: " Mysuru " }), { city: "Mysuru" });
  assert.deepEqual(profileKeys({ email: " ", phone: "", city: "Mysuru" }), ["city"]);
  assert.deepEqual(normalizeProfile(Object.create({ email: "inherited@example.test" })), {});
});

test("profile substitution resolves multiple keys locally without recursive interpolation", () => {
  assert.deepEqual(resolveProfileValue("{{profile.first_name}} {{profile.last_name}}: {{profile.first_name}}", {
    first_name: "Ada", last_name: "Example",
  }), { value: "Ada Example: Ada", keys: ["first_name", "last_name"] });
  assert.deepEqual(resolveProfileValue("A literal value", {}), { value: "A literal value", keys: [] });
  assert.deepEqual(resolveProfileValue("{{profile.city}}", { city: "{{profile.email}}" }), {
    value: "{{profile.email}}", keys: ["city"],
  });
  assert.deepEqual(resolveProfileValue("{{profile.email}}", { email: "$&$1" }), {
    value: "$&$1", keys: ["email"],
  });
});

test("profile substitution rejects missing, blank and unknown keys atomically", () => {
  assert.equal(resolveProfileValue("{{profile.email}}", {}), null);
  assert.equal(resolveProfileValue("{{profile.email}}", { email: "  " }), null);
  assert.equal(resolveProfileValue("{{profile.resume}}", {}), null);
  assert.equal(resolveProfileValue("{{profile.toString}}", {}), null);
  assert.equal(resolveProfileValue("{{profile.city}} {{profile.email}}", { city: "Mysuru" }), null);
});
// Ticket 22: outbound redaction uses fake profile data only.
import { redactPage, redactText } from "../src/core/redaction.ts";
import type { PageState } from "../src/core/messages.ts";

const redactionProfile = {
  full_name: "Avery Example", first_name: "May", email: "avery@example.test",
  phone: "+91 98765 43210", linkedin: "https://linkedin.com/in/avery-example",
  github: "https://github.com/avery-example", city: "Pune", graduation_year: "2026", cgpa: "9.1",
};

test("outbound free text redacts identifiers case-insensitively while keeping coincidental short fields", () => {
  assert.equal(redactText(
    "AVERY EXAMPLE <AVERY@EXAMPLE.TEST> https://linkedin.com/in/avery-example https://github.com/avery-example, May 2026 Pune 9.1",
    redactionProfile,
  ), "{{profile.full_name}} <{{profile.email}}> {{profile.linkedin}} {{profile.github}}, May 2026 Pune 9.1");
  assert.equal(redactText("Avery Examples xavery@example.testy", redactionProfile), "Avery Examples xavery@example.testy");
  assert.equal(redactText("Avery Exampleé éAvery Example _Avery Example", redactionProfile), "Avery Exampleé éAvery Example _Avery Example");
  assert.equal(redactText("May 2026", { full_name: "May", first_name: "May", graduation_year: "2026" }), "May 2026");
});

test("outbound phone redaction accepts last ten digits, India prefix and separators without partial long-number matches", () => {
  for (const phone of ["9876543210", "+919876543210", "+91 98765 43210", "987-654-3210", "+91 (987) 654.3210"]) {
    assert.equal(redactText(`Call ${phone}.`, redactionProfile), "Call {{profile.phone}}.");
  }
  for (const phone of ["19876543210", "98765432101", "x9876543210", "9876543210x"]) {
    assert.equal(redactText(phone, redactionProfile), phone);
  }
  assert.equal(redactText("987 654 3210", { phone: "9876543210" }), "{{profile.phone}}");
});

test("redaction preserves existing placeholders, literal regex characters and replacement output", () => {
  const profile = { email: "profile", full_name: "full_name", github: "https://example.test/a+b?x=1" };
  const text = "{{profile.email}} {{profile.full_name}} profile full_name https://example.test/a+b?x=1";
  const result = "{{profile.email}} {{profile.full_name}} {{profile.email}} {{profile.full_name}} {{profile.github}}";
  assert.equal(redactText(text, profile), result);
  assert.equal(redactText(result, profile), result);
  assert.equal(redactText("anything", { email: "", phone: "123", full_name: "   " }), "anything");
});

test("page redaction copies nested page content and masks only whole short element values", () => {
  const element = {
    id: 1, tag: "input", role: "textbox", input_type: "text", label: "Avery Example email",
    value: "May", filled: true, checked: null, expanded: null, disabled: false, required: false,
    options: ["avery@example.test", "May 2026"], options_truncated: false,
    in_viewport: true, sensitive: null, error: null,
  };
  const page: PageState = {
    snapshot_id: "snapshot-1", url: "https://example.test/avery@example.test", title: "Avery Example",
    headings: ["Avery Example"], alerts: ["avery@example.test required"], text: "May 2026 Pune",
    omitted_count: 0, has_captcha: false, has_payment_frame: false, iframe_count: 0,
    elements: [element, { ...element, id: 2, value: "May 2026", options: null },
      { ...element, id: 3, value: "2026" }, { ...element, id: 4, value: null },
      { ...element, id: 5, value: "ab" }],
  };
  const before = structuredClone(page);
  const redacted = redactPage(page, { ...redactionProfile, first_name: "May", other: "ab" });
  assert.deepEqual(page, before);
  assert.notEqual(redacted, page);
  assert.notEqual(redacted.elements[0], page.elements[0]);
  assert.notEqual(redacted.elements[0].options, page.elements[0].options);
  assert.equal(redacted.title, "{{profile.full_name}}");
  assert.deepEqual(redacted.headings, ["{{profile.full_name}}"]);
  assert.deepEqual(redacted.alerts, ["{{profile.email}} required"]);
  assert.equal(redacted.url, "https://example.test/{{profile.email}}");
  assert.equal(redacted.elements[0].label, "{{profile.full_name}} email");
  assert.deepEqual(redacted.elements[0].options, ["{{profile.email}}", "May 2026"]);
  assert.deepEqual(redacted.elements.map((entry) => entry.value), ["{{profile.first_name}}", "May 2026", "{{profile.graduation_year}}", null, "ab"]);
  assert.equal(redacted.text, "May 2026 Pune");
  assert.equal(redacted.snapshot_id, page.snapshot_id);
});

test("file uploads expose only attachment presence for visible and hidden inputs", () => {
  for (const hidden of [false, true]) {
    const doc = createFakeDocument();
    const body = append(doc, makeElement(doc, "body"));
    const input = append(body, makeElement(doc, "input", {
      type: "file",
      attrs: { id: "resume", "aria-label": "Resume upload" },
      display: hidden ? "none" : "block",
      rect: hidden ? ZERO_RECT : TEST_RECT,
    }));
    const label = append(body, makeElement(doc, "label", {
      attrs: { for: "resume" }, text: "Choose resume",
    }));
    Object.defineProperty(input, "value", {
      get() { throw new Error("file paths must never be read"); },
      set() { throw new Error("file inputs must never be assigned"); },
    });
    for (const count of [0, 1, 2]) {
      input.files = new Proxy({ length: count }, {
        get(target, key) {
          assert.equal(key, "length", "never inspect file entries, names, paths, or bytes");
          return target.length;
        },
      });
      const result = observe(doc, { snapshotId: `file-${hidden}-${count}` });
      const item = result.pageState.elements.find((element) => element.input_type === "file");
      assert.ok(item);
      assert.equal(item.filled, count > 0);
      assert.equal(item.value, null);
      if (hidden) assert.equal(result.triggerMap.get(item.id)?.deref(), label);
    }
    input.files = null;
    assert.equal(observe(doc).pageState.elements.find((element) => element.input_type === "file")?.filled, false);
  }
});

test("sensitive file inputs keep attachment state unread", () => {
  const doc = createFakeDocument();
  const body = append(doc, makeElement(doc, "body"));
  const input = append(body, makeElement(doc, "input", {
    type: "file", attrs: { "aria-label": "CAPTCHA file" },
  }));
  Object.defineProperty(input, "files", {
    get() { throw new Error("sensitive fields must remain unread"); },
  });
  const result = observe(doc).pageState.elements[0];
  assert.equal(result.sensitive, "captcha");
  assert.equal(result.value, null);
  assert.equal(result.filled, false);
});

test("profile checks strip values and grants are scoped to exact origin and key", () => {
  for (const action of ["type", "select"]) {
    const check = validateMessage({
      type: "CHECK_PROFILE_TARGET", run_id: 1, snapshot_id: "s1",
      action: { action, element_id: 2, value: "private" },
    });
    assert.ok(check.ok && check.message.type === "CHECK_PROFILE_TARGET");
    assert.equal("value" in check.message.action, false);
  }
  const [grant] = profilePermissions("https://example.test/one", ["email"]);
  assert.deepEqual(profilePermissions("https://example.test/two", ["email"]), [grant]);
  for (const url of ["http://example.test", "https://sub.example.test", "https://example.test:8443"]) {
    assert.notEqual(profilePermissions(url, ["email"])[0], grant);
  }
  assert.notEqual(profilePermissions("https://example.test", ["city"])[0], grant);
  const active = { ...INITIAL_TASK_SESSION, status: "running" as const, run_id: 1, step: 1,
    pending_action: { action: "type" as const, snapshot_id: "s1", element_id: 2 } };
  const outcome = { type: "ACT_FINISHED" as const, run_id: 1, success: true, error: null,
    state_changed: true, grants: [grant] };
  const granted = reduceTask(active, outcome).nextState;
  assert.deepEqual(granted.approved_profile_origins, [grant]);
  assert.deepEqual(reduceTask(active, { ...outcome, success: false }).nextState.approved_profile_origins, []);
  assert.deepEqual(reduceTask(granted, { type: "START", goal: "Next", tab_id: 3, mode: "do" })
    .nextState.approved_profile_origins, [grant]);
});

// Ticket 31: presentation consumes runtime evidence, never model assertions.
test("prompt composer submits Enter, preserves Shift+Enter and IME composition", () => {
  assert.equal(shouldSendOnEnter("Enter", false, false), true);
  assert.equal(shouldSendOnEnter("Enter", true, false), false);
  assert.equal(shouldSendOnEnter("Enter", false, true), false);
  assert.equal(shouldSendOnEnter("a", false, false), false);
});

test("progress accepts fixed runtime field checks and never click or model success", () => {
  assert.equal(runtimeProgressEntry("type", true, null), FIELD_VERIFIED);
  assert.equal(runtimeProgressEntry("select", true, null), FIELD_VERIFIED);
  assert.equal(runtimeProgressEntry("click", true, null), null);
  assert.equal(runtimeProgressEntry("scroll", true, null), null);
  assert.equal(runtimeProgressEntry("type", false, "value_rejected"), ACTION_FAILED);
  assert.equal(runtimeProgressEntry("type", true, "stale_snapshot"), ACTION_FAILED);
  assert.deepEqual(progressItems([
    "Step 1: done — Booking verified ✓", "Step 2: type — " + FIELD_VERIFIED,
    "Started: " + FIELD_VERIFIED, "Field value verified", "✓ Submitted", "Replied",
  ]), []);
  assert.deepEqual(progressItems([FIELD_VERIFIED, "Confirmation rejected", ACTION_FAILED]).map((item) => item.kind), ["verified", "cancelled", "failed"]);
});

test("Guide supplies a private fallback instruction when no explanation was provided", () => {
  const state: TaskSessionState = { ...INITIAL_TASK_SESSION, status: "running", run_id: 1 };
  const result = reduceTask(state, {
    type: "GUIDE_STEP", run_id: 1, step: 1, message: null, amber_warning: false,
    action: { snapshot_id: "s", action: "type", element_id: 1, value: "private" },
    log_entry: "Step 1: type",
  });
  assert.equal(result.nextState.message, "Fill in the highlighted field.");
  assert.match(progressItems([ACTION_FAILED])[0].title, /unverified/);
});

test("model done stays unverified and failure help exposes no diagnostic payload", () => {
  const state = { status: "done" as const, reason: null, pause_reason: null, pending_confirm: null, last_error: null };
  assert.equal(taskPresentation(state).kind, "review");
  assert.match(taskPresentation(state).detail, /not been independently verified/);
  assert.equal(taskPresentation({ ...state, status: "stopped" }).kind, "cancelled");
  const failed = taskPresentation({ ...state, status: "failed", last_error: "secret@example.com" });
  assert.equal(failed.kind, "failed");
  assert.equal(progressItems([TARGET_CHANGED])[0]?.kind, "cancelled");
  assert.doesNotMatch(failed.detail, /secret@example.com/);
  assert.match(failed.detail, /earlier action may have taken effect/);
  assert.equal(taskPresentation({ ...state, status: "waiting_user", reason: "safety", pending_confirm: {} }).title, "Your approval is needed");
});

test("runtime verification is emitted only for current executing field action and reset for new task", () => {
  const action: Action = {
    snapshot_id: "s31", action: "type", element_id: 1, value: "private value",
    reason: "Field", risk: "low", risk_reasons: [], expected: "", clear_first: true,
    press_enter: false, direction: null, message: null,
  };
  const state: TaskSessionState = {
    ...INITIAL_TASK_SESSION, status: "running", run_id: 31, step: 2, pending_action: action,
  };
  const result = reduceTask(state, { type: "ACT_FINISHED", run_id: 31, success: true, error: null, state_changed: false });
  assert.deepEqual(progressItems(result.nextState.ui_log).map((item) => item.kind), ["verified"]);
  assert.doesNotMatch(JSON.stringify(result.nextState.ui_log), /private value/);
  assert.deepEqual(progressItems(reduceTask(state, { type: "ACT_FINISHED", run_id: 30, success: true, error: null, state_changed: true }).nextState.ui_log), []);
  assert.deepEqual(progressItems(reduceTask({ ...state, pending_action: { ...action, action: "click" } }, { type: "ACT_FINISHED", run_id: 31, success: true, error: null, state_changed: true }).nextState.ui_log), []);
  const stopped = reduceTask(result.nextState, { type: "STOP" }).nextState;
  const fresh = reduceTask(stopped, { type: "START", goal: "new task", mode: "guide", tab_id: 1 }).nextState;
  assert.deepEqual(progressItems(fresh.ui_log), []);
});

test("each prompt requires its own explicit request before the browser acts", () => {
  for (const goal of ["Fill this form", "Could you fill in this form?", "Please select Canada",
    "I need you to enter Pune", "Click Submit booking", "Find a bus to Mysuru"]) {
    assert.equal(promptIntent(goal), "do", goal);
  }
  for (const goal of ["I don't understand this page", "What is this?", "Explain how to click Submit",
    "Don't fill this form", "Fill this form or explain it", "Can you explain this page?",
    "Write a summary", "Fill this if it is required", "‘Submit’", "This form is confusing"]) {
    assert.equal(promptIntent(goal), "answer", goal);
  }
  assert.equal(promptIntent("How do I fill this form?"), "guide");
  assert.equal(promptIntent("Show me how to submit"), "guide");
});
