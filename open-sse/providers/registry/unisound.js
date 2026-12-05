export default {
  id: "unisound",
  priority: 135,
  alias: "unisound",
  display: {
    name: "云知声 (UniSound)",
    icon: "graphic_eq",
    color: "#1677FF",
    textIcon: "云",
    website: "https://maas.unisound.com",
    notice: {
      text: "UniSound (云知声) MaaS OpenAI-compatible API.",
      apiKeyUrl: "https://maas.unisound.com",
    },
  },
  category: "freeTier",
  authType: "apikey",
  transport: {
    baseUrl: "https://maas-api.unisound.com/v1/chat/completions",
    validateUrl: "https://maas-api.unisound.com/v1/models",
  },
  passthroughModels: true,
};
