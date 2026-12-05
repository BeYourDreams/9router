export default {
  id: "agnes-cn",
  priority: 121,
  alias: "agnescn",
  aliases: ["agnescn"],
  display: {
    name: "Agnes AI (CN)",
    icon: "auto_awesome",
    color: "#7C3AED",
    textIcon: "AG",
    website: "https://agnes-ai.com",
    notice: {
      text: "OpenAI-compatible gateway from Agnes AI (China endpoint). Accepts a bearer token or an x-api-key header.",
      apiKeyUrl: "https://platform.agnes-ai.cn/settings/apiKeys",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://api.agnes-ai.cn/v1/chat/completions",
    validateUrl: "https://api.agnes-ai.cn/v1/models",
  },
  // Same model family as Agnes AI; live catalogue may require a token.
  models: [
    { id: "agnes-2.5-flash", name: "Agnes 2.5 Flash" },
    { id: "agnes-2.5-pro", name: "Agnes 2.5 Pro" },
    { id: "agnes-2.5-pro-beta", name: "Agnes 2.5 Pro Beta" },
    { id: "agnes-3.0-flash", name: "Agnes 3.0 Flash" },
  ],
  passthroughModels: true,
};
