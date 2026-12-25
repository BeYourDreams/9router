"use client";

import { useState, useMemo, useEffect } from "react";
import PropTypes from "prop-types";
import Modal from "./Modal";
import ProviderIcon from "./ProviderIcon";
import CapacityBadges from "./CapacityBadges";
import { useModelCaps } from "@/shared/hooks/useModelCaps";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { findMissingAddedValues, findUnlistedAddedValues } from "@/shared/utils/modelCatalogLookup";
import { OAUTH_PROVIDERS, APIKEY_PROVIDERS, FREE_PROVIDERS, FREE_TIER_PROVIDERS, AI_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, getProviderAlias } from "@/shared/constants/providers";
import { parseSearchQuery, matchesSearch } from "@/shared/utils/modelSearchFilter";
import { getDeactivatedProviderIds } from "@/shared/utils/connectionStatus";
import { translate } from "@/i18n/runtime";
import { NO_AUTH_PROVIDER_IDS, LIVE_CATALOG_PROVIDERS, ENABLED_MODEL_PROVIDERS, TYPED_KINDS, buildStandardProviderModels, applyEnabledModelRows } from "@/shared/utils/selectableModels";
import { fetchSuggestedModels } from "@/shared/utils/providerModelsFetcher";
import { publicCatalogProviders, mergePublicCatalogModels } from "@/shared/utils/publicCatalogModels";

// Provider order: OAuth first, then Free Tier, then API Key (matches dashboard/providers)
const PROVIDER_ORDER = [
  ...Object.keys(OAUTH_PROVIDERS),
  ...Object.keys(FREE_PROVIDERS),
  ...Object.keys(FREE_TIER_PROVIDERS),
  ...Object.keys(APIKEY_PROVIDERS),
];


// Fetch a provider's account-scoped catalog for every active connection and merge
// the results. Entries collapse by model id on purpose: two connections of the
// same provider produce the same picker value (`alias/id`), so keeping the first
// avoids duplicate rows. There is no per-connection metadata to preserve beyond
// {id,name}. Empty array means "nothing live" so callers keep the static fallback.
function useLiveProviderModels(isOpen, connectionIds, label) {
  const [models, setModels] = useState([]);
  const idsKey = (connectionIds ?? []).join("|");

  useEffect(() => {
    const ids = idsKey ? idsKey.split("|") : [];
    if (!isOpen || ids.length === 0) {
      setModels([]);
      return undefined;
    }

    let cancelled = false;
    Promise.all(ids.map(async (connectionId) => {
      const response = await fetch(`/api/providers/${connectionId}/models`, { cache: "no-store" });
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data.models) ? data.models : [];
    }))
      .then((modelLists) => {
        if (cancelled) return;
        const seen = new Set();
        setModels(modelLists.flat().filter((model) => {
          if (!model?.id || seen.has(model.id)) return false;
          seen.add(model.id);
          return true;
        }));
      })
      .catch((error) => {
        // Do not hide the static fallback when the account catalog is unavailable.
        console.warn(`Unable to load ${label} models for selector:`, error);
        if (!cancelled) setModels([]);
      });

    return () => { cancelled = true; };
  }, [isOpen, idsKey, label]);

  return models;
}

// No-auth providers publish a public model API (registry `modelsFetcher`). Their
// static `models` array is only a seed and lags upstream — OpenCode Free still
// shipped 4 ids while the live free lane serves 11 — so a served model such as
// oc/mimo-v2.6-flash-free (the capacity adapter's default) had no picker entry and
// landed in "Not in list". Same proxied + cached fetch the provider page uses.
function usePublicCatalogModels(isOpen, sources) {
  const [catalogs, setCatalogs] = useState({});

  useEffect(() => {
    if (!isOpen || sources.length === 0) return undefined;

    let cancelled = false;
    Promise.all(sources.map(async ({ id, fetcher }) => [id, await fetchSuggestedModels(fetcher)]))
      .then((entries) => {
        if (cancelled) return;
        setCatalogs(Object.fromEntries(entries.filter(([, models]) => models.length > 0)));
      })
      .catch((error) => {
        // Keep the static seed when a public catalogue is unavailable.
        console.warn("Unable to load public model catalogues for selector:", error);
      });

    return () => { cancelled = true; };
  }, [isOpen, sources]);

  return catalogs;
}

