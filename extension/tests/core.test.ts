import { test } from "node:test";
import assert from "node:assert/strict";
import { isRestrictedUrl } from "../src/core/restricted-urls.ts";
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
    validState,
    { ...validState, pending_confirm: binding },
    { type: "TEST_PING_RESULT", run_id: 1, result: "connected" },
    { type: "PING", run_id: 1 },
    { type: "OBSERVE", snapshot_id: "s1", sticky_sensitive_ids: [2, 3], run_id: 1 },
    { type: "GUIDE", snapshot_id: "s1", action, amber_warning: true, run_id: 1 },
    { type: "ACT", snapshot_id: "s1", action, resolved_value: null, run_id: 1 },
    { type: "CLEAR_CURSOR", run_id: 1 },
    { type: "CHECK_CONFIRM_TARGET", binding, run_id: 1 },
    { type: "PONG", run_id: 1 },
    {
      type: "PAGE_STATE",
      page_state: { snapshot_id: "s1", url: "https://example.com", title: "Example" },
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
