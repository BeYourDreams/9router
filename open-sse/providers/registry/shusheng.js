export default {
  id: "shusheng",
  priority: 125,
  alias: "shusheng",
  aliases: ["internai"],
  display: {
    name: "书生 (InternAI)",
    icon: "school",
    color: "#2563EB",
    textIcon: "书",
    website: "https://intern-ai.org.cn",
    notice: {
      text: "InternAI (书生) OpenAI-compatible MaaS API.",
      apiKeyUrl: "https://intern-ai.org.cn",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://discovery-api.intern-ai.org.cn/v1/chat/completions",
    validateUrl: "https://discovery-api.intern-ai.org.cn/v1/models",
  },
  passthroughModels: true,
};