export default function ModelSelectModal({
  isOpen,
  onClose,
  onSelect,
  onDeselect,
  onSelectBatch,
  onDeselectBatch,
  selectedModel,
  activeProviders = [],
  title = "Select Model",
  size = "lg",
  modelAliases = {},
  kindFilter = null,
  capFilter = null,
  providerFilter = null,
  addedModelValues = [],
  closeOnSelect = true,
  allowProviderWildcard = false,
}) {
  // Live-fetched connections on modal open, fallback to activeProviders prop
  const [fetchedConnections, setFetchedConnections] = useState(null);
  const [liveModelsByProvider, setLiveModelsByProvider] = useState({});

  const fetchConnections = async () => {
    try {
      const res = await fetch("/api/providers?include=models", { cache: "no-store" });
      if (!res.ok) throw new Error(`Failed to fetch providers: ${res.status}`);
      const data = await res.json();
      setFetchedConnections(data.connections || []);
      setLiveModelsByProvider(data.liveModels || {});
    } catch (error) {
      console.error("Error fetching providers in ModelSelectModal:", error);
      setFetchedConnections([]);
      setLiveModelsByProvider({});
    }
  };

  useEffect(() => {
    if (isOpen) fetchConnections();
  }, [isOpen]);

  const effectiveConnections = useMemo(() => {
    return fetchedConnections !== null ? fetchedConnections : (activeProviders || []);
  }, [fetchedConnections, activeProviders]);

  // Filter effectiveConnections by active state and serviceKinds when kindFilter set (e.g. "webSearch", "webFetch")
  const filteredActiveProviders = useMemo(() => {
    const activeOnly = effectiveConnections.filter((p) => p && p.isActive !== false);
    if (!kindFilter) return activeOnly;
    return activeOnly.filter((p) => {
      const info = AI_PROVIDERS[p.provider];
      const kinds = info?.serviceKinds || ["llm"];
      return kinds.includes(kindFilter);
    });
  }, [effectiveConnections, kindFilter]);

  // Set of provider IDs that have connections configured, but ALL of them are deactivated (isActive === false)
  const deactivatedProviderIds = useMemo(() => {
    return getDeactivatedProviderIds(effectiveConnections);
  }, [effectiveConnections]);

  const { getCaps } = useModelCaps();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedProviders, setSelectedProviders] = useState([]);
  const [combos, setCombos] = useState([]);
  const [providerNodes, setProviderNodes] = useState([]);
  const [customModels, setCustomModels] = useState([]);
  const [disabledModels, setDisabledModels] = useState({});
  // Cursor and Zed expose the usable catalog per account, so the static catalog is
  // kept only as a fallback: it goes stale quickly and entitlements differ per account.
  // Single map driven by LIVE_CATALOG_PROVIDERS so the constant cannot drift
  // from the memos below; per-provider arrays stay referentially stable unless
  // activeProviders itself changes.
  const liveConnectionIdsByProvider = useMemo(() => {
    const map = Object.fromEntries(LIVE_CATALOG_PROVIDERS.map((id) => [id, []]));
    for (const p of filteredActiveProviders) {
      if (p?.id && Object.prototype.hasOwnProperty.call(map, p.provider)) map[p.provider].push(p.id);
    }
    return map;
  }, [filteredActiveProviders]);
  const cursorConnectionIds = liveConnectionIdsByProvider.cursor;
  const zedConnectionIds = liveConnectionIdsByProvider.zed;
  const claudeConnectionIds = liveConnectionIdsByProvider.claude;
  const commandcodeConnectionIds = liveConnectionIdsByProvider.commandcode;

  const cursorModels = useLiveProviderModels(isOpen, cursorConnectionIds, "Cursor");
  const zedModels = useLiveProviderModels(isOpen, zedConnectionIds, "Zed");
  const claudeModels = useLiveProviderModels(isOpen, claudeConnectionIds, "Claude");
  const commandcodeModels = useLiveProviderModels(isOpen, commandcodeConnectionIds, "CommandCode");



  const fetchCombos = async () => {
    try {
      const res = await fetch("/api/combos");
      if (!res.ok) throw new Error(`Failed to fetch combos: ${res.status}`);
      const data = await res.json();
      setCombos(data.combos || []);
    } catch (error) {
      console.error("Error fetching combos:", error);
      setCombos([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchCombos();
  }, [isOpen]);

  const fetchProviderNodes = async () => {
    try {
      const res = await fetch("/api/provider-nodes");
      if (!res.ok) throw new Error(`Failed to fetch provider nodes: ${res.status}`);
      const data = await res.json();
      setProviderNodes(data.nodes || []);
    } catch (error) {
      console.error("Error fetching provider nodes:", error);
      setProviderNodes([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchProviderNodes();
  }, [isOpen]);

  const fetchCustomModels = async () => {
    try {
      const res = await fetch("/api/models/custom");
      if (!res.ok) throw new Error(`Failed to fetch custom models: ${res.status}`);
      const data = await res.json();
      setCustomModels(data.models || []);
    } catch (error) {
      console.error("Error fetching custom models:", error);
      setCustomModels([]);
    }
  };

  useEffect(() => {
    if (isOpen) fetchCustomModels();
  }, [isOpen]);

  const fetchDisabledModels = async () => {
    try {
      const res = await fetch("/api/models/disabled");
      if (!res.ok) throw new Error(`Failed to fetch disabled models: ${res.status}`);
      const data = await res.json();
      setDisabledModels(data.disabled || {});
    } catch (error) {
      console.error("Error fetching disabled models:", error);
      setDisabledModels({});
    }
  };

  useEffect(() => {
    if (isOpen) fetchDisabledModels();
  }, [isOpen]);

  const allProviders = useMemo(() => ({ ...OAUTH_PROVIDERS, ...FREE_PROVIDERS, ...FREE_TIER_PROVIDERS, ...APIKEY_PROVIDERS }), []);

  // Live public catalogues of the no-auth providers that publish one.
  const publicCatalogSources = useMemo(
    () => publicCatalogProviders(allProviders, NO_AUTH_PROVIDER_IDS.filter((id) => !ENABLED_MODEL_PROVIDERS.has(id))),
    [allProviders],
  );
  const publicCatalogs = usePublicCatalogModels(isOpen, publicCatalogSources);

  // Unfiltered provider catalog: every model the picker can resolve for a visible
  // provider, BEFORE the disable/enable filters that groupedModels applies below.
  // The "Remove Missing" oracle needs this - a disabled model still exists upstream.
  const catalogGroups = useMemo(() => {
    const groups = {};
    // Keyed by provider id so a provider added to LIVE_CATALOG_PROVIDERS only needs
    // its connection ids above, not another ternary.
    const liveModelsByProvider = {
      cursor: cursorModels,
      zed: zedModels,
      claude: claudeModels,
      commandcode: commandcodeModels,
    };


    // Kinds where the provider IS the model (no per-model selection needed)
    const PROVIDER_AS_MODEL_KINDS = new Set(["webSearch", "webFetch"]);
    // For these kinds, providers without hardcoded models can still be picked (provider-as-model fallback)
    const ALLOW_PROVIDER_FALLBACK_KINDS = new Set(["tts", "image", "webFetch"]);

    // Get all active provider IDs from connections (filtered by kindFilter if set)
    const activeConnectionIds = filteredActiveProviders.map(p => p.provider);

    // No-auth providers: filter by kindFilter as well
    const noAuthIds = (kindFilter
      ? NO_AUTH_PROVIDER_IDS.filter((id) => (AI_PROVIDERS[id]?.serviceKinds || ["llm"]).includes(kindFilter))
      : NO_AUTH_PROVIDER_IDS).filter((id) => !deactivatedProviderIds.has(id));

    // Compatible nodes (OpenAI/Anthropic Compatible) that already have user-added
    // custom models should be selectable even without an API-key connection. Local /
    // self-hosted endpoints (Ollama, internal relays, etc.) don't always need a stored
    // key, so gating on connections hides models the user already added. These nodes
    // are LLM-only, so only surface them when no kind filter is active.
    // See #4177, #2113, #2119, #1988.
    const existingNodeIds = new Set((providerNodes || []).map((n) => n?.id).filter(Boolean));
    const compatibleNodeIds = kindFilter
      ? []
      : customModels
          .map((m) => m.providerAlias)
          .filter((alias) =>
            (isOpenAICompatibleProvider(alias) || isAnthropicCompatibleProvider(alias)) &&
            existingNodeIds.has(alias) &&
            !deactivatedProviderIds.has(alias)
          );

    // Only show connected providers (including both standard and custom)
    const providerIdsToShow = new Set([
      ...activeConnectionIds,  // Only connected providers
      ...noAuthIds,            // No-auth providers (kind-filtered)
      ...compatibleNodeIds,    // Compatible nodes with user-added models
    ].filter((id) => !deactivatedProviderIds.has(id)));

    // Sort by PROVIDER_ORDER
    const sortedProviderIds = [...providerIdsToShow].sort((a, b) => {
      const indexA = PROVIDER_ORDER.indexOf(a);
      const indexB = PROVIDER_ORDER.indexOf(b);
      return (indexA === -1 ? 999 : indexA) - (indexB === -1 ? 999 : indexB);
    });

    sortedProviderIds.forEach((providerId) => {
      const alias = getProviderAlias(providerId);
      const providerInfo = allProviders[providerId] || { name: providerId, color: "#666" };
      const isCustomProvider = isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);

      // For provider-as-model kinds (webSearch/webFetch): emit a single entry where value === providerId
      if (kindFilter && PROVIDER_AS_MODEL_KINDS.has(kindFilter)) {
        groups[providerId] = {
          name: providerInfo.name,
          alias,
          color: providerInfo.color,
          models: [{ id: providerId, name: providerInfo.name, value: providerId }],
        };
        return;
      }

      const live = LIVE_CATALOG_PROVIDERS.includes(providerId) && liveModelsByProvider[providerId];
      const catalog = live?.length ? live : getModelsByProviderId(providerId);
      if (providerInfo.passthroughModels) {
        const aliasModels = Object.entries(modelAliases)
          .filter(([, fullModel]) => fullModel.startsWith(`${alias}/`))
          .map(([aliasName, fullModel]) => ({
            id: fullModel.replace(`${alias}/`, ""),
            name: aliasName,
            value: fullModel,
          }));
        const customRegisteredModels = customModels
          .filter((m) => m.providerAlias === alias)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${alias}/${m.id}`,
            kind: getModelKind(m),
            isCustom: true,
          }));

        // For typed kinds, only include hardcoded typed models (aliases are typically LLM-only and lack type info)
        let combined = aliasModels;
        if (kindFilter && TYPED_KINDS.has(kindFilter)) {
          const registeredTyped = customRegisteredModels.filter((m) => getModelKind(m) === kindFilter);
          combined = [
            ...registeredTyped,
            ...catalog
            .filter((m) => getModelKind(m) === kindFilter)
            .map((m) => ({ id: m.id, name: m.name, value: `${alias}/${m.id}`, kind: getModelKind(m) }))
            .filter((m) => !registeredTyped.some((registered) => registered.value === m.value)),
          ];
          // Fallback: provider-as-model when no hardcoded models match (tts/image/webFetch only)
          if (combined.length === 0 && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
            const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
            if (supports) combined = [{ id: providerId, name: providerInfo.name, value: alias }];
          }
        } else {
          // LLM/null kind: merge hardcoded models (e.g. mimo-free → mimo-auto) with user-added models.
          // A passthrough provider may also expose a live per-account catalog (commandcode): prefer it
          // over the static seed, same as buildModelGroups. No-auth providers (oc/ocfv2/...) publish a
          // public catalogue that drifts from the seed — merge it additively so live-served ids are pickable.
          const liveProviderModels = Array.isArray(liveModelsByProvider[providerId]) ? liveModelsByProvider[providerId] : [];
          const registeredLlms = customRegisteredModels.filter((m) => !getModelKind(m) || getModelKind(m) === "llm");
          const seen = new Set([...aliasModels, ...registeredLlms].map((m) => m.value));
          const hardcoded = mergePublicCatalogModels({
            alias,
            rows: (liveProviderModels.length > 0 ? liveProviderModels : catalog)
              .filter((m) => !getModelKind(m) || getModelKind(m) === "llm")
              .map((m) => ({ id: m.id, name: m.name, value: `${alias}/${m.id}`, kind: getModelKind(m) }))
              .filter((m) => !seen.has(m.value)),
            catalog: (publicCatalogs[providerId] || []).filter((m) => !seen.has(`${alias}/${m.id}`)),
          });

          combined = [...registeredLlms, ...aliasModels.filter((m) => !registeredLlms.some((registered) => registered.value === m.value)), ...hardcoded];
        }

        if (combined.length > 0 || ENABLED_MODEL_PROVIDERS.has(providerId)) {
          // Check for custom name from providerNodes (for compatible providers)
          const matchedNode = providerNodes.find(node => node.id === providerId);
          const displayName = matchedNode?.name || providerInfo.name;

          groups[providerId] = {
            name: displayName,
            alias: alias,
            color: providerInfo.color,
            models: combined,
          };
        }
      } else if (isCustomProvider) {
        // Custom (openai/anthropic-compatible) providers are LLM-only — skip for typed media kinds
        if (kindFilter && TYPED_KINDS.has(kindFilter)) return;
        // Find connection object to get prefix synchronously without waiting for providerNodes fetch
        const connection = filteredActiveProviders.find(p => p.provider === providerId) || effectiveConnections.find(p => p.provider === providerId);
        const matchedNode = providerNodes.find(node => node.id === providerId);
        const displayName = matchedNode?.name || connection?.name || providerInfo.name;
        const nodePrefix = connection?.providerSpecificData?.prefix || matchedNode?.prefix || providerId;

        // Aliases are stored using the raw providerId as key (e.g. "openai-compatible-chat-<uuid>/glm-4.7"),
        // so we must filter by providerId, not by the display prefix.
        const nodeModels = Object.entries(modelAliases)
          .filter(([, fullModel]) => fullModel.startsWith(`${providerId}/`))
          .map(([aliasName, fullModel]) => ({
            id: fullModel.replace(`${providerId}/`, ""),
            name: aliasName,
            value: `${nodePrefix}/${fullModel.replace(`${providerId}/`, "")}`,
          }));

        // Merge custom models registered via /api/models/custom for this provider
        // providerAlias in DB uses the raw providerId, not the display prefix
        const registeredCustom = customModels
          .filter((m) => m.providerAlias === providerId)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            value: `${nodePrefix}/${m.id}`,
            isCustom: true,
          }));
        const seen = new Set(nodeModels.map((m) => m.value));
        const mergedModels = [...nodeModels, ...registeredCustom.filter((m) => !seen.has(m.value))];

        // Always show compatible providers that are connected, even with no aliases.
        // When no aliases exist, show a placeholder so users know it's available.
        const modelsToShow = mergedModels.length > 0 ? mergedModels : [{
          id: `__placeholder__${providerId}`,
          name: `${nodePrefix}/model-id`,
          value: `${nodePrefix}/model-id`,
          isPlaceholder: true,
        }];

        groups[providerId] = {
          name: displayName,
          alias: nodePrefix,
          color: providerInfo.color,
          models: modelsToShow,
          isCustom: true,
          hasModels: mergedModels.length > 0,
        };
      } else {
        let allModels = buildStandardProviderModels({
          alias, hardcodedModels: catalog, customModels: customModels, modelAliases: modelAliases, kindFilter,
        });

        // Provider-as-model fallback: providers that support the kind but have no hardcoded models
        // can still be picked (value = providerAlias). Skips embedding (always needs model).
        if (allModels.length === 0 && kindFilter && ALLOW_PROVIDER_FALLBACK_KINDS.has(kindFilter)) {
          const supports = (providerInfo.serviceKinds || ["llm"]).includes(kindFilter);
          if (supports) {
            allModels = [{ id: providerId, name: providerInfo.name, value: alias }];
          }
        }

        if (allModels.length > 0 || ENABLED_MODEL_PROVIDERS.has(providerId)) {
          groups[providerId] = {
            name: providerInfo.name,
            alias: alias,
            color: providerInfo.color,
            models: allModels,
          };
        }
      }
    });

    // Import-style providers (Cline, ClinePass, OpenCode Free, OpenCode Free v2) list
    // only what the user enabled; the catalogue rows built above are the flood.
    // Values already in use get a row back below so they never read as "Not in list".
    return applyEnabledModelRows(groups, { customModels, modelAliases, addedModelValues });
  }, [filteredActiveProviders, modelAliases, allProviders, providerNodes, customModels, kindFilter, effectiveConnections, deactivatedProviderIds, cursorModels, zedModels, claudeModels, commandcodeModels, publicCatalogs]);

  // Display list: drop models the user disabled per provider, or that a connection
  // whitelisted away.
  const groupedModels = useMemo(() => {
    const groups = {};
    Object.entries(catalogGroups).forEach(([providerId, group]) => {
      groups[providerId] = { ...group, models: [...group.models] };
    });

    // Filter out disabled models per provider, keyed by the storage alias the
    // provider page manages. A providerId-keyed entry for an aliased registry
    // provider is an orphan (nothing in the UI writes or clears it — backup
    // restores used to create them), so it must not hide models here.
    Object.entries(groups).forEach(([providerId, group]) => {
      const aliasKey = getProviderAlias(providerId);
      const disabledIds = new Set([
        ...(disabledModels[aliasKey] || []),
        ...(aliasKey === providerId ? (disabledModels[providerId] || []) : []),
      ]);
      if (disabledIds.size === 0) return;
      group.models = group.models.filter((m) => !disabledIds.has(m.id));
      if (group.models.length === 0) delete groups[providerId];
    });

    // Filter by enabledModels if explicitly configured on any active connection for this provider
    Object.entries(groups).forEach(([providerId, group]) => {
      const providerConns = filteredActiveProviders.filter((p) => p.provider === providerId);
      const explicitEnabled = [];
      for (const conn of providerConns) {
        if (Array.isArray(conn.providerSpecificData?.enabledModels) && conn.providerSpecificData.enabledModels.length > 0) {
          explicitEnabled.push(...conn.providerSpecificData.enabledModels);
        }
      }
      if (explicitEnabled.length > 0) {
        const enabledSet = new Set(explicitEnabled);
        const alias = group.alias || getProviderAlias(providerId) || providerId;
        group.models = group.models.filter((m) =>
          enabledSet.has(m.id) ||
          enabledSet.has(m.value) ||
          enabledSet.has(`${alias}/${m.id}`) ||
          (m.value && enabledSet.has(m.value.replace(`${alias}/`, "")))
        );
        if (group.models.length === 0) delete groups[providerId];
      }
    });

    return groups;
  }, [catalogGroups, filteredActiveProviders, modelAliases, allProviders, providerNodes, customModels, disabledModels, kindFilter, effectiveConnections, deactivatedProviderIds, cursorModels, zedModels, claudeModels, commandcodeModels, publicCatalogs, addedModelValues]);

  // Parse search query into structured query (regex, positive tokens, negative tokens)
  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);

  // Filter combos by search query (and hide combos when kindFilter is set — combos are LLM-only by design)
  const filteredCombos = useMemo(() => {
    if (kindFilter || capFilter || allowedProviderIds) return [];
    if (parsedQuery.isEmpty) return combos;
    return combos.filter(c => matchesSearch(c.name, parsedQuery));
  }, [combos, parsedQuery, kindFilter, capFilter, allowedProviderIds]);

  // Sort models alphabetically, with added models floated to top
  const sortModels = (models) => {
    const added = models.filter(m => addedModelValues.includes(m.value)).sort((a, b) => a.name.localeCompare(b.name));
    const rest = models.filter(m => !addedModelValues.includes(m.value)).sort((a, b) => a.name.localeCompare(b.name));
    return [...added, ...rest];
  };

  // Provider quick-pick options (only providers currently present in the picker).
  const providerOptions = useMemo(() => {
    return Object.entries(groupedModels).map(([id, group]) => ({
      id,
      name: group.name || id,
      alias: group.alias || id,
      color: group.color,
    }));
  }, [groupedModels]);

  // Picker-level provider filter (independent of the search string).
  const allowedProviderIds = useMemo(() => {
    const ids = Array.isArray(providerFilter) && providerFilter.length > 0
      ? providerFilter
      : selectedProviders;
    return ids.length > 0 ? new Set(ids) : null;
  }, [providerFilter, selectedProviders]);

  const toggleProviderFilter = (id) => {
    setSelectedProviders((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  };

  // Filter models by search query (supports substring, fuzzy, regex, and negation !token / -token)
  const filteredGroups = useMemo(() => {
    const filtered = {};
    Object.entries(groupedModels).forEach(([providerId, group]) => {
      if (allowedProviderIds && !allowedProviderIds.has(providerId) && !allowedProviderIds.has(group.alias)) return;
      let models = group.models;
      // Filter by input-modality capability (vision/pdf/audioInput/videoInput).
      if (capFilter) {
        models = models.filter((m) => getCaps(m.value)?.[capFilter] === true);
        if (models.length === 0) return;
      }
      if (!parsedQuery.isEmpty) {
        const providerNameMatches = matchesSearch(group.name, parsedQuery);
        const aliasMatches = allowProviderWildcard && (
          (group.alias && matchesSearch(group.alias, parsedQuery)) ||
          (providerId && matchesSearch(providerId, parsedQuery)) ||
          matchesSearch(`${group.alias}/*`, parsedQuery)
        );

        models = models.filter((m) => {
          if (matchesSearch(m, parsedQuery)) return true;
          // If provider or alias matches, but model doesn't violate negative exclusion terms
          if (providerNameMatches || aliasMatches) {
            if (parsedQuery.negativeTerms.length > 0) {
              return matchesSearch(m, { ...parsedQuery, positiveTerms: [] });
            }
            return true;
          }
          return false;
        });

        if (models.length === 0) return;
      }
      filtered[providerId] = {
        ...group,
        models: sortModels(models),
      };
    });

    return filtered;
  }, [groupedModels, parsedQuery, addedModelValues, allowProviderWildcard, allowedProviderIds]);

  // Visible models available for batch actions (excluding placeholders)
  const visibleModels = useMemo(() => {
    const list = [];
    Object.values(filteredGroups).forEach((group) => {
      group.models.forEach((m) => {
        if (!m.isPlaceholder) {
          list.push(m);
        }
      });
    });
    return list;
  }, [filteredGroups]);

  const visibleUnadded = useMemo(() => {
    return visibleModels.filter((m) => !addedModelValues.includes(m.value));
  }, [visibleModels, addedModelValues]);

  const visibleAdded = useMemo(() => {
    return visibleModels.filter((m) => addedModelValues.includes(m.value));
  }, [visibleModels, addedModelValues]);

  // Batch consumers own the accumulation. Per-model onSelect in a loop reads a list
  // snapshot captured before the loop (state and props both stay stale inside it),
  // so "Select All" collapsed to the last entry and fired one render/save per model.
  const handleSelectAllVisible = () => {
    if (visibleUnadded.length === 0) return;
    if (onSelectBatch) {
      onSelectBatch(visibleUnadded);
    } else {
      visibleUnadded.forEach((model) => onSelect(model));
    }
  };

  const handleDeselectAllVisible = () => {
    const added = Array.isArray(addedModelValues) ? addedModelValues : [];
    if (added.length === 0) return;
    const items = added.map((v) => (typeof v === "string" ? { value: v, name: v } : v));
    if (onDeselectBatch) {
      onDeselectBatch(items);
    } else if (onDeselect) {
      items.forEach((m) => onDeselect(m));
    }
  };

  // Selected values the picker cannot list, removed without a network probe: an
  // entry is dropped as soon as nothing in the catalog claims it.
  const missingAddedValues = useMemo(
    () => findMissingAddedValues(addedModelValues, catalogGroups,
      { allProviders, combos, customModels, modelAliases }),
    [addedModelValues, catalogGroups, allProviders, combos, customModels, modelAliases],
  );

  // Everything the list can actually render a chip for right now (provider groups after
  // the disabled/enabledModels filters, plus combo chips). NOT catalogGroups: a model the
  // user disabled or a connection whitelisted away is in the catalog but renders no button,
  // which is exactly the "selected but unremovable" gap. Search is deliberately ignored —
  // clearing it brings the chip back.
  const listedValues = useMemo(() => {
    const set = new Set();
    Object.values(groupedModels).forEach((group) => {
      group.models.forEach((m) => set.add(m.value));
      if (allowProviderWildcard) set.add(`${group.alias || ""}/*`);
    });
    // Combo chips are hidden whenever a kind/cap filter is active, so under a filter a
    // combo name really is unlistable here.
    if (!kindFilter && !capFilter) combos.forEach((c) => set.add(c.name));
    return set;
  }, [groupedModels, combos, allowProviderWildcard, kindFilter, capFilter]);

  const unlistedAddedValues = useMemo(
    () => findUnlistedAddedValues(addedModelValues, listedValues),
    [addedModelValues, listedValues],
  );

  const handleRemoveValue = (value) => {
    const item = { value, name: value };
    if (onDeselectBatch) onDeselectBatch([item]);
    else if (onDeselect) onDeselect(item);
  };

  const handleRemoveMissing = () => {
    if (missingAddedValues.length === 0) return;
    const items = missingAddedValues.map((v) => ({ value: v, name: v }));
    if (onDeselectBatch) onDeselectBatch(items);
    else if (onDeselect) items.forEach((m) => onDeselect(m));
  };

  // One-click removal of every selected entry the list can no longer render a chip
  // for (the "Not in list" section). Mirrors handleRemoveMissing, which does the
  // same for entries the catalog cannot claim at all.
  const handleRemoveAllUnlisted = () => {
    if (unlistedAddedValues.length === 0) return;
    const items = unlistedAddedValues.map((v) => ({ value: v, name: v }));
    if (onDeselectBatch) onDeselectBatch(items);
    else if (onDeselect) items.forEach((m) => onDeselect(m));
  };

  const handleSelect = (model) => {
    const value = model?.value || model?.name || model;
    const isAdded = addedModelValues.includes(value);

    if (isAdded && onDeselect) {
      onDeselect(model);
    } else {
      onSelect(model);
    }

    if (closeOnSelect) {
      onClose();
      setSearchQuery("");
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        onClose();
        setSearchQuery("");
      }}
      title={title}
      size={size}
      className="p-4!"
      footer={null}
    >
      {/* Info bar */}
      <div className="flex items-center gap-2 mb-3 px-2.5 py-2 bg-brand-500/8 border border-brand-500/20 rounded-lg text-xs text-text-muted">
        <span className="material-symbols-outlined text-primary shrink-0" style={{ fontSize: "14px" }}>info</span>
        <span>
          {allowProviderWildcard
            ? "Click to add/remove a model, or click a provider name for wildcard (e.g. provider/*). Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."
            : "Click to add, click again to remove. Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."}
        </span>
      </div>

      {/* Search & batch actions */}
      <div className="mb-3 space-y-2">
        {providerOptions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-text-muted shrink-0">{translate("Provider")}:</span>
            <button
              type="button"
              onClick={() => setSelectedProviders([])}
              className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors cursor-pointer ${selectedProviders.length === 0 ? "bg-brand-500/10 text-primary border-brand-500/40" : "bg-surface border-border text-text-muted hover:text-text-main"}`}
            >
              {translate("All")}
            </button>
            {providerOptions.map((p) => {
              const on = selectedProviders.includes(p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => toggleProviderFilter(p.id)}
                  className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors cursor-pointer ${on ? "bg-brand-500/10 text-primary border-brand-500/40" : "bg-surface border-border text-text-muted hover:text-primary hover:border-brand-500/40"}`}
                >
                  {on && <span className="material-symbols-outlined leading-none text-[10px] mr-0.5">check</span>}
                  {p.name}
                </button>
              );
            })}
          </div>
        )}
        <div className="relative">
          <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px]">
            search
          </span>
          <input
            type="text"
            placeholder={
              allowProviderWildcard
                ? "Search models (e.g. claude -haiku, oc/*, /regex/)..."
                : "Search models (e.g. claude -haiku, !embed, /regex/)..."
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-8 pr-20 py-1.5 bg-surface border border-border rounded text-xs focus:outline-none focus:ring-1 focus:ring-primary/50"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {parsedQuery.isRegex && (
              <span className="text-[10px] px-1 py-0.2 rounded bg-brand-500/10 text-primary font-mono font-medium">
                regex
              </span>
            )}
            {parsedQuery.negativeTerms.length > 0 && !parsedQuery.isRegex && (
              <span className="text-[10px] px-1 py-0.2 rounded bg-amber-500/10 text-amber-500 font-mono font-medium">
                !exclude
              </span>
            )}
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="text-text-muted hover:text-text-main cursor-pointer p-0.5 rounded"
                title="Clear search"
              >
                <span className="material-symbols-outlined text-[14px] leading-none">close</span>
              </button>
            )}
          </div>
        </div>

        {!closeOnSelect && (visibleModels.length > 0 || missingAddedValues.length > 0) && (
          <div className="flex items-center justify-between px-1 text-[11px] text-text-muted">
            <span className="flex items-center gap-1.5">
              <span>{visibleModels.length} {translate("models")}</span>
              {addedModelValues.length > 0 && (
                <span className="text-primary font-medium">({addedModelValues.length} {translate("selected")})</span>
              )}
              {missingAddedValues.length > 0 && (
                <span className="text-red-500 font-medium"
                  title="Selected models the current catalog cannot list">
                  ({missingAddedValues.length} missing)
                </span>
              )}

            </span>
            <div className="flex items-center gap-1.5">
              {visibleUnadded.length > 0 && (
                <button
                  type="button"
                  onClick={handleSelectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-brand-500/10 text-primary hover:bg-brand-500/20 transition-colors cursor-pointer"
                  title="Select all filtered models"
                >
                  {translate("Select All")} ({visibleUnadded.length})
                </button>
              )}
              {addedModelValues.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-border/40 text-text-muted hover:text-text-main hover:bg-border/60 transition-colors cursor-pointer"
                  title="Deselect all filtered models"
                >
{visibleAdded.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-border/40 text-text-muted hover:text-text-main hover:bg-border/60 transition-colors cursor-pointer"
                  title="Deselect all filtered models"
                >
                  {translate("Deselect All")} ({visibleAdded.length})
                </button>
              )}
              {missingAddedValues.length > 0 && (
                <button
                  type="button"
                  onClick={handleRemoveMissing}
                  title={`Remove selected models the catalog cannot list:
${missingAddedValues.slice(0, 8).join(", ")}${missingAddedValues.length > 8 ? " …" : ""}`}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-red-500/10 text-red-500 hover:bg-red-500/20 transition-colors cursor-pointer"
                >
                  {translate("Remove Missing")} ({missingAddedValues.length})
                </button>
              )}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Models grouped by provider - compact */}
      <div className="max-h-[400px] overflow-y-auto space-y-3">
        {/* Combos section - always first */}
        {filteredCombos.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5">
              <span className="material-symbols-outlined text-primary text-[14px]">layers</span>
              <span className="text-xs font-medium text-primary">Combos</span>
              <span className="text-[10px] text-text-muted">({filteredCombos.length})</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filteredCombos.map((combo) => {
                const isSelected = selectedModel === combo.name;
                return (
                  <button
                    key={combo.id}
                    onClick={() => handleSelect({ id: combo.name, name: combo.name, value: combo.name })}
                    className={`
                      px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer flex items-center gap-1
                      ${isSelected
                        ? "bg-brand-500/10 text-primary border-brand-500/40"
                        : addedModelValues.includes(combo.name)
                          ? "bg-brand-500/10 border-brand-500/40 text-primary hover:bg-brand-500/15"
                          : "bg-surface border-border text-text-main hover:border-brand-500/50 hover:bg-brand-500/5"
                      }
                    `}
                  >
                    {addedModelValues.includes(combo.name) && (
                      <span className="material-symbols-outlined leading-none" style={{ fontSize: "10px" }}>check</span>
                    )}
                    {combo.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Selected entries the list cannot render a chip for — removable one by one */}
        {unlistedAddedValues.length > 0 && (onDeselect || onDeselectBatch) && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5 z-10">
              <span className="material-symbols-outlined text-amber-500 text-[14px]">hidden</span>
              <span className="text-xs font-medium text-amber-500">Not in list</span>
              <span className="text-[10px] text-text-muted">({unlistedAddedValues.length})</span>
              <span className="text-[10px] text-text-muted">- selected, no longer offered: click to remove</span>
              <button
                type="button"
                onClick={handleRemoveAllUnlisted}
                title={`Remove all selected models not in list:\n${unlistedAddedValues.slice(0, 8).join(", ")}${unlistedAddedValues.length > 8 ? " …" : ""}`}
                className="ml-auto px-2 py-0.5 rounded text-[11px] font-medium bg-amber-500/10 text-amber-500 hover:bg-amber-500/20 transition-colors cursor-pointer"
              >
                Remove All ({unlistedAddedValues.length})
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {unlistedAddedValues.map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => handleRemoveValue(value)}
                  title="Remove from selection"
                  className="px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer flex items-center gap-1 bg-surface border-border text-text-muted hover:border-red-500/50 hover:text-red-500"
                >
                  <span className="material-symbols-outlined leading-none" style={{ fontSize: "12px" }}>close</span>
                  {value}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Provider models */}
        {Object.entries(filteredGroups).map(([providerId, group]) => {
          const wildcardValue = `${group.alias || providerId}/*`;
          const isWildcardAdded = allowProviderWildcard && addedModelValues.includes(wildcardValue);

          return (
            <div key={providerId}>
              {/* Provider header */}
              <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5 z-10">
                <ProviderIcon
                  src={`/providers/${providerId}.png`}
                  alt={group.name}
                  size={14}
                  fallbackText={(group.name || providerId).slice(0, 2).toUpperCase()}
                  fallbackColor={group.color}
                />
                {allowProviderWildcard ? (
                  <button
                    type="button"
                    onClick={() => handleSelect({ value: wildcardValue, name: wildcardValue })}
                    title={isWildcardAdded ? `${translate("Click to remove wildcard")} ${wildcardValue}` : `${translate("Click to allow all models from")} ${group.name} (${wildcardValue})`}
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium transition-all cursor-pointer border ${
                      isWildcardAdded
                        ? "bg-brand-500/10 text-primary border-brand-500/40 shadow-2xs hover:bg-brand-500/90"
                        : "text-primary border-transparent hover:bg-brand-500/10 hover:border-brand-500/20"
                    }`}
                  >
                    {isWildcardAdded && (
                      <span className="material-symbols-outlined leading-none text-[12px]">check</span>
                    )}
                    <span>{group.name}</span>
                    <span className={`text-[10px] font-mono px-1 py-0.2 rounded ${isWildcardAdded ? "bg-white/20 text-white" : "text-text-muted bg-sidebar border border-border/50"}`}>
                      {wildcardValue}
                    </span>
                  </button>
                ) : (
                  <span className="text-xs font-medium text-primary">
                    {group.name}
                  </span>
                )}
                <span className="text-[10px] text-text-muted">
                  ({group.models.length})
                </span>
              </div>

            <div className="flex flex-wrap gap-1.5">
              {group.models.map((model) => {
                const isSelected = selectedModel === model.value;
                const isPlaceholder = model.isPlaceholder;
                return (
                  <button
                    key={model.value}
                    onClick={() => handleSelect(model)}
                    title={isPlaceholder ? "Select to pre-fill, then edit model ID in the input" : undefined}
                    className={`
                      px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer
                      ${isPlaceholder
                        ? "border-dashed border-border text-text-muted hover:border-brand-500/50 hover:text-primary bg-surface italic"
                        : isSelected
                          ? "bg-brand-500/10 text-primary border-brand-500/40"
                          : addedModelValues.includes(model.value)
                            ? "bg-brand-500/10 border-brand-500/40 text-primary hover:bg-brand-500/15"
                            : "bg-surface border-border text-text-main hover:border-brand-500/50 hover:bg-brand-500/5"
                      }
                    `}
                  >
                    <span className="flex items-center gap-1">
                      {addedModelValues.includes(model.value) && !isPlaceholder && (
                        <span className="material-symbols-outlined leading-none" style={{ fontSize: "10px" }}>check</span>
                      )}
                      {isPlaceholder ? (
                        <>
                          <span className="material-symbols-outlined text-[11px]">edit</span>
                          {model.name}
                        </>
                      ) : model.isCustom ? (
                        <>
                          {model.name}
                          <span className="text-[9px] opacity-60 font-normal">custom</span>
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      ) : (
                        <>
                          {model.name}
                          <CapacityBadges caps={getCaps(model.value)} />
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}

      {Object.keys(filteredGroups).length === 0 && filteredCombos.length === 0 && (
        <div className="text-center py-4 text-text-muted">
          <span className="material-symbols-outlined text-2xl mb-1 block">
            search_off
          </span>
          <p className="text-xs">No models found</p>
        </div>
      )}
      </div>
    </Modal>
  );
}

ModelSelectModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSelect: PropTypes.func.isRequired,
  onDeselect: PropTypes.func,
  onSelectBatch: PropTypes.func,
  onDeselectBatch: PropTypes.func,
  selectedModel: PropTypes.string,
  activeProviders: PropTypes.arrayOf(
    PropTypes.shape({
      provider: PropTypes.string.isRequired,
    })
  ),
  title: PropTypes.string,
  size: PropTypes.string,
  modelAliases: PropTypes.object,
  kindFilter: PropTypes.string,
  providerFilter: PropTypes.arrayOf(PropTypes.string),
  addedModelValues: PropTypes.arrayOf(PropTypes.string),
  closeOnSelect: PropTypes.bool,
  allowProviderWildcard: PropTypes.bool,
};
