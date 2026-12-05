import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "./ui/button";

type Session = { user: { name: string; email: string } } | null;
type LinkedAccount = { providerId: string };

async function requestJson(path: string, init?: RequestInit): Promise<unknown> {
	const response = await fetch(path, init);
	if (!response.ok) {
		let serverMessage = "";
		try {
			const body = await response.json();
			if (isRecord(body)) {
				if (typeof body.message === "string") serverMessage = body.message;
				else if (typeof body.error === "string") serverMessage = body.error;
			}
		} catch {
			// Keep the generic response for non-JSON provider failures.
		}
		throw new Error(serverMessage || `Request failed (HTTP ${response.status}).`);
	}
	return response.json();
}

async function postJson(path: string, body: object): Promise<unknown> {
	return requestJson(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function getApiError(error: unknown): string {
	if (error instanceof Error && error.message !== "Request failed (HTTP 400)." && error.message !== "Request failed (HTTP 403)." && error.message !== "Request failed (HTTP 503).") {
		return error.message;
	}
	return "Authentication failed. Check your details and try again.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

async function getSession(): Promise<Session> {
	const value = await requestJson("/api/auth/get-session");
	if (value === null) return null;
	if (
		!isRecord(value) ||
		!isRecord(value.user) ||
		typeof value.user.name !== "string" ||
		typeof value.user.email !== "string"
	) {
		throw new Error("The server returned an invalid session.");
	}
	return { user: { name: value.user.name, email: value.user.email } };
}

async function getAccounts(): Promise<LinkedAccount[]> {
	const value = await requestJson("/api/auth/list-accounts");
	if (!Array.isArray(value) || !value.every((account: unknown) =>
		isRecord(account) && typeof account.providerId === "string"
	)) {
		throw new Error("The server returned an invalid account list.");
	}
	return value.map((account) => ({ providerId: account.providerId }));
}

export function GitHubAccount() {
	if (
		window.location.hostname === "127.0.0.1" &&
		window.location.port === "8787"
	) {
		return (
			<section aria-labelledby="account-title" className="mt-8 rounded-xl border border-slate-200 bg-white p-5">
				<h2 id="account-title" className="text-lg font-semibold">Your account</h2>
				<p role="alert" className="mt-3 text-sm text-rose-700">
					This is the local API address. To sign in or create an account, start
					both servers with <code>npm run dev</code> and open{" "}
					<a className="underline" href="http://127.0.0.1:5173/">http://127.0.0.1:5173/</a>.
				</p>
			</section>
		);
	}

	return <AccountForm />;
}

function AccountForm() {
	const queryClient = useQueryClient();
	const session = useQuery({ queryKey: ["session"], queryFn: getSession, retry: false });
	const accounts = useQuery({
		queryKey: ["linked-accounts"],
		queryFn: getAccounts,
		enabled: !!session.data,
		retry: false,
	});
	const [signUp, setSignUp] = useState(false);
	const [busy, setBusy] = useState(false);
	const [verificationPending, setVerificationPending] = useState(false);
	const [message, setMessage] = useState(() =>
		new URLSearchParams(window.location.search).get("github_link") === "error"
			? "GitHub linking failed. Check that your verified GitHub email matches your Hambuilder email."
			: "",
	);

	async function submitAuth(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);
		setMessage("");
		setVerificationPending(false);
		const form = new FormData(event.currentTarget);
		const body = {
			email: String(form.get("email") ?? ""),
			password: String(form.get("password") ?? ""),
			...(signUp ? { name: String(form.get("name") ?? ""), callbackURL: "/" } : {}),
		};
		try {
			await postJson(`/api/auth/${signUp ? "sign-up" : "sign-in"}/email`, body);
			await queryClient.invalidateQueries({ queryKey: ["session"] });
			if (signUp) {
				setVerificationPending(true);
				setMessage(
					window.location.hostname === "127.0.0.1" && window.location.port === "5173"
						? "Account created. Better Auth sent the verification link to Wrangler's local email output. Open it before signing in."
						: "Account created. Better Auth sent a verification link to your email. Open it before signing in.",
				);
			}
		} catch (error) {
			setMessage(getApiError(error));
		} finally {
			setBusy(false);
		}
	}

	async function connectGitHub() {
		setBusy(true);
		setMessage("");
		try {
			const result = await postJson("/api/auth/link-social", {
				provider: "github",
				callbackURL: "/",
				errorCallbackURL: "/?github_link=error",
				disableRedirect: true,
			});
			if (!isRecord(result) || typeof result.url !== "string") {
				throw new Error("Invalid authorization URL.");
			}
			const url = new URL(result.url);
			if (url.origin !== "https://github.com" || url.pathname !== "/login/oauth/authorize") {
				throw new Error("Untrusted authorization URL.");
			}
			window.location.assign(url.href);
		} catch {
			setMessage("Could not start GitHub linking. Check that the OAuth app is configured and try again.");
			setBusy(false);
		}
	}

	async function signOut() {
		setBusy(true);
		setMessage("");
		try {
			await postJson("/api/auth/sign-out", {});
			queryClient.removeQueries({ queryKey: ["linked-accounts"] });
			await queryClient.invalidateQueries({ queryKey: ["session"] });
		} catch {
			setMessage("Could not sign out. Please try again.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<section aria-labelledby="account-title" className="mt-8 rounded-xl border border-slate-200 bg-white p-5">
			<h2 id="account-title" className="text-lg font-semibold">Your account</h2>
			{session.isPending && <p className="mt-2 text-sm text-slate-500">Checking your session...</p>}
			{session.isError && <p role="alert" className="mt-2 text-sm text-rose-700">Could not check your session. Start the API and refresh.</p>}
			{session.isSuccess && !session.data && (
				<form onSubmit={submitAuth} className="mt-4 flex max-w-sm flex-col gap-3">
					{signUp && (
						<label className="text-sm">Name
							<input className="mt-1 w-full rounded border border-slate-300 px-3 py-2" name="name" required autoComplete="name" />
						</label>
					)}
					<label className="text-sm">Email
						<input className="mt-1 w-full rounded border border-slate-300 px-3 py-2" name="email" type="email" required autoComplete="email" />
					</label>
					<label className="text-sm">Password
						<input className="mt-1 w-full rounded border border-slate-300 px-3 py-2" name="password" type="password" required minLength={12} maxLength={128} autoComplete={signUp ? "new-password" : "current-password"} />
					</label>
					<div className="flex items-center gap-3">
						<Button type="submit" disabled={busy}>{signUp ? "Create account" : "Sign in"}</Button>
						<button type="button" className="text-sm text-indigo-700 underline" onClick={() => { setSignUp(!signUp); setMessage(""); }}>
							{signUp ? "Sign in instead" : "Create account"}
						</button>
					</div>
				</form>
			)}
			{session.data && (
				<div className="mt-3 space-y-3 text-sm text-slate-600">
					<p>Signed in as {session.data.user.email}.</p>
					{accounts.isPending && <p>Checking linked accounts...</p>}
					{accounts.isError && <p role="alert" className="text-rose-700">Could not load linked accounts.</p>}
					{accounts.data && (
						accounts.data.some((account) => account.providerId === "github") ? (
							<p>GitHub account connected.</p>
						) : (
							<div>
								<Button type="button" disabled={busy} onClick={connectGitHub}>Connect GitHub</Button>
								<p className="mt-2">Your verified GitHub email must match your Hambuilder email.</p>
							</div>
						)
					)}
					<p>Connecting GitHub does not yet enable Copilot generation.</p>
					<button type="button" className="text-indigo-700 underline" disabled={busy} onClick={signOut}>Sign out</button>
				</div>
			)}
			{message && (
				<div
					role="status"
					className={
						verificationPending
							? "mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800"
							: "mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-700"
					}
				>
					{verificationPending && <span className="mr-2 font-semibold">Verification required</span>}
					{message}
				</div>
			)}
		</section>
	);
}
