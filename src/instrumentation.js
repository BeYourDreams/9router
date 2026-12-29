export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    // Server-only: live CodeBuddy model metadata from /v3/config overlays the
    // static capabilities/levels tables; warm it in the background so chat
    // requests (which never hit /v1/models) see current limits too.
    const { installCodeBuddyMetadataSource } =
      await import("open-sse/providers/codebuddyMetadataOverride.js");
    installCodeBuddyMetadataSource();

    const { startModelCatalogSync, startProviderModelSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
    startProviderModelSync();

    // Boot-time schedulers must not depend on the first RSC render (a static page
    // never runs the layout), so gist sync starts here too; initializeApp keeps it
    // idempotent via the module-level timer guard.
    const { startGistSyncScheduler } = await import("@/lib/gistSync.js");
    startGistSyncScheduler();

    // Clash subscription pools: hourly subscription refresh + 30-min node
    // latency tests (persisted for latency-ordered egress failover).
    const { startClashSchedulers } = await import("@/lib/clashScheduler.js");
    startClashSchedulers();
    // Proxy list scheduler: periodic download + latency test persisted in the
    // standalone proxyListEntries table (used by latency-ordered egress failover).
    const { startProxyListScheduler } = await import("@/lib/proxyListFetcher.js");
    startProxyListScheduler();
    // Combo rotation reset / provider catalogue watch: interval-gated, persisted
    // in settings.maintenanceSchedule (idle while both halves are off).
    const { configureMaintenanceScheduler } = await import("@/lib/maintenanceScheduler.js");
    const { getSettings } = await import("@/lib/localDb.js");
    configureMaintenanceScheduler(await getSettings());
    try { await import("open-sse/services/opencodeFreeBridge.js"); } catch (e) { console.warn("[opencode-free-v2] sidecar boot failed:", e?.message || e); }
  }
}
