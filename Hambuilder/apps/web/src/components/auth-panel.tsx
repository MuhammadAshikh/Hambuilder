import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { signIn, signUp } from "../lib/api";
import { Button } from "./ui/button";

const inputClass =
	"mt-1 block w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500";

type Mode = "signin" | "signup";

export function AuthPanel({ onSignedIn }: { onSignedIn: () => void }) {
	const [mode, setMode] = useState<Mode>("signin");
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [pendingVerification, setPendingVerification] = useState<string | null>(null);

	const submit = useMutation({
		mutationFn: async () => {
			if (mode === "signup") {
				await signUp(name.trim(), email.trim(), password);
				return { verificationEmail: email.trim() };
			}

			await signIn(email.trim(), password);
			return null;
		},
		onSuccess: (result) => {
			if (result?.verificationEmail) {
				setPendingVerification(result.verificationEmail);
				setPassword("");
				return;
			}
			onSignedIn();
		},
	});

	function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		submit.mutate();
	}

	if (pendingVerification) {
		return (
			<section aria-labelledby="auth-title" className="rounded-2xl border border-zinc-800 bg-zinc-900/90 p-8 shadow-2xl">
				<h1 id="auth-title" className="text-2xl font-semibold tracking-tight text-green-950">
					Check your email
				</h1>
				<p className="mt-3 text-sm leading-6 text-zinc-400">
					We sent a verification link to <strong className="text-zinc-200">{pendingVerification}</strong>. Open it, then sign in
					here.
				</p>
				<Button
					type="button"
					variant="outline"
					className="mt-6 w-full border-zinc-700 bg-zinc-800 text-zinc-100 hover:bg-zinc-700"
					onClick={() => {
						setPendingVerification(null);
						setMode("signin");
					}}
				>
					Back to sign in
				</Button>
			</section>
		);
	}

	const isSignUp = mode === "signup";

	return (
		<section aria-labelledby="auth-title" className="rounded-2xl border border-zinc-800 bg-zinc-900/90 p-8 shadow-2xl">
			<h1 id="auth-title" className="text-2xl font-semibold tracking-tight text-green-950">
				{isSignUp ? "Create your account" : "Sign in to Hambuilder"}
			</h1>
			<p className="mt-2 text-sm text-zinc-400">
				{isSignUp
					? "Choose any password you like."
					: "Use the email and password for your account."}
			</p>

			<form className="mt-6 space-y-4" onSubmit={handleSubmit}>
				{isSignUp && (
					<label className="block text-sm font-medium text-zinc-300">
						Name
						<input
							required
							autoComplete="name"
							value={name}
							onChange={(event) => setName(event.target.value)}
							className={inputClass}
						/>
					</label>
				)}
				<label className="block text-sm font-medium text-zinc-300">
					Email
					<input
						required
						type="email"
						autoComplete="email"
						value={email}
						onChange={(event) => setEmail(event.target.value)}
						className={inputClass}
					/>
				</label>
				<div>
					<label htmlFor="auth-password" className="block text-sm font-medium text-zinc-300">
						Password
					</label>
					<div className="relative">
						<input
							required
							id="auth-password"
							type={showPassword ? "text" : "password"}
							maxLength={128}
							autoComplete={isSignUp ? "new-password" : "current-password"}
							value={password}
							onChange={(event) => setPassword(event.target.value)}
							className={`${inputClass} pr-20`}
						/>
						<button
							type="button"
							className="absolute inset-y-0 right-3 text-sm font-bold text-indigo-400 hover:underline"
							aria-label={showPassword ? "Hide password" : "Show password"}
							onClick={() => setShowPassword((visible) => !visible)}
						>
							{showPassword ? "Hide" : "Show"}
						</button>
					</div>
				</div>

				{submit.isError && (
					<div role="alert" className="rounded-lg bg-rose-950/70 px-3 py-2 text-sm text-rose-200">
						{submit.error.message}
					</div>
				)}

				<Button type="submit" className="w-full" disabled={submit.isPending}>
					{submit.isPending ? "Working…" : isSignUp ? "Create account" : "Sign in"}
				</Button>
			</form>

			<button
				type="button"
				className="mt-5 w-full text-center text-sm text-indigo-400 hover:underline"
				onClick={() => {
					submit.reset();
					setMode(isSignUp ? "signin" : "signup");
				}}
			>
				{isSignUp ? "Already have an account? Sign in" : "New here? Create an account"}
			</button>
		</section>
	);
}
