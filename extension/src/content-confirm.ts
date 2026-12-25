// Live DOM adapter for the pure confirmation rules. No editable value reads.
import {
  confirmFingerprint,
  IMPLICIT_ENTER_TYPES,
  implicitSubmission,
  isSubmitControl,
  requiresConfirm,
  type ConfirmTarget,
} from "./core/confirm";
import { composedParent, isElementVisible, readConfirmLabel, readDisabled } from "./core/page-observer";
import type { SafetyAction } from "./core/messages";

type NativeControl = HTMLButtonElement | HTMLInputElement;

function nativeControl(node: Element): NativeControl | null {
  return node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node : null;
}

function isSubmitter(control: NativeControl): boolean {
  return isSubmitControl(
    control.localName,
    (control instanceof HTMLButtonElement ? control.getAttribute("type") ?? "" : control.type).toLowerCase(),
    control.hasAttribute("command") || control.hasAttribute("commandfor"),
    control.parentElement?.localName === "select",
  );
}

function targetEnabled(node: Element): boolean {
  if (readDisabled(node)) return false;
  for (let parent = composedParent(node); parent; parent = composedParent(parent)) {
    if (parent.getAttribute("aria-disabled") === "true") return false;
  }
  return true;
}

function clickTarget(node: Element): Element {
  for (let target: Element | null = node; target; target = composedParent(target)) {
    if (nativeControl(target) || target.localName === "summary" ||
        (target.localName === "a" && target.hasAttribute("href"))) return target;
  }
  return node;
}

function enterSubmission(input: HTMLInputElement): { form: HTMLFormElement; submitter: NativeControl | null } | null {
  const form = input.form;
  if (!form || !IMPLICIT_ENTER_TYPES.has(input.type)) return null;
  // Query the form's tree, not descendants or form.elements: form= can associate
  // external controls, and form.elements omits input[type=image].
  const root = input.getRootNode() as Document | ShadowRoot;
  const controls = Array.from(root.querySelectorAll("button,input"))
    .map(nativeControl)
    .filter((node): node is NativeControl => node !== null && node.form === form)
    .map((node) => ({
      node,
      submit: isSubmitter(node),
      disabled: node.matches(":disabled"),
      blocksImplicitSubmit: node instanceof HTMLInputElement && IMPLICIT_ENTER_TYPES.has(node.type),
    }));
  const submission = implicitSubmission(controls, input);
  if (submission.kind === "none") return null;
  return { form, submitter: submission.kind === "button" ? submission.node : null };
}

function descriptor(node: Element, method = "", formaction = "") {
  const tag = node.localName;
  const type = nativeControl(node)?.type ?? node.getAttribute("type") ?? "";
  const label = readConfirmLabel(node);
  return { tag, type, label, formaction, method };
}

function submissionAttribute(form: HTMLFormElement, submitter: NativeControl | null, name: "method" | "action"): string | null {
  // Names like <input name=action> shadow the form's named properties.
  return submitter?.getAttribute(`form${name}`) ?? Element.prototype.getAttribute.call(form, name);
}

function effectiveDestination(form: HTMLFormElement, submitter: NativeControl | null, document: Document): string {
  const raw = submissionAttribute(form, submitter, "action");
  let resolved = document.URL;
  if (raw) {
    try {
      resolved = new URL(raw, document.baseURI).href;
    } catch {
      resolved = raw;
    }
  }
  return JSON.stringify([raw, resolved]);
}

export function describeConfirmTarget(
  node: Element, action: SafetyAction,
): ConfirmTarget<Element> & { needsConfirm: boolean; targetLabel: string | null } {
  const click = action.action === "click";
  const enter = action.action === "type" && action.press_enter && node instanceof HTMLInputElement
    ? enterSubmission(node)
    : null;
  const target = click ? clickTarget(node) : enter?.submitter ?? node;
  const control = click ? nativeControl(target) : enter?.submitter ?? null;
  const submitter = control && isSubmitter(control) ? control : null;
  const form = submitter?.form ?? enter?.form ?? null;
  const method = form ? (submissionAttribute(form, submitter, "method") ?? "get").toLowerCase() : "";
  // Resolve the effective action; changes to <base> or the owner form also invalidate approval.
  const formaction = form
    ? effectiveDestination(form, submitter, node.ownerDocument)
    : node.getAttribute("formaction") ?? "";
  const effective = descriptor(target, method, formaction);
  const isButton = target.localName === "button" || target.localName === "summary" ||
    target.getAttribute("role")?.trim().toLowerCase().split(/\s+/)[0] === "button" ||
    (target instanceof HTMLInputElement && /^(button|submit|reset|image)$/.test(target.type));
  return {
    node,
    activationNode: target,
    form,
    connected: node.isConnected && target.isConnected,
    visible: isElementVisible(node) && (target === node || isElementVisible(target)),
    enabled: targetEnabled(node) && (target === node || targetEnabled(target)),
    fingerprint: target === node
      ? confirmFingerprint(effective)
      : confirmFingerprint(descriptor(node), confirmFingerprint(effective)),
    needsConfirm: (click || enter !== null) &&
      requiresConfirm(enter !== null && submitter === null ? "" : effective.label, method === "post", isButton),
    targetLabel: enter && !submitter ? null : effective.label.slice(0, 80) || null,
  };
}
