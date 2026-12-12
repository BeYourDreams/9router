/**
 * Cursor to OpenAI Response Translator
 * CursorExecutor already emits OpenAI format - this is a passthrough
 */
import { register } from "../index.js";
import { FORMATS } from "../formats.js";

/**
 * Convert Cursor response to OpenAI format
 * Since CursorExecutor.transformProtobufToSSE/JSON already emits OpenAI chunks,
 * this is a passthrough translator (similar to Kiro pattern)
 */
export function cursorToOpenAIResponse(chunk, state) {
  if (!chunk) {
    // ponytail: cursor executor usually emits finish_reason, but flush defensively.
    if (state?.finishReasonSent) return null;
    if (!state?.started && !state?.responseId && !state?.messageId) return null;
    state.finishReasonSent = true;
    return {
      id: state.responseId || `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: state.created || Math.floor(Date.now() / 1000),
      model: state.model || "cursor",
      choices: [{ index: 0, delta: {}, finish_reason: state.toolCalls?.size > 0 ? "tool_calls" : "stop" }]
    };
  }

  // If chunk is already in OpenAI format (from executor transform), return as-is
  if (chunk.object === "chat.completion.chunk" && chunk.choices) {
    return chunk;
  }

  // If chunk is a completion object (non-streaming), return as-is
  if (chunk.object === "chat.completion" && chunk.choices) {
    return chunk;
  }

  // Fallback: return chunk as-is (should not reach here)
  return chunk;
}

register(FORMATS.CURSOR, FORMATS.OPENAI, null, cursorToOpenAIResponse);
