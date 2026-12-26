// Central resource, concurrency, retry, and checkpoint limits for AI planning and generation.

export const MAX_FILES_PER_PLAN_PHASE = 15;
export const MIN_FILES_PER_PLAN_PHASE = 4;
export const MAX_FILES_PER_GENERATION_WAVE = 6;
export const MAX_FILES_PER_BUILD = 80;
export const MAX_FILES_PER_PROJECT = 150;
export const MAX_SUMMARY_CHARS = 6000;

export const ARCH_PLAN_MAX_TOKENS = 8192;
export const PHASE_PLAN_MAX_TOKENS = 16000;
export const FILE_MAX_TOKENS = 64000;

export const PLAN_TIMEOUT_MS = 120_000;
export const FILE_TIMEOUT_MS = 180_000;
export const PLAN_HEARTBEAT_MS = 10_000;
export const MAX_BUILD_WALL_MS = 15 * 60 * 1000;

export const MAX_ATTEMPTS_PER_CALL = 4;
export const MAX_RETRIES_PER_BUILD = 20;
export const MAX_PHASE_SPLITS = 6;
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

export function isPhasedGenerationEnabled(env: { PHASED_GENERATION_ENABLED?: string }): boolean {
	const raw = env.PHASED_GENERATION_ENABLED?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}
