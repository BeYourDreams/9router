import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { withModelCapabilities, discoverConnectionModels } from "@/lib/modelCatalog/discovery";
import { getProviderCatalog } from "@/lib/modelCatalog/sync";
import { fetchNousFreeModels } from "@/lib/modelCatalog/nousFree";

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
async function listModels(request, { params }, forceRefresh) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (connection.isActive === false || (forceRefresh && !supportsLiveCatalog(connection))) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    // ?free=1 narrows providers that publish a free tier to it (Cline import).
    const freeOnly = request.nextUrl.searchParams.get("free") === "1";
    const result = connection.provider === "nous"
      ? await discoverConnectionModels(connection, { freeOnly })
      : supportsLiveCatalog(connection)
        ? await getProviderCatalog(connection.provider, forceRefresh)
        : await discoverConnectionModels(connection, { freeOnly });
    if (result.error) return NextResponse.json({ error: result.error }, { status: result.status || 502 });
    const { provider } = connection;
    const prefix = ["nous", "qoder", "qoder-cn"].includes(provider);
    // Nous free tier is a rotating public zero-price text catalogue; prefer it
    // over the static seed and the 400+ paid catalog so only free models appear.
    const nousFree = provider === "nous" ? await fetchNousFreeModels() : [];
    const sourceModels = nousFree.length ? nousFree : result.models;
    return NextResponse.json({
      provider, connectionId: id,
      models: prefix ? sourceModels.map((model) => ({ ...model, id: `${provider}/${model.id}` })) : sourceModels,
      syncedAt: result.syncedAt,
      unsaved: result.unsaved,
      warning: result.warning,
    });
  } catch (error) {
    console.warn("Failed to fetch provider models", error.name);
    return NextResponse.json({ error: "Failed to fetch provider models" }, { status: 500 });
  }
}

export function GET(request, context) {
  return listModels(request, context, false);
}

export function POST(request, context) {
  return listModels(request, context, true);
}
