import {
	type AiFailureReason,
	type BuildRecord,
	type GenerationActivity,
	type GenerationProgressEvent,
	type GenerationStage,
	type ProjectVersion,
	type StackSelection,
	importSpecifiersOf,
	isSourceFilePath,
	sanitizeUserFacingText,
} from "@hambuilder/shared-types";
import {
	type AiCallReserveHook,
	AiGenerationError,
	type DatabaseDialect,
	generateStructuredAppChanges,
	selectDesignDirection,
	type GenerationMode,
	type ImageInput,
} from "./anthropic";
import {
	buildCompletedSummary,
	createBuildRecorder,
	revisionMessage,
	selectStoredBuildImages,
} from "./build-record";
import {
	acquireGenerationLock,
	assertCumulativeAiBudgets,
	assertGenerationLockActive,
	CheckpointIncompatibleError,
	cleanupExpiredGenerationCheckpoints,
	createGenerationLockLease,
	createGenerationRun,
	DAILY_QUOTA_COOLDOWN_MS,
	GenerationCancelledError,
	GenerationConflictError,
	getGenerationRun,
	getGenerationRunTiming,
	inferStageFromRun,
	isDailyQuotaBudgetError,
	loadGenerationRequest,
	type PersistedGenerationRequest,
	releaseGenerationLock,
	StaleGenerationExecutionError,
	toGenerationRunSummary,
	updateGenerationRunState,
} from "./checkpoint-store";
import { createD1RunStore, type RunCheckpointStore } from "./run-store";
import {
	declaredPackageNames,
	findBackendIntegrationProblems,
	findCssAnimationProblems,
	findImportProblems,
	findMissingJsxPropProblems,
	findMissingReactNamespaceProblems,
	findNestedShellProblems,
	findSqlMigrationProblems,
	findSyntaxErrors,
	formatMigrationSchemasSummary,
	formatTypeScriptContractSummary,
	prioritizeRepairTargets,
	trimDiagnosticMessages,
} from "./code-validation";
import {
	classifyFailure,
	findUnrenderedComponents,
	generateFile,
	placeholderProblems,
	planApp,
	syncGeneratedDependencies,
	toPublicError,
	wireUnrenderedComponents,
	writeFile,
	type AppPlan,
	type GenerationInput,
} from "./file-generation";
import {
	MAX_ARCH_CUMULATIVE_SPLITS,
	MAX_BACKEND_CUMULATIVE_SPLITS,
	MAX_CONCURRENT_REPAIRS,
	MAX_FILES_PER_BUILD,
	MAX_FILES_PER_GENERATION_WAVE,
	MAX_FILES_PER_PROJECT,
	MAX_PHASE_SPLITS,
	MAX_REPAIRS_PER_FILE,
	MAX_REPAIR_PASSES_PER_BUILD,
	MAX_REQ_CUMULATIVE_SPLITS,
	GENERATION_LOCK_TTL_MS,
	isPhasedGenerationEnabled,
} from "./limits";
import {
	classifyPromptComplexity,
	extractRequirementsRecord,
	planArchitecture,
	planBackendFiles,
	planFileGroupAdaptive,
	resolvePlannedFileCycles,
	resolvePlannedImport,
	scopedPlanForFile,
	toDetailedPlanFromLegacy,
	validateAndOrderPlan,
	type ArchitecturePlan,
	type DetailedPlannedFile,
	type PlannerCallContext,
	type RequirementsManifest,
	type RequirementsRecord,
} from "./planner";
import { createRecoveryCoordinator, type PersistentRecoveryState } from "./structured-output";
import type { MetadataLookup } from "../build/dependency-sync";
import { recordAuditLog, recordUsage } from "../security/audit";
import {
	enforceAuthContracts,
	FULLSTACK_AUTH_CONTRACTS,
	FULLSTACK_PROTECTED_PATHS,
	hasFrontendOnlyOptOut,
	isFullstackTemplateId,
	protectedPathsForTemplate,
	selectStackForPrompt,
	STARTER_TEMPLATES,
	templateShellPaths,
	type StarterTemplateId,
} from "../templates/registry";
import { and, eq } from "drizzle-orm";
import { generationRun, projectGenerationLock } from "../db/schema";
import { commitRevision, getCurrentHead, getFileContent, getVersionFiles } from "../vcs/service";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export type OrchestratorCallbacks = {
	onRun?: (runId: string) => void;
	onStage?: (event: GenerationProgressEvent) => void;
	onFile?: (path: string, action: "edit" | "create") => void;
	onActivity?: (activity: GenerationActivity) => void;
};

export type OrchestratedBuildResult = {
	runId: string;
	stack: StackSelection;
	version: ProjectVersion;
	summary: string;
};

type OrderedPlanArtifact = {
	summary: string;
	files: DetailedPlannedFile[];
	waves: DetailedPlannedFile[][];
};

function mergeRequirementsIntoStack(
	base: StackSelection,
	req: RequirementsRecord,
	requestedTemplate: StarterTemplateId | "auto",
	prompt?: string,
): StackSelection {
	if (requestedTemplate !== "auto") return base;
	if (prompt && hasFrontendOnlyOptOut(prompt)) {
		return {
			...base,
			templateId: "react-vite-tailwind",
			frontend: true,
			backend: false,
			database: "none",
			auth: false,
			storage: "none",
			optionalServices: [],
		};
	}
	const needsAuth = base.auth || req.authRequired;
	const needsDb = base.database !== "none" || req.dataEntities.length > 0 || needsAuth;
	const needsStorage = base.storage === "r2" || req.storageRequired;
	const fallbackFullstack: StarterTemplateId =
		base.database === "hyperdrive-postgres" ? "fullstack-postgres" : "fullstack-cloudflare";
	const templateId: StarterTemplateId =
		isFullstackTemplateId(base.templateId)
			? base.templateId
			: base.templateId === "hono-api" && !req.visualRequirements.length && !req.features.length
				? "hono-api"
				: needsAuth || needsDb || needsStorage
					? fallbackFullstack
					: base.templateId;
	return {
		...base,
		templateId,
		frontend: templateId !== "hono-api",
		backend: templateId !== "react-vite-tailwind",
		database:
			base.database !== "none"
				? base.database
				: needsDb
					? templateId === "fullstack-postgres"
						? "hyperdrive-postgres"
						: "d1"
					: "none",
		auth: isFullstackTemplateId(templateId) ? needsAuth : base.auth,
		storage: needsStorage ? "r2" : "none",
	};
}

/**
 * Preserves an existing fullstack or API-only project's template across narrow follow-up prompts
 * that do not repeat auth/database keywords.
 */
export function preserveExistingProjectStack(
	prompt: string,
	requestedTemplate: StarterTemplateId | "auto",
	existingPaths: string[] | null,
	cloudTier: "normal" | "pro" = "normal",
): StackSelection {
	const base = selectStackForPrompt(prompt, requestedTemplate, cloudTier);
	if (requestedTemplate !== "auto" || !existingPaths || existingPaths.length === 0) {
		return base;
	}
	const isExistingFullstack =
		existingPaths.includes("src/worker.ts") ||
		existingPaths.includes("src/auth/AuthGate.tsx") ||
		existingPaths.some((p) => p.startsWith("src/server/") || p.startsWith("migrations/"));
	if (isExistingFullstack) {
		const usePostgres = cloudTier === "pro" || existingPaths.includes("src/server/pg.ts");
		return {
			...base,
			templateId: usePostgres ? "fullstack-postgres" : "fullstack-cloudflare",
			frontend: true,
			backend: true,
			database: usePostgres ? "hyperdrive-postgres" : base.database !== "none" ? base.database : "d1",
			auth:
				base.auth ||
				existingPaths.includes("src/server/auth.ts") ||
				existingPaths.includes("src/auth/AuthGate.tsx"),
			storage: base.storage !== "none" ? base.storage : "r2",
		};
	}
	const isExistingApiOnly = existingPaths.includes("src/index.ts") && !existingPaths.includes("index.html");
	if (isExistingApiOnly) {
		return {
			...base,
			templateId: "hono-api",
			frontend: false,
			backend: true,
			database: base.database !== "none" ? base.database : "d1",
		};
	}
	return base;
}

function buildAuthNote(stack: StackSelection): string {
	if (!isFullstackTemplateId(stack.templateId)) return "";
	return stack.auth
		? "Keep email and password sign-in working in this version: the sign-in screen, the /api/auth routes and the users and sessions tables."
		: "The user asked for no login. Remove the sign-in gate and the /api/auth routes from src/worker.ts and src/App.tsx, and keep the other features.";
}

export type PreparedGeneration = {
	run: NonNullable<Awaited<ReturnType<typeof getGenerationRun>>>;
	request: PersistedGenerationRequest;
	phasedEnabled: boolean;
	orgDailyLimit?: number | null;
	projectDailyLimit?: number | null;
};

export async function prepareOrchestratedGeneration(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		userId: string;
		prompt: string;
		approvedPlan?: string;
		requestedTemplate: StarterTemplateId | "auto";
		cloudTier?: "normal" | "pro";
		images?: ImageInput[];
		imagePreviews?: ImageInput[];
		phasedGenerationEnabled?: string;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		initialStatus?: "running" | "queued";
	},
): Promise<PreparedGeneration> {
	await cleanupExpiredGenerationCheckpoints(db, bucket, { orgId: input.orgId, projectId: input.projectId });
	const [activeLock] = await db
		.select({ runId: projectGenerationLock.runId, lockedUntil: projectGenerationLock.lockedUntil })
		.from(projectGenerationLock)
		.where(eq(projectGenerationLock.projectId, input.projectId))
		.limit(1);
	if (activeLock && activeLock.lockedUntil.getTime() > Date.now()) {
		throw new GenerationConflictError(
			"A build is already running for this project. Wait for it to finish or stop it first.",
			activeLock.runId,
		);
	}
	const [queuedRun] = await db
		.select({ id: generationRun.id })
		.from(generationRun)
		.where(and(eq(generationRun.projectId, input.projectId), eq(generationRun.status, "queued")))
		.limit(1);
	if (queuedRun) {
		throw new GenerationConflictError(
			"A build is already queued for this project. Wait for it to start or cancel it first.",
			queuedRun.id,
		);
	}
	await assertCumulativeAiBudgets(db, {
		organizationId: input.orgId,
		projectId: input.projectId,
		orgDailyLimit: input.orgDailyLimit,
		projectDailyLimit: input.projectDailyLimit,
	});

	const combinedPrompt = input.approvedPlan
		? `${input.prompt}\n\nApproved plan (follow it closely):\n${input.approvedPlan}`
		: input.prompt;
	const cloudTier: "normal" | "pro" = input.cloudTier === "pro" ? "pro" : "normal";
	const head = await getCurrentHead(db, input.projectId);
	const baseVersionId = head?.currentVersionId ?? null;
	const basePaths = baseVersionId
		? (await getVersionFiles(db, input.projectId, baseVersionId)).map((f) => f.path)
		: null;
	const stack = preserveExistingProjectStack(combinedPrompt, input.requestedTemplate, basePaths, cloudTier);
	const template = STARTER_TEMPLATES[stack.templateId];
	const existingPaths = basePaths ?? template.files.map((f) => f.path);

	const mode: GenerationMode = stack.templateId === "react-vite-tailwind" ? "frontend" : "fullstack";
	const complexity = classifyPromptComplexity({
		prompt: combinedPrompt,
		mode,
		existingPaths,
		images: input.images,
		approvedPlan: input.approvedPlan,
	});
	const phasedEnabled = isPhasedGenerationEnabled({ PHASED_GENERATION_ENABLED: input.phasedGenerationEnabled });
	const runId = crypto.randomUUID();
	const request: PersistedGenerationRequest = {
		prompt: input.prompt,
		approvedPlan: input.approvedPlan,
		images: input.images,
		imagePreviews: input.imagePreviews,
		requestedTemplate: input.requestedTemplate,
		cloudTier,
	};

	const run = await createGenerationRun(db, bucket, {
		runId,
		orgId: input.orgId,
		projectId: input.projectId,
		userId: input.userId,
		baseVersionId,
		mode,
		complexity,
		templateId: stack.templateId,
		config: { phasedEnabled, stack },
		request,
		initialStatus: input.initialStatus ?? "running",
	});

	return {
		run,
		request,
		phasedEnabled,
		orgDailyLimit: input.orgDailyLimit,
		projectDailyLimit: input.projectDailyLimit,
	};
}

