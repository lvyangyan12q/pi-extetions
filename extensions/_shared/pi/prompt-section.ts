import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";

export function applyPromptSection(event: BeforeAgentStartEvent, sectionKey: string, content: string) {
  const options = event.systemPromptOptions;
  if (options?.sections && options.forceSystemPrompt === undefined) {
    options.sections[sectionKey] = content;
    return;
  }
  const prompt = event.systemPrompt ?? "";
  const open = `<${sectionKey}>`;
  const close = `</${sectionKey}>`;
  const block = `${open}\n${content}\n${close}`;
  const start = prompt.indexOf(open);
  const end = prompt.indexOf(close, start + open.length);
  return { systemPrompt: start >= 0 && end >= 0
    ? prompt.slice(0, start) + block + prompt.slice(end + close.length)
    : `${prompt}\n\n${block}` };
}
