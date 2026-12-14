// WeCom "Dayuan" (企微大圆) local model gateway bridge.
// Ref: https://github.com/hebokenn/dsh-weclaw
// Dayuan desktop client exposes an mTLS-only gateway at https://127.0.0.1:9883.
// Run the dsh-weclaw bridge on 127.0.0.1:9885 for an OpenAI-compatible plain HTTP endpoint.
export default {
  id: "weclaw",
  priority: 50,
  hasFree: true,
  alias: "weclaw",
  uiAlias: "weclaw",
  display: {
    name: "企微大圆 (WeClaw)",
    icon: "chat",
    color: "#07C160",
    textIcon: "WC",
    website: "https://github.com/hebokenn/dsh-weclaw",
    notice: {
      text: "Needs local dsh-weclaw bridge (http://127.0.0.1:9885) forwarding to WeCom Dayuan mTLS gateway (127.0.0.1:9883). See hebokenn/dsh-weclaw.",
    },
  },
  category: "free",
  noAuth: true,
  transport: {
    baseUrl: "http://127.0.0.1:9885/v1/chat/completions",
    headers: {},
    stallTimeoutMs: 300000,
  },
  models: [
    { id: "DeepSeek-V4.1-Flash-Agent-P800", name: "大圆 · DeepSeek-V4.1-Flash" },
    { id: "HY-vision-1.5-instruct", name: "大圆 · HY-Vision（图文）" },
  ],
  passthroughModels: true,
};
