// An error the preview answers with a status code, shown to the user as its message.
export class LocalApiError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "LocalApiError";
		this.status = status;
	}
}
