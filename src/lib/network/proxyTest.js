import { ProxyAgent, fetch as undiciFetch } from "undici";
import os from "node:os";
import { getCACertificates } from "node:tls";

// Cloudflare's /cdn-cgi/trace returns 404 for HEAD, so the probe must use GET.
const DEFAULT_TEST_URL = "https://cloudflare.com/cdn-cgi/trace";
const DEFAULT_TIMEOUT_MS = 8000;

// Match clashCore's system CA bundle on Windows: undici ignores
// setDefaultCACertificates() and must get the CA list via dispatcher connect.
let SYSTEM_CA = [];
if (os.platform() === "win32" && typeof getCACertificates === "function") {
  try {
    SYSTEM_CA = [...new Set([...getCACertificates("default"), ...getCACertificates("system")])];
  } catch { /* ignore */ }
}
// Leave certificate verification to Node --use-system-ca on Windows; an explicit
// PEM merge misses some cross-signed Windows store trust anchors.
const TLS_CONNECT = {};

function getErrorMessage(err) {
  if (!err) return "Unknown error";
  const base = err?.message || String(err);
  const causeCode = err?.cause?.code || err?.code;
  const causeMessage = err?.cause?.message;

  if (causeMessage && causeMessage !== base) {
    return causeCode ? `${base}: ${causeMessage} (${causeCode})` : `${base}: ${causeMessage}`;
  }

  if (causeCode && !base.includes(causeCode)) {
    return `${base} (${causeCode})`;
  }

  return base;
}

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

export async function testProxyUrl({ proxyUrl, testUrl, timeoutMs } = {}) {
  const normalizedProxyUrl = normalizeString(proxyUrl);
  if (!normalizedProxyUrl) {
    return { ok: false, status: 400, error: "proxyUrl is required" };
  }

  const normalizedTestUrl = normalizeString(testUrl) || DEFAULT_TEST_URL;
  const timeoutMsRaw = Number(timeoutMs);
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
      ? Math.min(timeoutMsRaw, 30000)
      : DEFAULT_TIMEOUT_MS;

  let dispatcher;

  try {
    try {
      dispatcher = new ProxyAgent({
        uri: normalizedProxyUrl,
        // Avoid hanging on slow CONNECT/TLS
        connect: { ...TLS_CONNECT, timeout: normalizedTimeoutMs },
      });
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `Invalid proxy URL: ${err?.message || String(err)}`,
      };
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    const timeoutError = new Error("Proxy test timed out");
    timeoutError.name = "ProxyTestTimeoutError";
    const timer = setTimeout(() => {
      controller.abort(timeoutError);
      try {
        dispatcher?.destroy?.();
      } catch {
        // ignore
      }
    }, normalizedTimeoutMs);

    try {
      const res = await undiciFetch(normalizedTestUrl, {
        method: "GET",
        dispatcher,
        signal: controller.signal,
        headers: {
          "User-Agent": "9Router",
        },
      });

      return {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        url: normalizedTestUrl,
        elapsedMs: Date.now() - startedAt,
      };
    } catch (err) {
      const message =
        err?.name === "AbortError" || err?.name === "ProxyTestTimeoutError"
          ? "Proxy test timed out"
          : getErrorMessage(err);
      return { ok: false, status: 500, error: message };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    try {
      await dispatcher?.destroy?.();
      await dispatcher?.close?.();
    } catch {
      // ignore
    }
  }
}