export async function prepareResumeOrchestratedGeneration(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		runId: string;
		phasedGenerationEnabled?: string;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		initialStatus?: "running" | "queued";
	},
): Promise<PreparedGeneration> {
	const existingRun = await getGenerationRun(db, input.projectId, input.runId);
	if (!existingRun) {
		throw new CheckpointIncompatibleError("Build checkpoint not found.");
	}
	if (existingRun.status === "completed") {
		throw new CheckpointIncompatibleError("This build has already completed.");
	}
	if (existingRun.status === "queued") {
		throw new GenerationConflictError("This build is already queued to run.", existingRun.id);
	}
	if (existingRun.expiresAt.getTime() <= Date.now()) {
		throw new CheckpointIncompatibleError("This build checkpoint has expired. Start a new build.");
	}
	const head = await getCurrentHead(db, input.projectId);
	const currentHeadId = head?.currentVersionId ?? null;
	if (existingRun.baseVersionId !== currentHeadId) {
		throw new CheckpointIncompatibleError(
			"The project changed after this checkpoint was created. Start a new build from the current version.",
		);
	}
	const existingTiming = getGenerationRunTiming(existingRun);
	if (existingTiming.resumeAfterAt && Date.now() < existingTiming.resumeAfterAt) {
		throw new AiGenerationError(
			"Daily AI token limit reached. Resume will be available after 24 hrs.",
			"budget_exceeded",
		);
	}

	await assertCumulativeAiBudgets(db, {
		organizationId: input.orgId,
		projectId: input.projectId,
		runId: existingRun.id,
		orgDailyLimit: input.orgDailyLimit,
		projectDailyLimit: input.projectDailyLimit,
	});

	const request = await loadGenerationRequest(bucket, existingRun);
	if ((input.initialStatus ?? "running") === "queued") {
		await updateGenerationRunState(db, {
			projectId: input.projectId,
			runId: existingRun.id,
			status: "queued",
			resumeAfterAt: null,
			failureReason: null,
			failedPhase: null,
			errorMessage: null,
		});
	}

	const parsedConfig = (() => {
		try {
			return JSON.parse(existingRun.configJson) as { phasedEnabled?: boolean };
		} catch {
			return {};
		}
	})();
	const phasedEnabled =
		parsedConfig.phasedEnabled ??
		isPhasedGenerationEnabled({ PHASED_GENERATION_ENABLED: input.phasedGenerationEnabled });
	const refreshedRun = (await getGenerationRun(db, input.projectId, existingRun.id)) ?? existingRun;

	return {
		run: refreshedRun,
		request,
		phasedEnabled,
		orgDailyLimit: input.orgDailyLimit,
		projectDailyLimit: input.projectDailyLimit,
	};
}

export async function executePreparedGeneration(
	db: Database,
	bucket: R2Bucket,
	prepared: PreparedGeneration,
	options: {
		apiKey: string;
		userId: string;
		lookupPackage?: MetadataLookup;
		ipAddress?: string;
		signal?: AbortSignal;
		callbacks?: OrchestratorCallbacks;
		lockTtlMs?: number;
		lockRenewIntervalMs?: number;
		resumed?: boolean;
		createStore?: (ctx: {
			run: NonNullable<Awaited<ReturnType<typeof getGenerationRun>>>;
			fencingToken: number;
		}) => RunCheckpointStore;
	},
): Promise<OrchestratedBuildResult> {
	const current = await getGenerationRun(db, prepared.run.projectId, prepared.run.id);
	if (!current) {
		throw new CheckpointIncompatibleError("Build checkpoint not found.");
	}
	if (current.status === "cancelled" && prepared.run.status !== "cancelled") {
		throw new GenerationCancelledError();
	}
	if (current.status === "completed") {
		throw new CheckpointIncompatibleError("This build has already completed.");
	}

	const { fencingToken } = await acquireGenerationLock(db, {
		projectId: current.projectId,
		runId: current.id,
		userId: options.userId,
		ttlMs: options.lockTtlMs ?? GENERATION_LOCK_TTL_MS,
	});

	if (options.resumed || current.status !== "running") {
		await updateGenerationRunState(db, {
			projectId: current.projectId,
			runId: current.id,
			fencingToken,
			status: "running",
			resumed: true,
			resumeAfterAt: null,
			failureReason: null,
			failedPhase: null,
			errorMessage: null,
		});
	}

	const refreshedRun = (await getGenerationRun(db, current.projectId, current.id)) ?? current;
	options.callbacks?.onRun?.(refreshedRun.id);
	const store =
		options.createStore?.({ run: refreshedRun, fencingToken }) ??
		createD1RunStore(db, bucket, {
			run: refreshedRun,
			fencingToken,
			orgDailyLimit: prepared.orgDailyLimit,
			projectDailyLimit: prepared.projectDailyLimit,
		});
	return executeGenerationRun(db, bucket, {
		apiKey: options.apiKey,
		run: refreshedRun,
		request: prepared.request,
		fencingToken,
		phasedEnabled: prepared.phasedEnabled,
		orgDailyLimit: prepared.orgDailyLimit,
		projectDailyLimit: prepared.projectDailyLimit,
		store,
		lookupPackage: options.lookupPackage,
		ipAddress: options.ipAddress,
		signal: options.signal,
		callbacks: options.callbacks,
		lockTtlMs: options.lockTtlMs,
		lockRenewIntervalMs: options.lockRenewIntervalMs,
	});
}

export async function startOrchestratedGeneration(
	db: Database,
	bucket: R2Bucket,
	input: {
		apiKey: string;
		orgId: string;
		projectId: string;
		userId: string;
		prompt: string;
		approvedPlan?: string;
		requestedTemplate: StarterTemplateId | "auto";
		cloudTier?: "normal" | "pro";
		images?: ImageInput[];
		imagePreviews?: ImageInput[];
		phasedGenerationEnabled?: string;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		lookupPackage?: MetadataLookup;
		ipAddress?: string;
		signal?: AbortSignal;
		callbacks?: OrchestratorCallbacks;
		lockTtlMs?: number;
		lockRenewIntervalMs?: number;
	},
): Promise<OrchestratedBuildResult> {
	const prepared = await prepareOrchestratedGeneration(db, bucket, input);
	return executePreparedGeneration(db, bucket, prepared, {
		apiKey: input.apiKey,
		userId: input.userId,
		lookupPackage: input.lookupPackage,
		ipAddress: input.ipAddress,
		signal: input.signal,
		callbacks: input.callbacks,
		lockTtlMs: input.lockTtlMs,
		lockRenewIntervalMs: input.lockRenewIntervalMs,
		resumed: false,
	});
}

export async function resumeOrchestratedGeneration(
	db: Database,
	bucket: R2Bucket,
	input: {
		apiKey: string;
		orgId: string;
		projectId: string;
		userId: string;
		runId: string;
		phasedGenerationEnabled?: string;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		lookupPackage?: MetadataLookup;
		ipAddress?: string;
		signal?: AbortSignal;
		callbacks?: OrchestratorCallbacks;
		lockTtlMs?: number;
		lockRenewIntervalMs?: number;
	},
): Promise<OrchestratedBuildResult> {
	const prepared = await prepareResumeOrchestratedGeneration(db, bucket, input);
	return executePreparedGeneration(db, bucket, prepared, {
		apiKey: input.apiKey,
		userId: input.userId,
		lookupPackage: input.lookupPackage,
		ipAddress: input.ipAddress,
		signal: input.signal,
		callbacks: input.callbacks,
		lockTtlMs: input.lockTtlMs,
		lockRenewIntervalMs: input.lockRenewIntervalMs,
		resumed: true,
	});
}

