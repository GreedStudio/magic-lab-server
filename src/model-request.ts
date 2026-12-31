import flowPrompt from "../prompts/flow.txt";
import { responseFormat } from "./flow-wire";
import type { FlowMaterial } from "./flow-validate";

// Shared with desktop exports. Keep authorization and user credentials out of this function.
export function modelRequest(model: string, maxTokens: number, material: FlowMaterial, correction: boolean) {
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: flowPrompt },
    { role: "user", content: JSON.stringify({ name: material.name, chant: material.chant, remarks: material.remarks }) },
  ];
  if (correction) {
    messages.push({ role: "user", content: "上次编排未通过校验。按结构重新生成精简的短键对象，核对形态专属字段、数量和评语。首段不可带衔接字段，省略无依据的后段。" });
  }
  return {
    model, messages, response_format: responseFormat,
    reasoning_effort: "medium", max_tokens: maxTokens,
  };
}
