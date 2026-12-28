// Only classify the user's initial prompt. Page text, model suggestions and
// replies cannot turn a question into permission to change the page.
const politeRequest = /^(?:(?:can|could|would|will) you|i (?:want|need) you to) /;
const directAction = /^(?:fill|autofill|complete|enter|type|write in|select|choose|click|open|navigate to|search for|find|scroll|go to|book|send|submit)\b/;
const ambiguous = /\b(?:don't|don’t|do not|never|without|unless|if|or|explain|understand|summari[sz]e|describe|meaning|what|why|whether)\b/;

export function promptIntent(goal: string): "answer" | "guide" | "do" {
  const text = goal.trim().replace(/\s+/g, " ").toLowerCase().replace(/^please /, "");
  const request = text.replace(politeRequest, "").replace(/^please /, "");
  if (/^(?:show me how|guide me|walk me through|how (?:do|can|should|would) i|how to|help me)\b/.test(request)) {
    return "guide";
  }
  if (ambiguous.test(text) || (text.includes("?") && !politeRequest.test(text))) return "answer";
  return directAction.test(request) ? "do" : "answer";
}