async function executeGenerationRun(
	db: Database,
	bucket: R2Bucket,
	input: {
		apiKey: string;
		run: NonNullable<Awaited<ReturnType<typeof getGenerationRun>>>;
		request: PersistedGenerationRequest;
		fencingToken: number;
		phasedEnabled: boolean;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		store: RunCheckpointStore;
		lookupPackage?: MetadataLookup;
		ipAddress?: string;
		signal?: AbortSignal;
		callbacks?: OrchestratorCallbacks;
		lockTtlMs?: number;
		lockRenewIntervalMs?: number;
	},
): Promise<OrchestratedBuildResult> {
	const { run, request, fencingToken, callbacks, store } = input;
	const timing = getGenerationRunTiming(run, Date.now());
	const priorActiveMs = timing.accumulatedActiveMs;
	const runPausedMs = timing.pausedMs;
	const runStartedAt = timing.activeSegmentStartedAt ?? Date.now();
	const stageDurations: Record<string, number> = { ...timing.stageDurationsMs };
	let activeStage: GenerationStage | null =
		run.currentStage !== "failed" && run.currentStage !== "cancelled" && run.currentStage !== "completed"
			? (run.currentStage as GenerationStage)
			: null;
	let stageStartedAt = timing.activeStageStartedAt ?? Date.now();
	let activePhaseKey = run.failedPhase || "requirements";
	let lastCompletedStage: GenerationStage | null = timing.lastCompletedStage;

	const snapshotStageDurations = (nowMs = Date.now()): Record<string, number> => {
		const out = { ...stageDurations };
		if (activeStage && activeStage !== "completed" && activeStage !== "failed" && activeStage !== "cancelled") {
			out[activeStage] = (out[activeStage] ?? 0) + Math.max(0, nowMs - stageStartedAt);
		}
		return out;
	};

	const lease = createGenerationLockLease(db, {
		projectId: run.projectId,
		runId: run.id,
		userId: run.userId,
		fencingToken,
		ttlMs: input.lockTtlMs,
		renewIntervalMs: input.lockRenewIntervalMs,
		parentSignal: input.signal,
	});

	const parsedConfig = (() => {
		try {
			return JSON.parse(run.configJson) as { stack?: StackSelection };
		} catch {
			return {};
		}
	})();

	const combinedPrompt = request.approvedPlan
		? `${request.prompt}\n\nApproved plan (follow it closely):\n${request.approvedPlan}`
		: request.prompt;
	let stack =
		parsedConfig.stack ??
		selectStackForPrompt(combinedPrompt, request.requestedTemplate, request.cloudTier ?? "normal");
	const build = createBuildRecorder(
		request.prompt,
		selectStoredBuildImages(request.images, request.imagePreviews),
	);

	const emitStage = async (stage: GenerationStage, detail?: Omit<GenerationProgressEvent, "stage">) => {
		const nowMs = Date.now();
		if (stage !== activeStage) {
			if (activeStage && activeStage !== "completed" && activeStage !== "failed" && activeStage !== "cancelled") {
				stageDurations[activeStage] = (stageDurations[activeStage] ?? 0) + Math.max(0, nowMs - stageStartedAt);
				lastCompletedStage = activeStage;
			}
			stageStartedAt = nowMs;
		}
		activeStage = stage;
		if (stage === "completed") {
			lastCompletedStage = "completed";
		}
		await lease.renewIfNeeded();
		await store.updateRunState({
			currentStage: stage,
			lastCompletedStage,
		});
		callbacks?.onStage?.({
			stage,
			phaseStatus: detail?.phaseStatus ?? "started",
			stageStartedAt,
			runStartedAt,
			priorActiveMs,
			pausedDurationMs: runPausedMs,
			lastCompletedStage,
			stageDurationsMs: { ...stageDurations },
			...detail,
		});
	};

	const emitActivity = (activity: GenerationActivity) => {
		const stamped = activity.timestamp ? activity : { ...activity, timestamp: Date.now(), stage: activity.stage ?? activeStage ?? undefined };
		build.activity(stamped);
		callbacks?.onActivity?.(stamped);
	};

	const beforeAiCall = async () => {
		if (lease.signal.aborted) throw lease.getLostError() ?? new GenerationCancelledError();
		await store.assertLockActive();
		await store.assertBudgets();
	};

	// Atomic per-call reservation: serializes token & retry budgets inside DO SQLite or D1.
	const reserveCall: AiCallReserveHook = async (info) => {
		if (lease.signal.aborted) throw lease.getLostError() ?? new GenerationCancelledError();
		await store.assertLockActive();
		const reservation = await store.reserveCallBudget({
			reserveInputTokens: info.estimatedInputTokens,
			reserveOutputTokens: Math.min(info.maxOutputTokens, 3_500),
			isRetry: info.isRetry,
		});
		return async (outcome) => {
			await store.settleCallBudget(reservation, {
				inputTokens: outcome.inputTokens,
				outputTokens: outcome.outputTokens,
				usageSource: outcome.usageSource,
				estimatedInputTokens: outcome.estimatedInputTokens,
				consumedRetry: outcome.consumedRetry,
				label: outcome.label ?? activePhaseKey,
			});
		};
	};

	const onUsage = async (usage: { inputTokens: number; outputTokens: number }) => {
		await store.recordUsageAndRetries({
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			label: activePhaseKey,
		});
	};

	const onRetryAttempt = async () => {
		await store.recordUsageAndRetries({
			inputTokens: 0,
			outputTokens: 0,
			retryCountDelta: 1,
		});
	};

	try {
		const initialTemplate = STARTER_TEMPLATES[stack.templateId];
		const basePaths = run.baseVersionId
			? (await getVersionFiles(db, run.projectId, run.baseVersionId)).map((f) => f.path)
			: initialTemplate.files.map((f) => f.path);
		const switchingTemplate =
			run.baseVersionId !== null && templateShellPaths(stack.templateId).some((path) => !basePaths.includes(path));
		const existingPaths = switchingTemplate
			? [...new Set([...basePaths, ...initialTemplate.files.map((f) => f.path)])]
			: basePaths;

		const readExisting = async (path: string): Promise<string | null> => {
			if (!run.baseVersionId || (switchingTemplate && initialTemplate.files.some((file) => file.path === path))) {
				return initialTemplate.files.find((file) => file.path === path)?.content ?? null;
			}
			try {
				return (await getFileContent(db, bucket, run.projectId, run.baseVersionId, path)).content;
			} catch {
				return null;
			}
		};

		// Fast path for genuinely simple apps: keeps small tools responsive without multi-step planning overhead.
		if (run.complexity === "simple" && !request.approvedPlan) {
			await emitStage("planning_files", {
				waitingOnModel: false,
				requestLabel: "Preparing single-pass generation",
			});
			const authNote = buildAuthNote(stack);
			const protectedPaths = protectedPathsForTemplate(stack.templateId, stack.auth);
			const databaseDialect: DatabaseDialect = stack.database === "hyperdrive-postgres" ? "hyperdrive-postgres" : "d1";
			const genInput: GenerationInput = {
				prompt: authNote ? `${combinedPrompt}\n\n${authNote}` : combinedPrompt,
				templateName: initialTemplate.name,
				existingPaths,
				protectedPaths,
				mode: run.mode,
				databaseDialect,
				designDirection: selectDesignDirection(combinedPrompt) || undefined,
				images: request.images,
				lookupPackage: input.lookupPackage,
				readExisting,
				signal: lease.signal,
				onFile: (path, action) => {
					build.file(path, action);
					callbacks?.onFile?.(path, action);
				},
				onActivity: emitActivity,
				beforeCall: beforeAiCall,
				onUsage,
				onRetryAttempt,
				reserveCall,
			};

			activePhaseKey = "generating_files";
			await emitStage("generating_files", {
				waitingOnModel: true,
				requestLabel: "Generating application files",
			});
			const simpleChanges = await generateStructuredAppChanges(input.apiKey, {
				prompt: genInput.prompt,
				templateName: genInput.templateName,
				existingPaths: genInput.existingPaths,
				mode: genInput.mode,
				images: genInput.images,
				signal: genInput.signal,
				onFile: genInput.onFile,
				beforeCall: beforeAiCall,
				onUsage,
				reserveCall,
			});
			const filteredUpserts = simpleChanges.upsertFiles.filter((f) => !protectedPaths.includes(f.path));
			if (filteredUpserts.length > MAX_FILES_PER_BUILD) {
				throw new AiGenerationError(
					`Build produced ${filteredUpserts.length} files, exceeding the ${MAX_FILES_PER_BUILD}-file per-build limit.`,
					"validation_failed",
				);
			}
			const deleteSet = new Set(simpleChanges.deletePaths.filter((p) => !protectedPaths.includes(p)));
			const projectedTotal = new Set([
				...existingPaths.filter((p) => !deleteSet.has(p)),
				...filteredUpserts.map((f) => f.path),
			]).size;
			if (projectedTotal > MAX_FILES_PER_PROJECT) {
				throw new AiGenerationError(
					`Project would reach ${projectedTotal} files, exceeding the ${MAX_FILES_PER_PROJECT}-file project limit.`,
					"validation_failed",
				);
			}

			return await finalizeAndCommit(db, bucket, {
				run,
				fencingToken,
				store,
				stack,
				template: initialTemplate,
				existingPaths,
				previousPaths: basePaths,
				switchingTemplate,
				protectedPaths,
				summary: simpleChanges.summary,
				generatedFiles: filteredUpserts,
				deletePaths: simpleChanges.deletePaths,
				build,
				readExisting,
				lookupPackage: input.lookupPackage,
				apiKey: input.apiKey,
				genInput,
				signal: lease.signal,
				ipAddress: input.ipAddress,
				emitStage,
				emitActivity,
				callbacks: input.callbacks,
				orgDailyLimit: input.orgDailyLimit,
				projectDailyLimit: input.projectDailyLimit,
				renewIfNeeded: lease.renewIfNeeded,
				setActivePhaseKey: (phase) => {
					activePhaseKey = phase;
				},
				skipRepairAi: true,
			});
		}

		// Legacy single-planner path when phased feature flag is explicitly turned off.
		// Never silently downgrades complex apps to single-pass generation.
		if (!input.phasedEnabled) {
			activePhaseKey = "legacy_plan";
			await emitStage("planning_files", {
				waitingOnModel: true,
				requestLabel: "Planning application files",
			});
			const protectedPaths = protectedPathsForTemplate(stack.templateId, stack.auth);
			const authNote = buildAuthNote(stack);
			const databaseDialect: DatabaseDialect = stack.database === "hyperdrive-postgres" ? "hyperdrive-postgres" : "d1";
			const genInput: GenerationInput = {
				prompt: authNote ? `${combinedPrompt}\n\n${authNote}` : combinedPrompt,
				templateName: initialTemplate.name,
				existingPaths,
				protectedPaths,
				mode: run.mode,
				databaseDialect,
				designDirection: selectDesignDirection(combinedPrompt) || undefined,
				images: request.images,
				lookupPackage: input.lookupPackage,
				readExisting,
				signal: lease.signal,
				onFile: (path, action) => {
					build.file(path, action);
					callbacks?.onFile?.(path, action);
				},
				onActivity: emitActivity,
				beforeCall: beforeAiCall,
				onUsage,
				onRetryAttempt,
				reserveCall,
			};

			let ordered = await store.loadPhase<OrderedPlanArtifact>("ordered_plan");
			if (!ordered) {
				const rawPlan = await planApp(input.apiKey, genInput);
				ordered = toDetailedPlanFromLegacy(rawPlan, existingPaths, protectedPaths);
				await store.savePhase({
					phaseKey: "ordered_plan",
					phaseOrder: 1,
					status: "completed",
					artifact: ordered,
				});
				await store.registerFiles(ordered.files.map((f) => ({ path: f.path, wave: f.wave, action: f.action })));
			}

			return await runWavesAndCommit(db, bucket, {
				apiKey: input.apiKey,
				run,
				fencingToken,
				store,
				stack,
				ordered,
				existingPaths,
				previousPaths: basePaths,
				switchingTemplate,
				protectedPaths,
				genInput,
				build,
				signal: lease.signal,
				ipAddress: input.ipAddress,
				emitStage,
				emitActivity,
				callbacks,
				orgDailyLimit: input.orgDailyLimit,
				projectDailyLimit: input.projectDailyLimit,
				renewIfNeeded: lease.renewIfNeeded,
				setActivePhaseKey: (phase) => {
					activePhaseKey = phase;
				},
			});
		}

		// Phased planning pipeline: Requirements -> Architecture -> Backend -> Adaptive File Groups.
		activePhaseKey = "requirements";
		const initialCtx: PlannerCallContext = {
			prompt: combinedPrompt,
			templateId: stack.templateId,
			templateName: initialTemplate.name,
			databaseDialect: stack.database === "hyperdrive-postgres" ? "hyperdrive-postgres" : "d1",
			mode: run.mode,
			existingPaths,
			protectedPaths: protectedPathsForTemplate(stack.templateId, stack.auth),
			images: request.images,
			signal: lease.signal,
			onActivity: emitActivity,
			beforeCall: beforeAiCall,
			onUsage,
			onRetryAttempt,
			reserveCall,
		};

		const loadPhaseArtifact = async <T>(phaseKey: string) => store.loadPhase<T>(phaseKey);
		const savePhaseArtifact = async (phase: {
			phaseKey: string;
			phaseOrder: number;
			status: "completed" | "split";
			artifact?: unknown;
		}) => {
			await lease.renewIfNeeded();
			await store.savePhase(phase);
		};
		const consumeStageSplitBudget = (runSplitLimit: number) => async () => {
			await store.assertBudgets({ runSplitLimit });
			await store.updateRunState({ splitCountDelta: 1 });
		};

		const savedRecoveryState = await loadPhaseArtifact<PersistentRecoveryState>("recovery_state");
		const legacyReqManifest = savedRecoveryState
			? null
			: await loadPhaseArtifact<RequirementsManifest>("req_manifest");
		const recoveryCoordinator = createRecoveryCoordinator(
			savedRecoveryState ??
				(legacyReqManifest
					? {
							invalidRecoveriesUsed: legacyReqManifest.invalidRecoveriesUsed ?? 0,
							retriedPhaseKeys: (legacyReqManifest.retriedGroupKeys ?? []).map((k) =>
								k.includes(":") ? k : `req:${k}`,
							),
						}
					: undefined),
			async (state) => {
				await savePhaseArtifact({
					phaseKey: "recovery_state",
					phaseOrder: 0,
					status: "completed",
					artifact: state,
				});
			},
		);

		let requirements = await store.loadPhase<RequirementsRecord>("requirements");
		if (!requirements) {
			await emitStage("analyzing_requirements", {
				waitingOnModel: true,
				requestLabel: "Analyzing user requirements",
			});
			emitActivity({ kind: "plan", message: "Analyzing user requirements and preserving constraints." });
			requirements = await extractRequirementsRecord(input.apiKey, initialCtx, {
				complexity: run.complexity,
				recoveryCoordinator,
				loadPhase: loadPhaseArtifact,
				savePhase: savePhaseArtifact,
				onSplit: consumeStageSplitBudget(MAX_REQ_CUMULATIVE_SPLITS),
				onProgress: async (detail) => {
					await emitStage("analyzing_requirements", {
						currentItem: detail.currentItem,
						requestLabel: detail.requestLabel,
						waitingOnModel: true,
						completedSteps: detail.completedSteps,
						totalSteps: detail.totalSteps,
						stepUnit: "groups",
					});
				},
			});
			await store.savePhase({
				phaseKey: "requirements",
				phaseOrder: 1,
				status: "completed",
				artifact: requirements,
			});
			emitActivity({ kind: "checkpoint", message: "Checkpoint saved: requirements" });
		} else {
			emitActivity({ kind: "checkpoint", message: "Reused saved requirements checkpoint" });
		}

		stack = mergeRequirementsIntoStack(stack, requirements, request.requestedTemplate, request.prompt);
		const template = STARTER_TEMPLATES[stack.templateId];
		const effectiveSwitchingTemplate =
			run.baseVersionId !== null && templateShellPaths(stack.templateId).some((path) => !basePaths.includes(path));
		const effectiveExistingPaths = effectiveSwitchingTemplate
			? [...new Set([...basePaths, ...template.files.map((f) => f.path)])]
			: basePaths;
		const effectiveReadExisting = async (path: string): Promise<string | null> => {
			if (!run.baseVersionId || (effectiveSwitchingTemplate && template.files.some((file) => file.path === path))) {
				return template.files.find((file) => file.path === path)?.content ?? null;
			}
			try {
				return (await getFileContent(db, bucket, run.projectId, run.baseVersionId, path)).content;
			} catch {
				return null;
			}
		};
		const mode: GenerationMode = stack.templateId === "react-vite-tailwind" ? "frontend" : "fullstack";
		const protectedPaths = protectedPathsForTemplate(stack.templateId, stack.auth);
		const authNote = buildAuthNote(stack);
		const effectiveDialect: DatabaseDialect = stack.database === "hyperdrive-postgres" ? "hyperdrive-postgres" : "d1";
		const plannerCtx: PlannerCallContext = {
			...initialCtx,
			prompt: authNote ? `${combinedPrompt}\n\n${authNote}` : combinedPrompt,
			templateId: stack.templateId,
			templateName: template.name,
			databaseDialect: effectiveDialect,
			existingPaths: effectiveExistingPaths,
			mode,
			protectedPaths,
		};

		activePhaseKey = "architecture";
		let architecture = await store.loadPhase<ArchitecturePlan>("architecture");
		if (!architecture) {
			await emitStage("planning_architecture", {
				waitingOnModel: true,
				requestLabel: "Planning application architecture & contracts",
			});
			emitActivity({ kind: "plan", message: "Planning application architecture, shared types, and API contracts." });
			architecture = await planArchitecture(input.apiKey, plannerCtx, requirements, {
				complexity: run.complexity,
				recoveryCoordinator,
				loadPhase: loadPhaseArtifact,
				savePhase: savePhaseArtifact,
				onSplit: consumeStageSplitBudget(MAX_ARCH_CUMULATIVE_SPLITS),
				onProgress: async (detail) => {
					await emitStage("planning_architecture", {
						currentItem: detail.currentItem,
						requestLabel: detail.requestLabel,
						waitingOnModel: true,
						completedSteps: detail.completedSteps,
						totalSteps: detail.totalSteps,
						stepUnit: "groups",
					});
				},
			});
			await store.savePhase({
				phaseKey: "architecture",
				phaseOrder: 2,
				status: "completed",
				artifact: architecture,
			});
			emitActivity({ kind: "checkpoint", message: "Checkpoint saved: architecture & contracts" });
		} else {
			emitActivity({ kind: "checkpoint", message: "Reused saved architecture checkpoint" });
		}

		let ordered = await store.loadPhase<OrderedPlanArtifact>("ordered_plan");
		if (!ordered) {
			let backendFiles: Awaited<ReturnType<typeof planBackendFiles>> = [];
			if (mode === "fullstack" || stack.templateId === "hono-api") {
				activePhaseKey = "backend";
				const savedBackend = await store.loadPhase<typeof backendFiles>("backend");
				if (savedBackend) {
					backendFiles = savedBackend;
					emitActivity({ kind: "checkpoint", message: "Reused saved backend plan checkpoint" });
				} else {
					await emitStage("planning_backend", {
						waitingOnModel: true,
						requestLabel: "Designing backend and database structure",
					});
					emitActivity({ kind: "plan", message: "Designing backend routes and database migrations." });
					backendFiles = await planBackendFiles(input.apiKey, plannerCtx, requirements, architecture, {
						complexity: run.complexity,
						recoveryCoordinator,
						loadPhase: loadPhaseArtifact,
						savePhase: savePhaseArtifact,
						onSplit: consumeStageSplitBudget(MAX_BACKEND_CUMULATIVE_SPLITS),
						onProgress: async (detail) => {
							await emitStage("planning_backend", {
								currentItem: detail.currentItem,
								requestLabel: detail.requestLabel,
								waitingOnModel: true,
								completedSteps: detail.completedSteps,
								totalSteps: detail.totalSteps,
								stepUnit: "groups",
							});
						},
					});
					await store.savePhase({
						phaseKey: "backend",
						phaseOrder: 3,
						status: "completed",
						artifact: backendFiles,
					});
					emitActivity({ kind: "checkpoint", message: "Checkpoint saved: backend & database plan" });
				}
			}

			activePhaseKey = "files";
			await emitStage("planning_files", {
				waitingOnModel: true,
				requestLabel: "Planning application file groups",
				completedSteps: 0,
				totalSteps: architecture.moduleGroups.length,
				stepUnit: "groups",
			});
			const backendCoveredPaths = new Set([...backendFiles.map((f) => f.path), ...protectedPaths]);
			const groupFilesByIndex = new Map<number, typeof backendFiles>();
			const pendingFileGroups: Array<{ idx: number; group: (typeof architecture.moduleGroups)[number] }> = [];
			let completedFileGroups = 0;

			for (let idx = 0; idx < architecture.moduleGroups.length; idx++) {
				const group = architecture.moduleGroups[idx];
				const phaseKey = `files_${group.groupKey}`;
				const savedGroup = await store.loadPhase<typeof backendFiles>(phaseKey);
				if (savedGroup) {
					groupFilesByIndex.set(idx, savedGroup);
					completedFileGroups++;
					await emitStage("planning_files", {
						currentItem: group.groupKey,
						waitingOnModel: false,
						requestLabel: `Reusing file group (${completedFileGroups}/${architecture.moduleGroups.length}): ${group.groupKey}`,
						completedSteps: completedFileGroups,
						totalSteps: architecture.moduleGroups.length,
						stepUnit: "groups",
					});
					emitActivity({ kind: "checkpoint", message: `Reused file group checkpoint: ${group.groupKey}` });
					continue;
				}
				const isBackendCoveredGroup =
					(mode === "fullstack" || stack.templateId === "hono-api") &&
					backendFiles.length > 0 &&
					group.targetPaths.length > 0 &&
					group.targetPaths.every(
						(p) =>
							backendCoveredPaths.has(p) ||
							p.startsWith("migrations/") ||
							p.startsWith("src/server/") ||
							p === "src/index.ts",
					);
				if (isBackendCoveredGroup) {
					groupFilesByIndex.set(idx, []);
					completedFileGroups++;
					await emitStage("planning_files", {
						currentItem: group.groupKey,
						waitingOnModel: false,
						requestLabel: `Skipped redundant backend group (${completedFileGroups}/${architecture.moduleGroups.length}): ${group.groupKey}`,
						completedSteps: completedFileGroups,
						totalSteps: architecture.moduleGroups.length,
						stepUnit: "groups",
					});
					emitActivity({
						kind: "checkpoint",
						message: `Skipped backend-covered file group: ${group.groupKey}`,
					});
					continue;
				}
				pendingFileGroups.push({ idx, group });
			}

			const layerRank: Record<string, number> = { shared: 0, ui: 1, pages: 2, entry: 3 };
			pendingFileGroups.sort(
				(a, b) => (layerRank[a.group.layer] ?? 2) - (layerRank[b.group.layer] ?? 2) || a.idx - b.idx,
			);
			const FILE_PLAN_WAVE_CONCURRENCY = 1;
			for (let wStart = 0; wStart < pendingFileGroups.length; ) {
				const firstLayer = pendingFileGroups[wStart].group.layer;
				// Run file-planning groups sequentially so EVERY group sees 100% of upstream planned files (shared -> ui -> pages -> entry) without duplicating views or shell modules.
				const waveLimit = FILE_PLAN_WAVE_CONCURRENCY;
				const wave: typeof pendingFileGroups = [];
				while (wStart < pendingFileGroups.length && wave.length < waveLimit) {
					const next = pendingFileGroups[wStart];
					// Plan each architectural layer sequentially (shared -> ui -> pages -> entry) so downstream layers reuse exact upstream file paths without duplicates.
					if (wave.length > 0 && next.group.layer !== firstLayer) break;
					wave.push(next);
					wStart++;
				}
				const priorFiles = [
					...backendFiles,
					...architecture.moduleGroups.flatMap((_, idx) => groupFilesByIndex.get(idx) ?? []),
				].map((f) => ({ path: f.path, interface: f.interface, purpose: f.purpose }));
				const initialBuildSoftCap =
					effectiveExistingPaths.length <= 14 ? (run.complexity === "complex" ? 34 : 30) : MAX_FILES_PER_BUILD;
				const plannedCountSoFar =
					backendFiles.length + Array.from(groupFilesByIndex.values()).reduce((sum, list) => sum + list.length, 0);
				const hasRemainingEntryGroup = pendingFileGroups
					.slice(wStart)
					.some((item) => item.group.layer === "entry");
				const entrySlotReserve = firstLayer !== "entry" && hasRemainingEntryGroup ? 4 : 0;
				const remainingGroupsInStage = Math.max(1, pendingFileGroups.length - (wStart - wave.length) - (entrySlotReserve > 0 ? 1 : 0));
				activePhaseKey = wave.length === 1 ? `files_${wave[0].group.groupKey}` : "files";
				await emitStage("planning_files", {
					currentItem: wave.map((w) => w.group.groupKey).join(", "),
					waitingOnModel: true,
					requestLabel:
						wave.length > 1
							? `Planning ${wave.length} file groups in parallel (${completedFileGroups}/${architecture.moduleGroups.length})`
							: `Planning file group ${completedFileGroups + 1}/${architecture.moduleGroups.length}: ${wave[0].group.groupKey}`,
					completedSteps: completedFileGroups,
					totalSteps: architecture.moduleGroups.length,
					stepUnit: "groups",
				});
				for (const item of wave) {
					emitActivity({ kind: "plan", message: `Planning file group: ${item.group.groupKey}` });
				}

				const waveResults = await Promise.all(
					wave.map(async ({ idx, group }) => {
						const phaseKey = `files_${group.groupKey}`;
						const groupFiles = await planFileGroupAdaptive(
							input.apiKey,
							plannerCtx,
							requirements,
							architecture,
							backendFiles,
							group,
							consumeStageSplitBudget(MAX_PHASE_SPLITS),
							0,
							recoveryCoordinator,
							{
								remainingFiles: Math.max(1, initialBuildSoftCap - entrySlotReserve - plannedCountSoFar),
								remainingGroups: Math.max(1, remainingGroupsInStage),
								priorFiles,
							},
						);
						await store.savePhase({
							phaseKey,
							phaseOrder: 10 + idx,
							status: "completed",
							artifact: groupFiles,
						});
						groupFilesByIndex.set(idx, groupFiles);
						completedFileGroups++;
						emitActivity({
							kind: "checkpoint",
							message: `Checkpoint saved: ${group.groupKey} (${groupFiles.length} files)`,
						});
						await emitStage("planning_files", {
							currentItem: group.groupKey,
							waitingOnModel: completedFileGroups < architecture.moduleGroups.length,
							requestLabel: `Completed file group ${completedFileGroups}/${architecture.moduleGroups.length}: ${group.groupKey}`,
							completedSteps: completedFileGroups,
							totalSteps: architecture.moduleGroups.length,
							stepUnit: "groups",
						});
						return groupFiles;
					}),
				);
				void waveResults;
			}

			const allPlanned = [
				...backendFiles,
				...architecture.moduleGroups.flatMap((_, idx) => groupFilesByIndex.get(idx) ?? []),
			];

			const resolvedAllPlanned = await resolvePlannedFileCycles({
				apiKey: input.apiKey,
				ctx: plannerCtx,
				planned: allPlanned,
				stagePrefix: "files",
				recoveryCoordinator,
				sharedTypesJson: JSON.stringify(architecture.sharedTypes),
			});
			ordered = validateAndOrderPlan({
				summary: architecture.summary,
				files: resolvedAllPlanned,
				existingPaths,
				protectedPaths,
			});
			await store.savePhase({
				phaseKey: "ordered_plan",
				phaseOrder: 50,
				status: "completed",
				artifact: ordered,
			});
			await store.registerFiles(ordered.files.map((f) => ({ path: f.path, wave: f.wave, action: f.action })));
		}

		const designBrief = [
			architecture.designTokens ? `Planned design tokens: ${architecture.designTokens}` : "",
			requirements.motionRequirements?.length
				? `Motion tokens & choreography: ${requirements.motionRequirements.join("; ")}`
				: "",
			selectDesignDirection(plannerCtx.prompt),
		]
			.filter(Boolean)
			.join("\n");

		const genInput: GenerationInput = {
			prompt: plannerCtx.prompt,
			templateName: template.name,
			existingPaths: effectiveExistingPaths,
			protectedPaths,
			mode,
			databaseDialect: effectiveDialect,
			designDirection: designBrief || undefined,
			images: request.images,
			lookupPackage: input.lookupPackage,
			readExisting: effectiveReadExisting,
			signal: lease.signal,
			onFile: (path, action) => {
				build.file(path, action);
				callbacks?.onFile?.(path, action);
			},
			onActivity: emitActivity,
			beforeCall: beforeAiCall,
			onUsage,
			onRetryAttempt,
			reserveCall,
		};

		activePhaseKey = "generating_files";
		return await runWavesAndCommit(db, bucket, {
			apiKey: input.apiKey,
			run,
			fencingToken,
			store,
			stack,
			ordered,
			requirements,
			existingPaths: effectiveExistingPaths,
			previousPaths: basePaths,
			switchingTemplate: effectiveSwitchingTemplate,
			protectedPaths,
			genInput,
			build,
			signal: lease.signal,
			ipAddress: input.ipAddress,
			emitStage,
			emitActivity,
			callbacks,
			orgDailyLimit: input.orgDailyLimit,
			projectDailyLimit: input.projectDailyLimit,
			renewIfNeeded: lease.renewIfNeeded,
			setActivePhaseKey: (phase) => {
				activePhaseKey = phase;
			},
		});
	} catch (error) {
		await store.flushToD1("incomplete").catch(() => undefined);
		const lostError = lease.getLostError();
		if (lostError instanceof StaleGenerationExecutionError || lostError instanceof CheckpointIncompatibleError) {
			throw lostError;
		}
		if (
			lostError instanceof GenerationCancelledError ||
			input.signal?.aborted ||
			error instanceof GenerationCancelledError ||
			(error instanceof DOMException && error.name === "AbortError")
		) {
			const current = await getGenerationRun(db, run.projectId, run.id).catch(() => null);
			const wasCancelled = lostError instanceof GenerationCancelledError || current?.status === "cancelled";
			if (current && !wasCancelled) {
				const pausedNow = Date.now();
				await updateGenerationRunState(db, {
					projectId: run.projectId,
					runId: run.id,
					status: "paused",
					currentStage: activeStage ?? (current.currentStage as GenerationStage),
					lastCompletedStage,
					failureReason: "cancelled",
					failedPhase: activePhaseKey,
					errorMessage: "Connection interrupted or stopped. Completed phases and files are preserved — resume to continue.",
					nowMs: pausedNow,
				}).catch(() => undefined);
				await releaseGenerationLock(db, { projectId: run.projectId, runId: run.id, fencingToken }).catch(() => undefined);
			}
			const postRun = await getGenerationRun(db, run.projectId, run.id).catch(() => null);
			const postNow = Date.now();
			const postTiming = postRun ? getGenerationRunTiming(postRun, postNow) : null;
			const effectiveStage: GenerationStage = activeStage ?? inferStageFromRun(run, timing);
			callbacks?.onStage?.({
				stage: effectiveStage,
				phaseStatus: wasCancelled ? "cancelled" : "paused",
				stageStartedAt,
				runStartedAt,
				priorActiveMs: postTiming?.accumulatedActiveMs ?? priorActiveMs + Math.max(0, postNow - runStartedAt),
				pausedDurationMs: postTiming?.pausedMs ?? runPausedMs,
				lastCompletedStage: postTiming?.lastCompletedStage ?? lastCompletedStage,
				stageDurationsMs: postTiming?.stageDurationsMs ?? snapshotStageDurations(postNow),
				reason: "cancelled",
				resumable: true,
				errorMessage: wasCancelled
					? "Build cancelled by user. Completed phases and files are preserved."
					: "Connection interrupted. Completed phases and files are preserved.",
			});
			throw new DOMException("Build cancelled.", "AbortError");
		}
		if (error instanceof StaleGenerationExecutionError || error instanceof GenerationConflictError) {
			throw error;
		}
		if (isDailyQuotaBudgetError(error)) {
			const failNow = Date.now();
			const resumeAfterMs = failNow + DAILY_QUOTA_COOLDOWN_MS;
			const stopMessage =
				"Daily AI token limit reached. Build stopped safely — resume after 24 hrs (completed phases and files are preserved).";
			const stopStage: GenerationStage = activeStage ?? inferStageFromRun(run, timing);
			await updateGenerationRunState(db, {
				projectId: run.projectId,
				runId: run.id,
				status: "paused",
				currentStage: stopStage,
				lastCompletedStage,
				failureReason: "budget_exceeded",
				failedPhase: activePhaseKey,
				errorMessage: stopMessage,
				resumeAfterAt: resumeAfterMs,
				expiresAt: Math.max(run.expiresAt.getTime(), failNow + 2 * DAILY_QUOTA_COOLDOWN_MS),
				nowMs: failNow,
			}).catch(() => undefined);
			const updatedStoppedRun = await getGenerationRun(db, run.projectId, run.id).catch(() => null);
			const stopTiming = updatedStoppedRun ? getGenerationRunTiming(updatedStoppedRun, failNow) : null;
			const resumeAfterIso = new Date(stopTiming?.resumeAfterAt ?? resumeAfterMs).toISOString();
			await releaseGenerationLock(db, { projectId: run.projectId, runId: run.id, fencingToken }).catch(() => undefined);
			callbacks?.onStage?.({
				stage: stopStage,
				phaseStatus: "paused",
				stageStartedAt,
				runStartedAt,
				priorActiveMs: stopTiming?.accumulatedActiveMs ?? priorActiveMs + Math.max(0, failNow - runStartedAt),
				pausedDurationMs: stopTiming?.pausedMs ?? runPausedMs,
				lastCompletedStage: stopTiming?.lastCompletedStage ?? lastCompletedStage,
				stageDurationsMs: stopTiming?.stageDurationsMs ?? snapshotStageDurations(failNow),
				currentItem: activePhaseKey,
				reason: "budget_exceeded",
				resumable: true,
				resumeAfterAt: resumeAfterIso,
				errorMessage: stopMessage,
			});
			console.warn(
				JSON.stringify({
					event: "orchestrated_generation_paused_daily_limit",
					runId: run.id,
					projectId: run.projectId,
					stage: stopStage,
					phase: activePhaseKey,
					resumeAfterAt: resumeAfterIso,
					durationMs: Date.now() - runStartedAt,
				}),
			);
			throw new AiGenerationError(stopMessage, "budget_exceeded");
		}
		const reason: AiFailureReason = classifyFailure(error);
		const publicErr = toPublicError(error);
		const failNow = Date.now();
		await updateGenerationRunState(db, {
			projectId: run.projectId,
			runId: run.id,
			status: "failed",
			currentStage: "failed",
			failureReason: reason,
			failedPhase: activePhaseKey,
			errorMessage: publicErr.message.slice(0, 500),
			nowMs: failNow,
		}).catch(() => undefined);
		const updatedFailedRun = await getGenerationRun(db, run.projectId, run.id).catch(() => null);
		const failResumable = updatedFailedRun
			? toGenerationRunSummary(updatedFailedRun, failNow).resumable
			: reason !== "budget_exceeded";
		const failTiming = updatedFailedRun ? getGenerationRunTiming(updatedFailedRun, failNow) : null;
		await releaseGenerationLock(db, { projectId: run.projectId, runId: run.id, fencingToken }).catch(() => undefined);
		const failStage: GenerationStage = activeStage ?? inferStageFromRun(run, timing);
		callbacks?.onStage?.({
			stage: failStage,
			phaseStatus: "failed",
			stageStartedAt,
			runStartedAt,
			priorActiveMs: failTiming?.accumulatedActiveMs ?? priorActiveMs + Math.max(0, failNow - runStartedAt),
			lastCompletedStage: failTiming?.lastCompletedStage ?? lastCompletedStage,
			stageDurationsMs: failTiming?.stageDurationsMs ?? snapshotStageDurations(failNow),
			currentItem: activePhaseKey,
			reason,
			resumable: failResumable,
			errorMessage: publicErr.message.slice(0, 300),
		});
		console.error(
			JSON.stringify({
				event: "orchestrated_generation_failed",
				runId: run.id,
				projectId: run.projectId,
				stage: activeStage,
				phase: activePhaseKey,
				reason,
				durationMs: Date.now() - runStartedAt,
				errorMessage: publicErr.message.slice(0, 300),
			}),
		);
		throw publicErr;
	} finally {
		lease.stop();
	}
}

