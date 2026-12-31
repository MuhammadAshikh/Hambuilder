// Central resource, concurrency, retry, and checkpoint limits for AI planning and generation.

export const MAX_FILES_PER_PLAN_PHASE = 15;
export const MIN_FILES_PER_PLAN_PHASE = 4;
export const MAX_FILES_PER_GENERATION_WAVE = 4;
export const MAX_CONCURRENT_REPAIRS = 2;
export const MAX_FILES_PER_BUILD = 80;
export const MAX_FILES_PER_PROJECT = 150;
export const MAX_SUMMARY_CHARS = 6000;

export const REQUIREMENTS_GROUP_MAX_TOKENS = 6144;
export const MAX_REQUIREMENTS_GROUP_CHARS = 3000;
export const MIN_REQUIREMENTS_SPLIT_CHARS = 240;
export const MAX_REQUIREMENTS_INITIAL_GROUPS = 8;
export const MAX_REQ_SPLIT_DEPTH = 3;

export const ARCH_PLAN_MAX_TOKENS = 8192;
export const PHASE_PLAN_MAX_TOKENS = 16000;
export const FILE_MAX_TOKENS = 64000;

export const PLAN_TIMEOUT_MS = 120_000;
export const FILE_TIMEOUT_MS = 180_000;
export const PLAN_HEARTBEAT_MS = 10_000;
export const MAX_BUILD_WALL_MS = 15 * 60 * 1000;

export const MAX_ATTEMPTS_PER_CALL = 4;
export const MAX_RETRIES_PER_BUILD = 20;
export const MAX_INVALID_OUTPUT_RECOVERIES_PER_BUILD = 5;
export const MAX_PHASE_SPLITS = 6;
// Reserve split headroom within MAX_PHASE_SPLITS so early stages cannot exhaust downstream recovery.
export const MAX_REQ_CUMULATIVE_SPLITS = MAX_PHASE_SPLITS - 4;
export const MAX_ARCH_CUMULATIVE_SPLITS = MAX_PHASE_SPLITS - 2;
export const MAX_BACKEND_CUMULATIVE_SPLITS = MAX_PHASE_SPLITS - 1;
export const ARCH_DOMAIN_MAX_TOKENS = 12288;
export const MAX_TABLES_PER_BACKEND_GROUP = 4;
export const MAX_ROUTES_PER_BACKEND_GROUP = 8;
export const MAX_ARCH_SPLIT_DEPTH = 3;
export const MAX_BACKEND_SPLIT_DEPTH = 3;
export const MAX_REPAIR_PASSES_PER_BUILD = 8;
export const MAX_REPAIRS_PER_FILE = 2;

export const MAX_BUILD_INPUT_TOKENS = 1_500_000;
export const MAX_BUILD_OUTPUT_TOKENS = 400_000;
export const MAX_ORG_DAILY_AI_TOKENS = 10_000_000;
export const MAX_PROJECT_DAILY_AI_TOKENS = 4_000_000;

export const GENERATION_LOCK_TTL_MS = 90_000;
export const GENERATION_LOCK_RENEW_INTERVAL_MS = 30_000;
export const GENERATION_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;
export const AI_BUDGET_RESERVATION_TTL_MS = 10 * 60 * 1000;
export const MAX_CONCURRENT_SHARED_BUILDS = 3;

export function resolveMaxConcurrentSharedBuilds(env: { MAX_CONCURRENT_SHARED_BUILDS?: string }): number {
	const raw = env.MAX_CONCURRENT_SHARED_BUILDS?.trim();
	if (!raw) return MAX_CONCURRENT_SHARED_BUILDS;
	const parsed = Number(raw);
	if (Number.isFinite(parsed) && parsed >= 1) {
		return Math.min(25, Math.floor(parsed));
	}
	return MAX_CONCURRENT_SHARED_BUILDS;
}

export function parseOptionalDailyTokenLimit(raw: string | undefined, fallback: number): number | null {
	const normalized = raw?.trim().toLowerCase();
	if (!normalized) return fallback;
	if (normalized === "0" || normalized === "off" || normalized === "false" || normalized === "unlimited" || normalized === "none") {
		return null;
	}
	const parsed = Number(normalized);
	if (Number.isFinite(parsed) && parsed > 0) {
		return Math.floor(parsed);
	}
	return fallback;
}

export function resolveDailyTokenLimits(env: {
	ORG_DAILY_AI_TOKENS?: string;
	PROJECT_DAILY_AI_TOKENS?: string;
}): { orgDailyLimit: number | null; projectDailyLimit: number | null } {
	return {
		orgDailyLimit: parseOptionalDailyTokenLimit(env.ORG_DAILY_AI_TOKENS, MAX_ORG_DAILY_AI_TOKENS),
		projectDailyLimit: parseOptionalDailyTokenLimit(env.PROJECT_DAILY_AI_TOKENS, MAX_PROJECT_DAILY_AI_TOKENS),
	};
}

export function isBackgroundDoEnabled(env: {
	BACKGROUND_DO_EXECUTION?: string;
	GENERATION_RUNNER?: unknown;
}): boolean {
	if (!env.GENERATION_RUNNER) return false;
	const raw = env.BACKGROUND_DO_EXECUTION?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

export function isQueueDispatchEnabled(env: {
	QUEUE_DISPATCH_ENABLED?: string;
	BUILD_QUEUE?: unknown;
}): boolean {
	if (!env.BUILD_QUEUE) return false;
	const raw = env.QUEUE_DISPATCH_ENABLED?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

export function isPhasedGenerationEnabled(env: { PHASED_GENERATION_ENABLED?: string }): boolean {
	const raw = env.PHASED_GENERATION_ENABLED?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}
