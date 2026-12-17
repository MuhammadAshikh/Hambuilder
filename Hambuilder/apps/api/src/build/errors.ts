// A build error the user can act on. The message is shown to the user as-is.
export class BuildFailedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BuildFailedError";
	}
}
