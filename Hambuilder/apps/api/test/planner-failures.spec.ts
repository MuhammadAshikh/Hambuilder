import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyFailure, generateAppChangesInParallel, planApp, plannerFailureSummary } from "../src/ai/file-generation";
import { AiGenerationError } from "../src/ai/anthropic";

const API_KEY = "test-key-not-real";
const VALID_PLAN = {
	summary: "A wallet app with transfers and an AED balance.",
	files: [{ path: "src/App.tsx", action: "create", purpose: "Main screen", interface: "default export App" }],
};

function modelReply(text: string, stopReason = "end_turn", outputTokens = 1234) {
	return Response.json({
		content: [{ type: "text", text }],
		stop_reason: stopReason,
		usage: { input_tokens: 500, output_tokens: outputTokens },
	});
}

function input(prompt: string) {
	return {
		prompt,
		templateName: "Starter",
		existingPaths: [],
		readExisting: async () => null,
	};
}

// The planner request has max_tokens 16000. Other calls in the same test would be a bug, so the mock fails loudly.
function mockPlanner(replies: (() => Response | Promise<Response>)[]) {
	const fetchMock = vi.fn(async () => {
		const next = replies.shift();
		if (!next) throw new Error("Unexpected extra model request.");
		return next();
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function loggedEvents(spy: ReturnType<typeof vi.spyOn>) {
	return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("planner failure handling", () => {
	it("returns a plan with one model call and logs the token usage", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const fetchMock = mockPlanner([() => modelReply(JSON.stringify(VALID_PLAN))]);

		const plan = await planApp(API_KEY, input("Build a wallet"));

		expect(plan.files.map((file) => file.path)).toEqual(["src/App.tsx"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const events = loggedEvents(info);
		const call = events.find((event) => event.event === "ai_call" && event.label === "plan");
		expect(call).toMatchObject({ outcome: "completed", stopReason: "end_turn", outputTokens: 1234, inputTokens: 500 });
		expect(events.some((event) => event.event === "app_plan_completed" && event.files === 1)).toBe(true);
	});

	it("sends the complete prompt to the planner without truncating it", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const prompt = `Full-stack expense tracker. ${"Each screen has loading, empty and error states. ".repeat(300)}`;
		const fetchMock = mockPlanner([() => modelReply(JSON.stringify(VALID_PLAN))]);

		await planApp(API_KEY, input(prompt));

		const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { messages: { content: string }[]; max_tokens: number };
		expect(sent.messages[0].content).toBe(prompt);
		expect(sent.max_tokens).toBe(16000);
	});

	it("reports a truncated plan as a truncation, once, without a duplicate request", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const fetchMock = mockPlanner([() => modelReply('{"summary":"cut', "max_tokens", 16000)]);

		const error = await planApp(API_KEY, input("Build a wallet")).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AiGenerationError);
		expect(classifyFailure(error)).toBe("truncated");
		expect((error as Error).message).toContain("output limit");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const call = loggedEvents(info).find((event) => event.event === "ai_call");
		expect(call).toMatchObject({ outcome: "completed", stopReason: "max_tokens", outputTokens: 16000 });
	});

	it("reports text that is not JSON as invalid output", async () => {
		const fetchMock = mockPlanner([() => modelReply("I cannot help with that.")]);
		const error = await planApp(API_KEY, input("Build a wallet")).catch((caught: unknown) => caught);
		expect(classifyFailure(error)).toBe("invalid_output");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("rejects a plan whose file path cannot be saved", async () => {
		const unsafe = { ...VALID_PLAN, files: [{ ...VALID_PLAN.files[0], path: "../secrets.env" }] };
		mockPlanner([() => modelReply(JSON.stringify(unsafe))]);
		const error = await planApp(API_KEY, input("Build a wallet")).catch((caught: unknown) => caught);
		expect(classifyFailure(error)).toBe("invalid_output");
		expect((error as Error).message).toContain("cannot be saved");
	});

	it("reports a model timeout as a timeout and does not retry it", async () => {
		const fetchMock = mockPlanner([
			() => {
				throw new DOMException("The operation timed out.", "TimeoutError");
			},
		]);
		const error = await planApp(API_KEY, input("Build a wallet")).catch((caught: unknown) => caught);
		expect(classifyFailure(error)).toBe("timeout");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("retries a rate-limited planner call once and then uses the plan", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const fetchMock = mockPlanner([
			() => new Response("busy", { status: 429, headers: { "retry-after": "0" } }),
			() => modelReply(JSON.stringify(VALID_PLAN)),
		]);

		const plan = await planApp(API_KEY, input("Build a wallet"));

		expect(plan.files).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(loggedEvents(info).some((event) => event.outcome === "retry_status" && event.status === 429)).toBe(true);
	});

	it("stops after the rate-limit retry budget instead of retrying forever", async () => {
		const fetchMock = mockPlanner(
			Array.from({ length: 4 }, () => () => new Response("busy", { status: 429, headers: { "retry-after": "0" } })),
		);
		const error = await planApp(API_KEY, input("Build a wallet")).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	it("gives each failure reason its own user-facing message", () => {
		const reasons = [
			"truncated",
			"timeout",
			"network",
			"http",
			"rate_limited",
			"invalid_output",
			"validation_failed",
			"budget_exceeded",
			"conflict",
			"cancelled",
			"unknown",
		] as const;
		const messages = reasons.map((reason) => plannerFailureSummary(reason));
		expect(new Set(messages).size).toBe(reasons.length);
		expect(classifyFailure(new DOMException("x", "AbortError"))).toBe("cancelled");
		expect(classifyFailure(new TypeError("fetch failed"))).toBe("network");
	});

	it("classifies non-retryable HTTP errors as http and logs the failed call", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const fetchMock = mockPlanner([() => new Response("bad request", { status: 400 })]);

		const error = await planApp(API_KEY, input("Build a wallet")).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(AiGenerationError);
		expect(classifyFailure(error)).toBe("http");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const call = loggedEvents(info).find((event) => event.event === "ai_call");
		expect(call).toMatchObject({ outcome: "http_error", status: 400 });
	});

	it("preserves mode and images if fallback single-pass generation is invoked", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const bodies: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
			bodies.push(parsed);
			if (bodies.length === 1) {
				return modelReply('{"summary":"cut', "max_tokens", 16000);
			}
			const payload = JSON.stringify({
				summary: "Frontend widget",
				upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return <main>Ok</main>; }" }],
				deletePaths: [],
			});
			const sse = [
				`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: payload } })}\n\n`,
				`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
			].join("");
			return new Response(sse, { headers: { "content-type": "text/event-stream" } });
		});
		vi.stubGlobal("fetch", fetchMock);

		const result = await generateAppChangesInParallel(API_KEY, {
			prompt: "Build this UI",
			templateName: "React",
			existingPaths: ["src/App.tsx"],
			mode: "frontend",
			images: [{ mediaType: "image/png", data: "AAAA" }],
			readExisting: async () => null,
		});

		expect(result.upsertFiles).toHaveLength(1);
		const fallbackCall = bodies[1];
		expect(String(fallbackCall.system)).toContain("src/App.tsx is the entry point");
		expect(String(fallbackCall.system)).not.toContain("POST /api/auth/signup");
		const fallbackMessages = fallbackCall.messages as Array<{ content: Array<{ type: string }> }>;
		expect(fallbackMessages[0].content[0]).toMatchObject({ type: "image" });
	});

	it("retries repeated network failures up to attempt budget using mocked timers", async () => {
		vi.useFakeTimers();
		try {
			const info = vi.spyOn(console, "info").mockImplementation(() => {});
			let retryHookCount = 0;
			const fetchMock = vi.fn(async () => {
				throw new TypeError("fetch failed");
			});
			vi.stubGlobal("fetch", fetchMock);

			const promise = planApp(API_KEY, {
				...input("Build a wallet"),
				onRetryAttempt: () => {
					retryHookCount++;
				},
			}).catch((caught: unknown) => caught);

			// Advance mock timers past all backoff windows without real wall delay.
			await vi.advanceTimersByTimeAsync(60_000);
			const error = await promise;

			expect(classifyFailure(error)).toBe("network");
			expect(fetchMock).toHaveBeenCalledTimes(4);
			expect(retryHookCount).toBe(3);
			const events = loggedEvents(info).filter((e) => e.event === "ai_call");
			expect(events.filter((e) => e.outcome === "retry_network")).toHaveLength(3);
			expect(events.filter((e) => e.outcome === "request_failed")).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("retries exponential backoff for rate limits without Retry-After under mocked timers", async () => {
		vi.useFakeTimers();
		try {
			vi.spyOn(console, "info").mockImplementation(() => {});
			let calls = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => {
					calls++;
					if (calls <= 2) return new Response("rate limited", { status: 429 });
					return modelReply(JSON.stringify(VALID_PLAN));
				}),
			);

			const promise = planApp(API_KEY, input("Build a wallet"));
			await vi.advanceTimersByTimeAsync(30_000);
			const plan = await promise;

			expect(plan.files).toHaveLength(1);
			expect(calls).toBe(3);
		} finally {
			vi.useRealTimers();
		}
	});
});
