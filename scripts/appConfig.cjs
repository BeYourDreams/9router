// 读取 9router.exe 同目录的 9router.config.json。
// 每条配置单独容错：文件缺失、写错或字段类型不对时用默认值，程序照常启动。
// 热加载 = 每次调用都重新读盘（readFileSync 每次都是最新内容），调用方在需要处再读一次即可。
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const CONFIG_FILE = "9router.config.json";

const CONFIG_DEFAULTS = {
  version: "",
  autoUpdate: true,
  updateCheckIntervalMinutes: 10,
  openBrowser: true,
};

// JSONC: 允许注释和尾逗号（配置文件是给人手改的）。
function stripJsonc(text) {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (c === "\n") { inLine = false; out += c; }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") { inBlock = false; i++; }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") { out += text[++i] ?? ""; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === "/" && next === "/") { inLine = true; i++; continue; }
    if (c === "/" && next === "*") { inBlock = true; i++; continue; }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseConfig(text) {
  return JSON.parse(stripJsonc(String(text)));
}

const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);

function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const minutes = Number(source.updateCheckIntervalMinutes);
  const version = String(source.version ?? "").trim();
  return {
    version: version || CONFIG_DEFAULTS.version,
    autoUpdate: bool(source.autoUpdate, CONFIG_DEFAULTS.autoUpdate),
    updateCheckIntervalMinutes: Number.isFinite(minutes) && minutes >= 0
      ? Math.floor(minutes)
      : CONFIG_DEFAULTS.updateCheckIntervalMinutes,
    openBrowser: bool(source.openBrowser, CONFIG_DEFAULTS.openBrowser),
  };
}

function configPath(root) {
  return join(root, CONFIG_FILE);
}

// 每次调用都重新读盘 => 改文件即时生效（热加载）。
function readConfig(root) {
  const path = configPath(root);
  if (!existsSync(path)) return { ...CONFIG_DEFAULTS };
  try {
    return normalizeConfig(parseConfig(readFileSync(path, "utf8")));
  } catch (error) {
    console.warn("[9router] " + CONFIG_FILE + " invalid (" + error.message + "); using defaults");
    return { ...CONFIG_DEFAULTS };
  }
}

// 自动更新检测间隔（分钟）：环境变量优先，其次配置文件（每次调用都重新读盘 => 热加载）。
// 返回 0 表示关闭。非法值退回默认值。
function updateIntervalMinutes(root, envValue = process.env.NINEROUTER_AUTO_UPDATE_INTERVAL_MIN) {
  const raw = envValue === undefined || envValue === null ? readConfig(root).updateCheckIntervalMinutes : envValue;
  if (String(raw) === "0") return 0;
  const min = Number.parseInt(raw, 10);
  return Number.isFinite(min) && min > 0 ? min : CONFIG_DEFAULTS.updateCheckIntervalMinutes;
}

// 首次运行写出带注释的模板；已存在则不动（不覆盖用户的注释和取值）。
function ensureConfig(root, template) {
  const path = configPath(root);
  if (existsSync(path)) return path;
  writeFileSync(path, template, "utf8");
  return path;
}

module.exports = { CONFIG_FILE, CONFIG_DEFAULTS, parseConfig, normalizeConfig, configPath, readConfig, ensureConfig, updateIntervalMinutes };
