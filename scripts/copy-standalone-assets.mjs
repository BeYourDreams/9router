import { cpSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export function copyStandaloneAssets({ projectRoot = process.cwd(), distDir = process.env.NEXT_DIST_DIR || ".next" } = {}) {
  if (process.env.NEXT_TRACING_ROOT_MODE === "workspace") {
    console.log("[standalone-assets] Skipping workspace-traced CLI build; CLI packaging handles assets");
    return;
  }

  const buildDir = resolve(projectRoot, distDir);
  const standaloneDir = resolve(buildDir, "standalone");

  if (!existsSync(standaloneDir)) {
    console.log(`[standalone-assets] No standalone build found at ${standaloneDir}`);
    return;
  }

  const staticSource = resolve(buildDir, "static");
  const staticDestination = resolve(standaloneDir, distDir, "static");
  if (existsSync(staticSource)) {
    cpSync(staticSource, staticDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied static assets to ${staticDestination}`);
  }

  const publicSource = resolve(projectRoot, "public");
  const publicDestination = resolve(standaloneDir, "public");
  if (existsSync(publicSource)) {
    cpSync(publicSource, publicDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied public assets to ${publicDestination}`);
  }

  // OpenCode free-lane sidecar is spawned by path from cwd (not traced). Copy only it.
  // ponytail: keeps sidecar + appConfig.cjs resolver; skips test/build scripts. Upgrade: trace entry.
  for (const rel of ["scripts/opencode-free-bridge", "scripts/opencode-transport.mjs", "scripts/appConfig.cjs"]) {
    const src = resolve(projectRoot, rel);
    const dst = resolve(standaloneDir, rel);
    if (existsSync(src)) {
      cpSync(src, dst, { recursive: true, force: true });
      console.log(`[standalone-assets] Copied ${rel}`);
    }
  }

  // Bundled mihomo core (spawned by absolute path, not traced by Next).
  // Keep it in the standalone tree so packaged/self-updating releases work offline.
  const mihomoSrc = resolve(projectRoot, "assets", "bin");
  const mihomoDst = resolve(standaloneDir, "assets", "bin");
  if (existsSync(mihomoSrc)) {
    cpSync(mihomoSrc, mihomoDst, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied assets/bin to ${mihomoDst}`);
  }

  // undici is external + dynamically imported; trace may miss it. Copy only if missing.
  const undiciDst = resolve(standaloneDir, "node_modules", "undici");
  if (!existsSync(undiciDst)) {
    const undiciSrc = resolve(projectRoot, "node_modules", "undici");
    if (existsSync(undiciSrc)) {
      cpSync(undiciSrc, undiciDst, { recursive: true, force: true });
      console.log(`[standalone-assets] Copied undici (missing from trace)`);
    }
  }

  // Without it beside server.js the standalone build serves requests unsanitized.
  const serverWrapperSource = resolve(projectRoot, "custom-server.js");
  const serverWrapperDestination = resolve(standaloneDir, "custom-server.js");
  if (existsSync(serverWrapperSource)) {
    cpSync(serverWrapperSource, serverWrapperDestination, { force: true });
    console.log(`[standalone-assets] Copied custom-server.js to ${serverWrapperDestination}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), "copy-standalone-assets.mjs")) {
  copyStandaloneAssets();
}
