/** The registration this runtime owns, and how to withdraw it. Kept until withdrawal succeeds, so it can be retried. */
export function registrationLifecycle() {
	let owned: ((signal?: AbortSignal) => Promise<void>) | undefined;
	let cleaning: Promise<void> | undefined;
	return {
		get registered() {
			return owned !== undefined;
		},
		own(withdraw: (signal?: AbortSignal) => Promise<void>) {
			if (owned) throw new Error("This session is already registered");
			owned = withdraw;
		},
		deregister(signal?: AbortSignal): Promise<void> {
			if (cleaning) return cleaning;
			if (!owned) return Promise.resolve();
			cleaning = owned(signal)
				.then(() => {
					owned = undefined;
				})
				.finally(() => {
					cleaning = undefined;
				});
			return cleaning;
		},
	};
}