async function runWavesAndCommit(
	db: Database,
	bucket: R2Bucket,
	input: {
		apiKey: string;
		run: NonNullable<Awaited<ReturnType<typeof getGenerationRun>>>;
		fencingToken: number;
		store: RunCheckpointStore;
		stack: StackSelection;
		ordered: OrderedPlanArtifact;
		requirements?: RequirementsRecord;
		existingPaths: string[];
		previousPaths?: string[];
		switchingTemplate: boolean;
		protectedPaths: string[];
		genInput: GenerationInput;
		build: ReturnType<typeof createBuildRecorder>;
		lookupPackage?: MetadataLookup;
		signal?: AbortSignal;
		ipAddress?: string;
		emitStage: (stage: GenerationStage, detail?: Omit<GenerationProgressEvent, "stage">) => Promise<void>;
		emitActivity: (activity: GenerationActivity) => void;
		callbacks?: OrchestratorCallbacks;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		renewIfNeeded?: (nowMs?: number) => Promise<void>;
		setActivePhaseKey?: (phase: string) => void;
	},
): Promise<OrchestratedBuildResult> {
	const { run, fencingToken, ordered, genInput, emitStage, emitActivity } = input;
	input.setActivePhaseKey?.("generating_files");
	const existingSet = new Set(input.existingPaths);
	const writeFiles = ordered.files.filter((f) => f.action !== "delete");
	const deletePaths = ordered.files
		.filter((f) => f.action === "delete" && existingSet.has(f.path))
		.map((f) => f.path);

	emitActivity({ kind: "plan", message: `Planned ${writeFiles.length} file${writeFiles.length === 1 ? "" : "s"} across ${ordered.waves.length} wave${ordered.waves.length === 1 ? "" : "s"}.` });
	emitActivity({ kind: "plan", message: ordered.summary });
	for (const file of writeFiles) {
		emitActivity({ kind: "plan", path: file.path, message: file.purpose || undefined });
	}

	const completedMap = await input.store.loadCompletedFiles();
	const existingSourceMap = new Map<string, string>();
	await Promise.all(
		input.existingPaths
			.filter((p) => isSourceFilePath(p) && p !== "src/worker.ts")
			.map(async (p) => {
				const content = await input.genInput.readExisting(p);
				if (content !== null) existingSourceMap.set(p, content);
			}),
	);
	const migrationFileContents = new Map<string, string>();
	for (const mPath of input.existingPaths.filter((p) => p.startsWith("migrations/") && p.endsWith(".sql"))) {
		const content = await input.genInput.readExisting(mPath);
		if (content !== null) migrationFileContents.set(mPath, content);
	}
	for (const [cPath, cContent] of completedMap) {
		if (cPath.startsWith("migrations/") && cPath.endsWith(".sql")) {
			migrationFileContents.set(cPath, cContent);
		}
	}
	const buildSchemaContext = () =>
		formatMigrationSchemasSummary(
			Array.from(migrationFileContents, ([path, content]) => ({ path, content })),
		);

	const FOUNDATION_CONTRACT_RE = /^src\/(?:types|data|state|context|store|stores|hooks|lib)\//;
	const SHELL_PAGE_CONTRACT_RE = /^src\/(?:pages|views|components\/(?:shell|overlays|issue))\//;
	const knownPlannedPaths = new Set([...input.existingPaths, ...ordered.files.map((f) => f.path)]);
	const buildDependencyContractContext = (planned: DetailedPlannedFile): string => {
		const seen = new Set<string>();
		const orderedContractFiles: { path: string; content: string }[] = [];
		const addContractFile = (path: string) => {
			if (seen.has(path) || path === planned.path || !/\.(?:ts|tsx|js|jsx)$/i.test(path)) return;
			const content = completedMap.get(path) ?? existingSourceMap.get(path);
			if (!content) return;
			seen.add(path);
			orderedContractFiles.push({ path, content });
		};
		for (const spec of planned.imports) {
			const dep = resolvePlannedImport(planned.path, spec, knownPlannedPaths);
			if (dep) addContractFile(dep);
		}
		for (const canonicalPath of ["src/types/api.ts", "src/lib/api.ts", "src/server/auth.ts", "src/auth/AuthGate.tsx"]) {
			addContractFile(canonicalPath);
		}
		const isEntryOrShell =
			planned.path === "src/App.tsx" || planned.path === "src/Home.tsx" || /AppShell\.tsx$/i.test(planned.path);
		if (isEntryOrShell) {
			for (const f of ordered.files) {
				if (f.wave < planned.wave && SHELL_PAGE_CONTRACT_RE.test(f.path)) {
					addContractFile(f.path);
				}
			}
		}
		for (const f of ordered.files) {
			if (f.wave < planned.wave && FOUNDATION_CONTRACT_RE.test(f.path)) {
				addContractFile(f.path);
			}
		}
		// Only entry/shell components need unrelated page/widget summaries beyond explicit imports + shared foundations.
		if (isEntryOrShell) {
			for (const f of ordered.files) {
				if (f.wave < planned.wave) addContractFile(f.path);
			}
		}
		const summary = formatTypeScriptContractSummary(
			orderedContractFiles.slice(0, isEntryOrShell ? 18 : 10),
			isEntryOrShell ? 7500 : 5000,
		);
		return summary
			? `Generated upstream TypeScript exports & component/hook signatures (MATCH these exact export names, prop names, and field names):\n${summary}`
			: "";
	};

	const totalPlanned = writeFiles.length;
	const activeFileSet = new Set<string>();
	await emitStage("generating_files", {
		completedFiles: completedMap.size,
		totalPlannedFiles: totalPlanned,
		activeFiles: [],
		waitingOnModel: false,
		requestLabel: `Generating ${totalPlanned} file${totalPlanned === 1 ? "" : "s"}`,
	});

	for (let waveIndex = 0; waveIndex < ordered.waves.length; waveIndex++) {
		const wave = ordered.waves[waveIndex];
		await input.renewIfNeeded?.();
		await input.store.assertLockActive();

		const pendingInWave = wave.filter((file) => !completedMap.has(file.path));
		if (pendingInWave.length === 0) continue;

		const waveUpstreamMap = new Map<string, string>(existingSourceMap);
		for (const [k, v] of completedMap.entries()) waveUpstreamMap.set(k, v);
		const waveUpstreamPaths = new Set<string>([...knownPlannedPaths, ...waveUpstreamMap.keys()]);

		const waveController = new AbortController();
		const onAbort = () => waveController.abort();
		input.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const generateOnePlannedFile = async (planned: DetailedPlannedFile) => {
				const action: "create" | "edit" = existingSet.has(planned.path) ? "edit" : "create";
				input.callbacks?.onFile?.(planned.path, action);
				input.build.file(planned.path, action);
				activeFileSet.add(planned.path);
				await emitStage("generating_files", {
					currentItem: `wave ${waveIndex + 1}/${ordered.waves.length}`,
					completedFiles: completedMap.size,
					totalPlannedFiles: totalPlanned,
					activeFiles: [...activeFileSet],
					waitingOnModel: true,
					requestLabel: `Generating ${planned.path}`,
				});
				try {
					const scopedPlan = scopedPlanForFile(ordered.files, planned, ordered.summary);
					const includeImages = planned.wave >= 2;
					const isPageOrShellFile =
						planned.path === "src/Home.tsx" ||
						planned.path === "src/App.tsx" ||
						planned.path.startsWith("src/pages/") ||
						/AppShell\.tsx$|Sidebar\.tsx$|index\.css$/i.test(planned.path);
					const pagesAndMotionHint =
						isPageOrShellFile &&
						((input.requirements?.requiredPages?.length ?? 0) > 0 ||
							(input.requirements?.motionRequirements?.length ?? 0) > 0)
							? [
									input.requirements?.requiredPages?.length
										? `Required pages/routes to wire seamlessly:\n${input.requirements.requiredPages.map((p) => `- ${p.route} (${p.title}): ${p.purpose}`).join("\n")}`
										: "",
									input.requirements?.motionRequirements?.length
										? `Motion & animation goals:\n${input.requirements.motionRequirements.map((m) => `- ${m}`).join("\n")}`
										: "",
								]
									.filter(Boolean)
									.join("\n\n")
							: "";
					const touchesDataOrApi =
						/\b(?:\/api\/|call\(|pgQuery|pgOne|env\.DB|sqlite|postgres|table|schema|fetch)\b/i.test(
							`${planned.purpose} ${planned.interface}`,
						) ||
						planned.imports.some((spec) => /(?:^|\/)(?:api|db|pg|state|store|hooks|types)\b/i.test(spec));
					const needsSchemaContext =
						planned.path.startsWith("src/server/") ||
						planned.path === "src/worker.ts" ||
						planned.path === "src/index.ts" ||
						(planned.path.startsWith("migrations/") && planned.path.endsWith(".sql") && migrationFileContents.size > 0) ||
						(migrationFileContents.size > 0 &&
							(/^(?:src\/(?:Home|App)\.tsx|src\/(?:state|store|stores|hooks|lib)\/.*\.(?:ts|tsx))$/.test(
								planned.path,
							) ||
								touchesDataOrApi));
					const extraContext =
						[
							needsSchemaContext ? buildSchemaContext() : "",
							pagesAndMotionHint,
							buildDependencyContractContext(planned),
						]
							.filter(Boolean)
							.join("\n\n") || undefined;
					const generated = await generateFile(
						input.apiKey,
						genInput,
						scopedPlan,
						{ ...planned, action },
						waveController.signal,
						{ scopedPlan, includeImages, extraContext },
					);
					if (generated.path.startsWith("migrations/") && generated.path.endsWith(".sql")) {
						migrationFileContents.set(generated.path, generated.content);
					}
					await input.store.saveFile({
						path: generated.path,
						wave: planned.wave,
						action,
						content: generated.content,
					});
					completedMap.set(generated.path, generated.content);
					activeFileSet.delete(planned.path);
					emitActivity({
						kind: "checkpoint",
						path: generated.path,
						message: `Saved ${generated.path}`,
					});
					await emitStage("generating_files", {
						currentItem: `wave ${waveIndex + 1}/${ordered.waves.length}`,
						completedFiles: completedMap.size,
						totalPlannedFiles: totalPlanned,
						activeFiles: [...activeFileSet],
						waitingOnModel: activeFileSet.size > 0,
						requestLabel: activeFileSet.size > 0 ? `Generating ${[...activeFileSet][0]}` : "Wave completed",
					});
				} catch (err) {
					activeFileSet.delete(planned.path);
					await input.store.markFileFailed({
						path: planned.path,
						errorMessage: err instanceof Error ? err.message : "File generation failed",
					}).catch(() => undefined);
					waveController.abort();
					throw err;
				}
			};

			// Warm the shared system+prompt cache on the first cold file before fanning out parallel workers.
			let nextIdx = 0;
			if (completedMap.size === 0 && pendingInWave.length > 1) {
				await generateOnePlannedFile(pendingInWave[0]);
				nextIdx = 1;
			}
			const remainingInWave = pendingInWave.length - nextIdx;
			if (remainingInWave === 1) {
				await generateOnePlannedFile(pendingInWave[nextIdx]);
			} else if (remainingInWave > 1) {
				const workers = Array.from(
					{ length: Math.min(MAX_FILES_PER_GENERATION_WAVE, remainingInWave) },
					async () => {
						while (nextIdx < pendingInWave.length) {
							const planned = pendingInWave[nextIdx++];
							await generateOnePlannedFile(planned);
						}
					},
				);
				await Promise.all(workers);
			}
		} finally {
			input.signal?.removeEventListener("abort", onAbort);
		}
	}

	const assembledFiles = writeFiles
		.map((f) => ({ path: f.path, content: completedMap.get(f.path) }))
		.filter((f): f is { path: string; content: string } => typeof f.content === "string");

	return finalizeAndCommit(db, bucket, {
		run,
		fencingToken,
		store: input.store,
		stack: input.stack,
		template: STARTER_TEMPLATES[input.stack.templateId],
		existingPaths: input.existingPaths,
		previousPaths: input.previousPaths,
		switchingTemplate: input.switchingTemplate,
		protectedPaths: input.protectedPaths,
		summary: ordered.summary,
		generatedFiles: assembledFiles,
		deletePaths,
		build: input.build,
		readExisting: genInput.readExisting,
		lookupPackage: input.lookupPackage ?? genInput.lookupPackage,
		apiKey: input.apiKey,
		genInput,
		orderedPlan: ordered,
		signal: input.signal,
		ipAddress: input.ipAddress,
		emitStage,
		emitActivity,
		callbacks: input.callbacks,
		orgDailyLimit: input.orgDailyLimit,
		projectDailyLimit: input.projectDailyLimit,
		renewIfNeeded: input.renewIfNeeded,
		setActivePhaseKey: input.setActivePhaseKey,
		skipRepairAi: false,
	});
}

