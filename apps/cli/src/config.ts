import { cpSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ConfigManager } from "@nocoo/base-cli";

export interface FutureConfig {
	apiUrl?: string;
	loginUrl?: string;
	token?: string;
	email?: string;
	[k: string]: unknown;
}

/**
 * Two domains are intentionally separate:
 *   - loginUrl: CF-Access-protected origin that mints CLI tokens via the
 *     browser loopback flow (/api/auth/cli). Required for `future login`.
 *   - apiUrl: data-plane origin that accepts Bearer tokens. Used for
 *     every other command.
 */
export const DEFAULT_API_URL = "https://surety-api.hexly.ai";
export const DEFAULT_LOGIN_URL = "https://surety.hexly.ai";

export function getConfigDir(): string {
	const current = join(homedir(), ".config", "future");
	const legacy = join(homedir(), ".config", "surety");
	if (!existsSync(current) && existsSync(legacy)) {
		try {
			cpSync(legacy, current, { recursive: true });
		} catch {
			// Fall back to the fresh directory when the legacy copy fails.
		}
	}
	return current;
}

export function isDevMode(env: NodeJS.ProcessEnv = process.env): boolean {
	const flag = env.FUTURE_CLI_DEV ?? env.SURETY_CLI_DEV;
	return flag === "1" || flag === "true";
}

export function createConfig(env: NodeJS.ProcessEnv = process.env): ConfigManager<FutureConfig> {
	return new ConfigManager<FutureConfig>(getConfigDir(), isDevMode(env));
}

export function resolveApiUrl(
	config: ConfigManager<FutureConfig>,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return env.FUTURE_API_URL ?? env.SURETY_API_URL ?? config.get("apiUrl") ?? DEFAULT_API_URL;
}

export function resolveLoginUrl(
	config: ConfigManager<FutureConfig>,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return (
		env.FUTURE_LOGIN_URL ?? env.SURETY_LOGIN_URL ?? config.get("loginUrl") ?? DEFAULT_LOGIN_URL
	);
}

export function resolveToken(
	config: ConfigManager<FutureConfig>,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return env.FUTURE_API_TOKEN ?? env.SURETY_API_TOKEN ?? config.get("token");
}
