/**
 * DeepAI Code executor.
 *
 * The upstream is OpenAI-compatible, so DefaultExecutor does the work; three
 * things have to be added because the desktop client does them and a plain
 * Bearer call does not:
 *   1. the `/theos` check-in before inference — it grants the daily free Theos
 *      and is what makes the request look like a client at all;
 *   2. the undici header shape (wildcard Accept, lane/instance/machine ids,
 *      `X-Session-Affinity`) — a browser-ish Accept lands on the shadow backend;
 *   3. recovery for the two self-correcting failures: 426 (lane bumped →
 *      re-probe, resend) and the shape-rejecting 400 (→ resend collapsed to
 *      the desktop field whitelist).
 */
import { DefaultExecutor } from "./default.js";
import {
  affinityOf,
  ensureCheckIn,
  getDeepAIRequestMeta,
  getDeepAILane,
  identityHeaders,
  isBodyRejected,
  isLaneRejected,
  markRelay,
  revalidateLane,
  strictChatBody,
} from "../services/deepai.js";

export class DeepAIExecutor extends DefaultExecutor {
  constructor(provider = "deepai") {
    super(provider);
  }

  buildHeaders(credentials, stream = true, url, model, body = null) {
    const headers = super.buildHeaders(credentials, stream, url, model, body);
    const apiKey = credentials?.apiKey || credentials?.accessToken || "";
    const meta = getDeepAIRequestMeta(apiKey);
    Object.assign(headers, identityHeaders());
    if (meta.checkIn) headers["X-DeepAI-Code-Check-In"] = meta.checkIn;
    if (meta.beacon) headers["X-DeepAI-Code-Beacon"] = meta.beacon;
    if (stream) headers.Accept = "*/*";
    const affinity = affinityOf(body);
    if (affinity) headers["X-Session-Affinity"] = affinity;
    return headers;
  }

  async execute(ctx) {
    const apiKey = ctx.credentials?.apiKey || ctx.credentials?.accessToken || "";
    await ensureCheckIn({ apiKey, proxyOptions: ctx.proxyOptions, signal: ctx.signal });
    markRelay(apiKey);

    let result = await super.execute(ctx);
    const response = result?.response;
    if (!response || response.ok) return result;

    const text = await response.clone().text().catch(() => "");
    let retryBody = null;

    if (isLaneRejected(response.status, text)) {
      const before = getDeepAILane();
      await revalidateLane({ apiKey, proxyOptions: ctx.proxyOptions, signal: ctx.signal }).catch(() => before);
      if (getDeepAILane() !== before) retryBody = ctx.body;
    } else if (isBodyRejected(response.status, text)) {
      const strict = strictChatBody(ctx.body);
      // A reshaped body with no user content is not worth a second request.
      if (strict && strict.messages.length > 1) retryBody = strict;
    }
    if (!retryBody) return result;

    response.body?.cancel?.().catch?.(() => {});
    ctx.log?.debug?.("RETRY", `DeepAI ${response.status}: resending (${retryBody === ctx.body ? "new lane" : "desktop body shape"})`);
    return super.execute({ ...ctx, body: retryBody });
  }
}

export default DeepAIExecutor;
