import { effectScope, nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import type { PluginContextApi } from 'nexus-terminal/browser';
import type { SessionTransport } from '../src/browser/use-session-transport';
import { useSshRecovery } from '../src/browser/use-ssh-recovery';

function fixture() {
	const scope = effectScope();
	const lifetime = new AbortController();
	const active = ref(true);
	const available = ref(true);
	const attached = ref(true);
	const lost = ref(false);
	const request = vi.fn();
	const recovery = scope.run(() =>
		useSshRecovery(
			{ signal: lifetime.signal, app: { http: { json: request } } } as unknown as PluginContextApi,
			'fixture',
			lifetime.signal,
			() => active.value,
			{ attached, sshLost: lost } as SessionTransport,
			() => available.value,
		),
	)!;

	return { scope, lifetime, active, available, attached, lost, request, recovery };
}

it('separates browser attachment recovery from bounded SSH retries and permits early manual retry', async () => {
	const f = fixture();
	vi.useFakeTimers();
	try {
		f.request.mockRejectedValue({ code: 'SSH_CONNECTION_REFUSED' });
		f.attached.value = false;
		await vi.advanceTimersByTimeAsync(20000);
		expect(f.request).not.toHaveBeenCalled();
		f.attached.value = true;
		f.lost.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(1999);
		expect(f.request).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(f.request).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(4000);
		expect(f.request).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(8000);
		expect(f.request).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.request).toHaveBeenCalledTimes(3);
		expect(f.recovery.phase.value).toBe('failed');
		f.recovery.retry();
		expect(f.request).toHaveBeenCalledTimes(4);
		expect(JSON.parse(f.request.mock.lastCall![2].body)).toEqual({ manual: true });
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});

it('pauses automatic SSH retries while hidden or offline and cancels an interrupted dial', async () => {
	const f = fixture();
	vi.useFakeTimers();
	try {
		const interrupted = Promise.withResolvers<unknown>();
		f.request.mockReturnValueOnce(interrupted.promise).mockRejectedValue({ code: 'SSH_CONNECTION_REFUSED' });
		f.lost.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(1000);
		f.available.value = false;
		await vi.advanceTimersByTimeAsync(60000);
		expect(f.request).not.toHaveBeenCalled();

		f.available.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(2000);
		expect(f.request).toHaveBeenCalledOnce();
		const { signal } = f.request.mock.lastCall![2];
		f.available.value = false;
		await nextTick();
		expect(signal.aborted).toBe(true);
		interrupted.reject({ code: 'SSH_AUTHENTICATION_FAILED' });
		await vi.advanceTimersByTimeAsync(60000);
		expect(f.request).toHaveBeenCalledOnce();
		expect(f.recovery.failure.value).toBeUndefined();

		f.available.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(2000);
		expect(f.request).toHaveBeenCalledTimes(2);
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});

it('grants a new bounded retry window after returning from an unavailable page', async () => {
	const f = fixture();
	vi.useFakeTimers();
	try {
		f.request.mockRejectedValue({ code: 'ERR_NETWORK' });
		f.lost.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(60000);
		expect(f.request).toHaveBeenCalledTimes(3);
		f.active.value = false;
		await nextTick();
		f.active.value = true;
		await vi.advanceTimersByTimeAsync(60000);
		expect(f.request).toHaveBeenCalledTimes(3);

		f.available.value = false;
		await vi.advanceTimersByTimeAsync(60000);
		expect(f.request).toHaveBeenCalledTimes(3);
		f.available.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(60000);
		expect(f.request).toHaveBeenCalledTimes(6);
		expect(f.recovery.phase.value).toBe('failed');
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});

it('cancels pending recovery on another tab and ignores a late host confirmation', async () => {
	const f = fixture();
	vi.useFakeTimers();
	try {
		const late = Promise.withResolvers<unknown>();
		f.request.mockReturnValueOnce(late.promise);
		f.lost.value = true;
		await nextTick();
		f.recovery.retry();
		f.recovery.retry();
		expect(f.request).toHaveBeenCalledOnce();
		const signal: AbortSignal = f.request.mock.lastCall![2].signal;
		f.active.value = false;
		await nextTick();
		expect(signal.aborted).toBe(true);
		late.resolve({ result: { state: 'confirm-host', fingerprint: 'SHA256:' + 'a'.repeat(43) } });
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.recovery.host.value).toBeUndefined();
		expect(f.request).toHaveBeenCalledOnce();
		f.active.value = true;
		await nextTick();
		f.recovery.cancel();
		f.available.value = false;
		await nextTick();
		f.available.value = true;
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.request).toHaveBeenCalledOnce();
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});

it('stops on authentication errors and collects explicit host trust without restarting automatically', async () => {
	const f = fixture();
	vi.useFakeTimers();
	try {
		f.request.mockRejectedValueOnce({ code: 'SSH_AUTHENTICATION_FAILED' });
		f.lost.value = true;
		await nextTick();
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.request).toHaveBeenCalledOnce();
		expect(f.recovery.failure.value).toBe('SSH_AUTHENTICATION_FAILED');
		f.available.value = false;
		await nextTick();
		f.available.value = true;
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.request).toHaveBeenCalledOnce();

		const fingerprint = 'SHA256:' + 'a'.repeat(43);
		const connectionId = '9c30465a-28a2-48ea-996b-f7ac0fd48629';
		f.request.mockResolvedValueOnce({
			result: { state: 'confirm-host', fingerprint, jump: { connectionId, host: 'jump.test', port: 22 } },
		});
		f.recovery.retry();
		await vi.advanceTimersByTimeAsync(0);
		expect(f.recovery.host.value?.jump?.host).toBe('jump.test');
		expect(f.recovery.canRetry.value).toBe(false);
		f.available.value = false;
		await nextTick();
		f.available.value = true;
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.request).toHaveBeenCalledTimes(2);
		expect(f.recovery.host.value?.jump?.host).toBe('jump.test');
		f.request.mockResolvedValueOnce({ result: { state: 'reconnected' } });
		f.recovery.confirm();
		expect(JSON.parse(f.request.mock.lastCall![2].body)).toEqual({
			manual: true,
			jumpHostFingerprints: { [connectionId]: fingerprint },
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(f.recovery.phase.value).toBe('dialing');
		f.lost.value = false;
		await nextTick();
		expect(f.recovery.phase.value).toBe('idle');
	} finally {
		f.scope.stop();
		vi.useRealTimers();
	}
});
