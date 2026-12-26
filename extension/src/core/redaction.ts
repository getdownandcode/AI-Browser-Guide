import type { PageState } from "./messages.ts";

const FREE_TEXT_KEYS = ["email", "phone", "linkedin", "github", "full_name"] as const;
const PLACEHOLDER = /(\{\{profile\.[a-z_][a-z0-9_]*\}\})/gi;
const WORD = "[\\p{L}\\p{N}_]";

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function placeholder(key: string): string {
  return `{{profile.${key}}}`;
}

function textRedactor(profile: Readonly<Record<string, string>>): (text: string) => string {
  const rules = FREE_TEXT_KEYS.flatMap((key) => {
    const value = profile[key]?.trim();
    if (!value || (key === "full_name" && value.length < 5)) return [];
    let pattern = escapePattern(value);
    if (key === "phone") {
      const digits = value.replace(/\D/g, "").slice(-10);
      if (digits.length !== 10) return [];
      const separator = "[\\s().-]*";
      pattern = `(?:\\+?91${separator})?${digits.split("").join(separator)}`;
    }
    return [{ key, value, pattern: `(?<!${WORD})(?:${pattern})(?!${WORD})` }];
  }).sort((left, right) => right.value.length - left.value.length);
  if (!rules.length) return (text) => text;
  const matches = new RegExp(rules.map((rule) => `(${rule.pattern})`).join("|"), "giu");
  return (text) => text.split(PLACEHOLDER).map((part, index) => index % 2 ? part : part.replace(matches, (...args) => {
    const index = rules.findIndex((_, index) => args[index + 1] !== undefined);
    return placeholder(rules[index].key);
  })).join("");
}

/** Mask identifiers in outbound prose without replacing short coincidental fields. */
export function redactText(text: string, profile: Readonly<Record<string, string>>): string {
  // Preserve existing tokens and never run replacement output through another rule.
  return textRedactor(profile)(text);
}

/** Return an outbound copy; structural metadata and the observed snapshot stay intact. */
export function redactPage(page: PageState, profile: Readonly<Record<string, string>>): PageState {
  const redact = textRedactor(profile);
  const values = Object.entries(profile).filter(([, value]) => value.trim().length >= 3);
  return {
    ...page,
    url: redact(page.url),
    title: redact(page.title),
    headings: page.headings.map(redact),
    alerts: page.alerts.map(redact),
    text: redact(page.text),
    elements: page.elements.map((element) => {
      const match = element.value === null ? undefined : values.find(([, value]) =>
        value.trim().toLowerCase() === element.value!.trim().toLowerCase());
      return {
        ...element,
        label: redact(element.label),
        value: match ? placeholder(match[0]) : element.value === null ? null : redact(element.value),
        options: element.options?.map(redact) ?? null,
      };
    }),
  };
}
