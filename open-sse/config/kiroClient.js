/**
 * Client fingerprint Kiro's Amazon surfaces (q.*, codewhisperer.*) accept.
 *
 * They parse `KiroIDE-<version>` out of the User-Agent and answer older
 * versions with 400 "This version of Kiro is no longer supported" before the
 * body is validated. The floor moves every few months; KIRO_IDE_VERSION bumps
 * it without a rebuild. Leaf module on purpose: the registry reaches client
 * bundles and kiroConstants.js drags the translator with it.
 */

// Kiro IDE 1.4.154 is the current desktop release (kiro.dev changelog).
export const KIRO_IDE_VERSION = process.env.KIRO_IDE_VERSION || "1.4.154";
export const KIRO_SDK_VERSION = "1.0.0";
export const KIRO_AGENT_OS = "windows";
export const KIRO_AGENT_OS_VERSION = "10.0.26200";
export const KIRO_NODE_VERSION = "22.21.1";

// The IDE uses a different AWS SDK client per API: the streaming client for
// generateAssistantResponse, the runtime client for ListAvailableModels,
// ListAvailableProfiles and GetUsageLimits. Each one names itself in the User-Agent.
export const KIRO_SDK_CLIENTS = {
  streaming: { api: "codewhispererstreaming", metrics: "E" },
  runtime: { api: "codewhispererruntime", metrics: "N,E" },
};

export const KIRO_CLIENT_HEADERS = {
  "User-Agent": `AWS-SDK-JS/3.0.0 KiroIDE-${KIRO_IDE_VERSION}`,
  "X-Amz-User-Agent": `aws-sdk-js/3.0.0 KiroIDE-${KIRO_IDE_VERSION}`,
};
