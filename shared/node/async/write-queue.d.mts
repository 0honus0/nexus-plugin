export class WriteQueue {
	run<Result>(signal: AbortSignal, write: () => Promise<Result>): Promise<Result>;
}
