export function containsProtocolOutput(text) {
  return /[{}]|```|<\/?(?:tool_call|function_call)\b/iu.test(String(text ?? ''))
}