async function finalizeAndCommit(
	db: Database,
	bucket: R2Bucket,
	input: {
		run: NonNullable<Awaited<ReturnType<typeof getGenerationRun>>>;
		fencingToken: number;
		store: RunCheckpointStore;
		stack: StackSelection;
		template: (typeof STARTER_TEMPLATES)[StarterTemplateId];
		existingPaths: string[];
		previousPaths?: string[];
		switchingTemplate: boolean;
		protectedPaths: string[];
		summary: string;
		generatedFiles: { path: string; content: string }[];
		deletePaths: string[];
		build: ReturnType<typeof createBuildRecorder>;
		readExisting: (path: string) => Promise<string | null>;
		lookupPackage?: MetadataLookup;
		apiKey: string;
		genInput: GenerationInput;
		orderedPlan?: OrderedPlanArtifact;
		signal?: AbortSignal;
		ipAddress?: string;
		emitStage: (stage: GenerationStage, detail?: Omit<GenerationProgressEvent, "stage">) => Promise<void>;
		emitActivity: (activity: GenerationActivity) => void;
		callbacks?: OrchestratorCallbacks;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		renewIfNeeded?: (nowMs?: number) => Promise<void>;
		setActivePhaseKey?: (phase: string) => void;
		skipRepairAi: boolean;
	},
): Promise<OrchestratedBuildResult> {
	const { run, fencingToken, emitStage, emitActivity } = input;
	const existingSet = new Set(input.existingPaths);
	const safeDeletePaths = input.deletePaths.filter(
		(p) => !input.protectedPaths.includes(p) && !(p.startsWith("migrations/") && existingSet.has(p)),
	);
	let workingFiles = input.generatedFiles.filter((f) => !input.protectedPaths.includes(f.path));

	input.setActivePhaseKey?.("validating_dependencies");
	await emitStage("validating_dependencies", {
		waitingOnModel: false,
		requestLabel: "Validating imports and dependencies",
	});
	emitActivity({ kind: "validate", message: "Validating package.json and dependency pins" });
	workingFiles = await syncGeneratedDependencies(input.genInput, workingFiles);

	input.setActivePhaseKey?.("checking_integration");
	await emitStage("checking_integration", {
		waitingOnModel: false,
		requestLabel: "Checking frontend and backend integration",
	});
	emitActivity({ kind: "validate", message: "Checking syntax, imports, and rendered entrypoints" });
	const fullPlan: AppPlan = input.orderedPlan
		? {
				summary: input.orderedPlan.summary,
				files: input.orderedPlan.files.map((f) => ({
					path: f.path,
					action: f.action,
					purpose: f.purpose,
					interface: f.interface,
				})),
			}
		: {
				summary: input.summary,
				files: workingFiles.map((f) => ({
					path: f.path,
					action: input.existingPaths.includes(f.path) ? ("edit" as const) : ("create" as const),
					purpose: "",
					interface: "",
				})),
			};

	const findAllIntegrationProblems = async (files: { path: string; content: string }[]) => {
		const knownPaths = new Set([
			...input.existingPaths.filter((p) => !safeDeletePaths.includes(p)),
			...files.map((f) => f.path),
		]);
		const pkgContent = files.find((f) => f.path === "package.json")?.content ?? (await input.readExisting("package.json"));
		const declared = declaredPackageNames(pkgContent);
		const dialect: DatabaseDialect = input.stack.database === "hyperdrive-postgres" ? "hyperdrive-postgres" : "d1";
		const syntaxErrors = [
			...findSyntaxErrors(files),
			...files.flatMap((f) => findSqlMigrationProblems(f, { dialect })),
		];
		const placeholderErrs = files.flatMap((f) => placeholderProblems(f.path, f.content));
		const filesByPath = new Map(files.map((f) => [f.path, f.content]));
		const projectMap = new Map<string, string>();
		const existingToLoad = input.existingPaths.filter(
			(p) => !safeDeletePaths.includes(p) && !filesByPath.has(p) && (p.endsWith(".sql") || p.endsWith(".css") || isSourceFilePath(p)),
		);
		await Promise.all(
			existingToLoad.map(async (p) => {
				const content = await input.readExisting(p);
				if (content !== null) projectMap.set(p, content);
			}),
		);
		for (const f of files) projectMap.set(f.path, f.content);
		const importErrs = files.flatMap((f) => findImportProblems(f, knownPaths, declared, projectMap));
		const unrendered = await findUnrenderedComponents(input.genInput, fullPlan, files, knownPaths);
		const projectFiles = Array.from(projectMap, ([path, content]) => ({ path, content }));
		const backendErrors = findBackendIntegrationProblems(projectFiles, { dialect });
		const nestedShellErrors = [
			...findNestedShellProblems(projectFiles, knownPaths),
			...findMissingJsxPropProblems(projectFiles, knownPaths),
			...findMissingReactNamespaceProblems(projectFiles),
			...findCssAnimationProblems(projectFiles),
		];
		return { syntaxErrors, placeholderErrs, importErrs, unrendered, backendErrors, nestedShellErrors, projectFiles };
	};

	let check = await findAllIntegrationProblems(workingFiles);
	const repairAttemptsByFile = new Map<string, number>();

	if (
		!input.skipRepairAi &&
		(check.syntaxErrors.length > 0 ||
			check.placeholderErrs.length > 0 ||
			check.importErrs.length > 0 ||
			check.unrendered.length > 0 ||
			check.backendErrors.length > 0 ||
			check.nestedShellErrors.length > 0)
	) {
		input.setActivePhaseKey?.("repairing_errors");
		const totalInitialIssues =
			check.syntaxErrors.length +
			check.placeholderErrs.length +
			check.importErrs.length +
			check.unrendered.length +
			check.backendErrors.length +
			check.nestedShellErrors.length;
		await emitStage("repairing_errors", {
			waitingOnModel: true,
			activeFiles: [],
			currentItem: `${totalInitialIssues} issue${totalInitialIssues === 1 ? "" : "s"} detected`,
			requestLabel: `Repairing ${totalInitialIssues} detected issue${totalInitialIssues === 1 ? "" : "s"}`,
		});
		const controller = new AbortController();
		const abortListener = () => controller.abort();
		input.signal?.addEventListener("abort", abortListener, { once: true });

		try {
			// Priority-ranked convergent verification-repair loop: coalesce all issues per file into single repairs,
			// wire unrendered components cleanly, and re-verify until clean or repair budget is reached.
			let wiringPasses = 0;
			for (let round = 0; round < MAX_REPAIR_PASSES_PER_BUILD; round++) {
				check = await findAllIntegrationProblems(workingFiles);
				const prioritized = prioritizeRepairTargets(check, input.protectedPaths).filter(
					(t) => (repairAttemptsByFile.get(t.path) ?? 0) < MAX_REPAIRS_PER_FILE,
				);

				if (prioritized.length === 0) {
					if (check.unrendered.length === 0 || wiringPasses >= 2) {
						break;
					}
					try {
						await input.store.assertBudgets({ runRepairLimit: MAX_REPAIR_PASSES_PER_BUILD });
					} catch {
						emitActivity({
							kind: "validate",
							message: "Repair pass budget reached; saving generated changes and verified fixes.",
						});
						break;
					}
					wiringPasses++;
					const entryPath = input.genInput.mode === "frontend" ? "src/App.tsx" : "src/Home.tsx";
					await emitStage("repairing_errors", {
						waitingOnModel: true,
						currentItem: entryPath,
						activeFiles: [entryPath],
						requestLabel: `Wiring ${check.unrendered.length} unrendered component(s) into ${entryPath}`,
					});
					await input.renewIfNeeded?.();
					await input.store.updateRunState({ repairCountDelta: 1 });
					const beforeWire = new Map(workingFiles.map((f) => [f.path, f.content]));
					workingFiles = await wireUnrenderedComponents(
						input.apiKey,
						input.genInput,
						fullPlan,
						workingFiles,
						safeDeletePaths,
						controller.signal,
					);
					for (const updated of workingFiles) {
						if (beforeWire.get(updated.path) !== updated.content) {
							await input.store.saveFile({
								path: updated.path,
								wave: 9,
								action: existingSet.has(updated.path) ? "edit" : "create",
								content: updated.content,
							});
						}
					}
					workingFiles = await syncGeneratedDependencies(input.genInput, workingFiles);
					continue;
				}

				const schemaContext = formatMigrationSchemasSummary(check.projectFiles);
				const batch = prioritized.slice(0, MAX_FILES_PER_GENERATION_WAVE);
				const projectPathSet = new Set(check.projectFiles.map((f) => f.path));
				const projectContentMap = new Map(check.projectFiles.map((f) => [f.path, f.content]));
				const contractsForRepairTarget = (targetPath: string, currentCode: string, reasons: readonly string[]) => {
					const relevantPaths = new Set<string>();
					for (const { specifier } of importSpecifiersOf(currentCode)) {
						const dep = resolvePlannedImport(targetPath, specifier, projectPathSet);
						if (dep && dep !== targetPath) relevantPaths.add(dep);
					}
					for (const r of reasons) {
						for (const m of r.matchAll(/\b(src\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)\b/g)) {
							if (m[1] !== targetPath && projectContentMap.has(m[1])) relevantPaths.add(m[1]);
						}
					}
					for (const fallbackPath of ["src/types/api.ts", "src/lib/api.ts", "src/server/auth.ts"]) {
						if (fallbackPath !== targetPath && projectContentMap.has(fallbackPath)) relevantPaths.add(fallbackPath);
					}
					const files = [...relevantPaths]
						.map((p) => ({ path: p, content: projectContentMap.get(p)! }))
						.filter((f) => Boolean(f.content) && /\.(?:ts|tsx)$/.test(f.path));
					return formatTypeScriptContractSummary(files.slice(0, 10), 3200);
				};

				let repairedAnyInRound = false;
				let budgetExhaustedInRound = false;
				let repairSerialQueue: Promise<unknown> = Promise.resolve();
				const withRepairD1Lock = <T>(fn: () => Promise<T>): Promise<T> => {
					const next = repairSerialQueue.then(fn, fn);
					repairSerialQueue = next.then(() => undefined, () => undefined);
					return next;
				};

				let nextRepairIdx = 0;
				const repairWorkers = Array.from(
					{ length: Math.min(MAX_CONCURRENT_REPAIRS, batch.length) },
					async () => {
						while (!budgetExhaustedInRound) {
							const idx = nextRepairIdx++;
							if (idx >= batch.length) break;
							const target = batch[idx];
							const currentContent =
								workingFiles.find((f) => f.path === target.path)?.content ?? (await input.readExisting(target.path));
							if (currentContent === null) {
								repairAttemptsByFile.set(target.path, MAX_REPAIRS_PER_FILE);
								continue;
							}
							const allowed = await withRepairD1Lock(async () => {
								try {
									await input.store.assertBudgets({ runRepairLimit: MAX_REPAIR_PASSES_PER_BUILD });
								} catch {
									return false;
								}
								await input.renewIfNeeded?.();
								await input.store.updateRunState({ repairCountDelta: 1 });
								repairAttemptsByFile.set(target.path, (repairAttemptsByFile.get(target.path) ?? 0) + 1);
								return true;
							});
							if (!allowed) {
								if (!budgetExhaustedInRound) {
									budgetExhaustedInRound = true;
									emitActivity({
										kind: "validate",
										message: "Repair pass budget reached; saving generated changes and verified fixes.",
									});
								}
								break;
							}
							const trimmedReasons = trimDiagnosticMessages(target.reasons, 8, 1600);
							const isImportOnly = trimmedReasons.every(
								(m) => m.includes("cannot find module") || m.includes("does not export") || m.includes("default export"),
							);
							await emitStage("repairing_errors", {
								waitingOnModel: true,
								currentItem: target.path,
								activeFiles: [target.path],
								completedSteps: idx,
								totalSteps: batch.length,
								stepUnit: "files",
								requestLabel: isImportOnly
									? `Repairing ${trimmedReasons.length} import/export issue(s) across ${batch.length} file(s)`
									: `Repairing ${trimmedReasons.length} issue(s) in ${target.path}`,
							});
							emitActivity({
								kind: "repair",
								path: target.path,
								message: `Repairing ${target.tier === 0 ? "critical " : ""}errors in ${target.path}`,
							});
							const planned = fullPlan.files.find((p) => p.path === target.path) ?? {
								path: target.path,
								action: existingSet.has(target.path) ? ("edit" as const) : ("create" as const),
								purpose: "Resolve build, import, SQL, or shell integration errors",
								interface: "",
							};
							const hasUnlistedPkg = trimmedReasons.some((m) => m.includes("not listed in package.json dependencies"));
							const pkgGuidance = hasUnlistedPkg
								? "\nDependency auto-sync already ran and could not pin missing package(s). Remove unpinned imports and replace cleanly with React + Tailwind CSS or already-declared packages."
								: "";
							const includeSchema =
								schemaContext &&
								(target.path.startsWith("src/server/") ||
									target.path.startsWith("migrations/") ||
									trimmedReasons.some((r) => /\b(?:SQL|table|column|migration)\b/i.test(r)));
							const contractSummary = contractsForRepairTarget(target.path, currentContent, trimmedReasons);
							const repairExtraContext = [
								includeSchema ? schemaContext : "",
								contractSummary ? `Upstream TypeScript signatures:\n${contractSummary}` : "",
							]
								.filter(Boolean)
								.join("\n\n");
							const fixedContent = await writeFile(
								input.apiKey,
								input.genInput,
								fullPlan,
								planned,
								currentContent,
								controller.signal,
								`${trimmedReasons.join("\n")}${pkgGuidance}`,
								repairExtraContext ? { extraContext: repairExtraContext } : undefined,
							);
							await withRepairD1Lock(async () => {
								workingFiles = [
									...workingFiles.filter((f) => f.path !== target.path),
									{ path: target.path, content: fixedContent },
								];
								await input.store.saveFile({
									path: target.path,
									wave: 9,
									action: existingSet.has(target.path) ? "edit" : "create",
									content: fixedContent,
								});
								repairedAnyInRound = true;
							});
						}
					},
				);
				try {
					await Promise.all(repairWorkers);
				} catch (err) {
					controller.abort();
					throw err;
				}
				if (budgetExhaustedInRound) round = MAX_REPAIR_PASSES_PER_BUILD;
				workingFiles = await syncGeneratedDependencies(input.genInput, workingFiles);
				if (!repairedAnyInRound) break;
			}
		} finally {
			input.signal?.removeEventListener("abort", abortListener);
		}

		check = await findAllIntegrationProblems(workingFiles);
		await emitStage("repairing_errors", {
			waitingOnModel: false,
			activeFiles: [],
			currentItem: check.syntaxErrors.length === 0 ? "Verification passed" : "Issues remain",
			requestLabel: "Completed error repair check",
		});
	}

	if (check.syntaxErrors.length > 0) {
		throw new AiGenerationError(`Generated code has syntax errors. ${check.syntaxErrors[0]}`, "validation_failed");
	}

	if (input.signal?.aborted) {
		throw new GenerationCancelledError();
	}

	input.setActivePhaseKey?.("saving_app");
	await emitStage("saving_app", {
		waitingOnModel: false,
		requestLabel: "Saving project version atomically",
	});
	emitActivity({ kind: "checkpoint", message: "Promoting verified revision atomically" });
	// Critical fencing & cancellation check right before publishing atomically to project_head.
	await assertGenerationLockActive(db, { projectId: run.projectId, runId: run.id, fencingToken });

	const contractPaths =
		input.stack.auth && isFullstackTemplateId(input.stack.templateId)
			? Object.keys(FULLSTACK_AUTH_CONTRACTS)
			: [];
	const filteredDeletePaths = safeDeletePaths.filter((p) => !contractPaths.includes(p));
	const priorPaths = input.previousPaths ?? input.existingPaths;
	const baseFiles = run.baseVersionId !== null
		? input.template.files.filter(
				(f) => input.protectedPaths.includes(f.path) || !priorPaths.includes(f.path),
			)
		: input.template.files.filter((f) => !filteredDeletePaths.includes(f.path));

	const upsertFiles = [...new Map([...baseFiles, ...workingFiles].map((f) => [f.path, f])).values()];
	const checkedUpsertFiles =
		contractPaths.length > 0 ? enforceAuthContracts(upsertFiles, input.template.files) : upsertFiles;

	const finalSummary =
		(input.skipRepairAi ? sanitizeUserFacingText(input.summary) : "") ||
		buildCompletedSummary({
			writtenPaths: workingFiles.map((f) => f.path),
			existingPaths: input.existingPaths,
			deletedPaths: filteredDeletePaths,
			plannedFiles: input.orderedPlan?.files,
			fallbackSummary: input.summary,
		});

	const buildRecord: BuildRecord = input.build.finish(finalSummary, filteredDeletePaths);
	const { version } = await commitRevision(db, bucket, {
		orgId: run.organizationId,
		projectId: run.projectId,
		userId: run.userId,
		checkpointType: "post_ai",
		message: revisionMessage(finalSummary),
		upsertFiles: checkedUpsertFiles,
		deletePaths: filteredDeletePaths,
		build: buildRecord,
		expectedVersionId: run.baseVersionId,
		generationLock: { runId: run.id, fencingToken },
	});
	const completedAt = Date.now();
	await input.store.flushToD1("completed").catch(() => undefined);
	await updateGenerationRunState(db, {
		projectId: run.projectId,
		runId: run.id,
		status: "completed",
		currentStage: "completed",
		lastCompletedStage: "completed",
		nowMs: completedAt,
	}).catch(() => undefined);
	const completedRow = await getGenerationRun(db, run.projectId, run.id).catch(() => null);
	const completedTiming = completedRow ? getGenerationRunTiming(completedRow, completedAt) : null;
	input.callbacks?.onStage?.({
		stage: "completed",
		phaseStatus: "completed",
		stageStartedAt: completedAt,
		...(completedTiming
			? {
					priorActiveMs: completedTiming.accumulatedActiveMs,
					pausedDurationMs: completedTiming.pausedMs,
					lastCompletedStage: "completed" as const,
					stageDurationsMs: completedTiming.stageDurationsMs,
				}
			: { lastCompletedStage: "completed" as const }),
		waitingOnModel: false,
	});

	await Promise.all([
		recordAuditLog(db, {
			organizationId: run.organizationId,
			projectId: run.projectId,
			userId: run.userId,
			action: "ai.generate",
			resourceType: "project_version",
			resourceId: version.id,
			ipAddress: input.ipAddress,
			metadata: { stack: input.stack, fileCount: version.fileCount, runId: run.id, complexity: run.complexity },
		}).catch(() => undefined),
		recordUsage(db, {
			organizationId: run.organizationId,
			projectId: run.projectId,
			userId: run.userId,
			kind: "storage_bytes",
			quantity: version.totalBytes,
		}).catch(() => undefined),
	]);

	return {
		runId: run.id,
		stack: input.stack,
		version,
		summary: finalSummary,
	};
}
