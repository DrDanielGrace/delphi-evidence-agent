/** Strips markdown code fences / surrounding prose to isolate a JSON payload. */
export function stripToJson(text: string): string {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const firstBrace = t.search(/[{[]/);
  if (firstBrace > 0) t = t.slice(firstBrace);
  return t;
}
