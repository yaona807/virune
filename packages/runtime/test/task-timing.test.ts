import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import {
	durationHours, durationMilliseconds, durationMinutes, durationSeconds, durationToMilliseconds,
	rootTaskContext, sleep, TaskCancelledError, taskSleepBuiltin, taskTimeoutBuiltin, TaskTimeoutError, VirunePanic,
} from '../src/index.js';

const maxDelay = 2_147_483_647;

test('Task.sleep keeps every host timer in range until the entire duration elapses', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const schedule = t.mock.method(globalThis, 'setTimeout');
	const delays = () => schedule.mock.calls.map(call => call.arguments[1]);
	const context = rootTaskContext();
	const delay = durationMilliseconds(2 * maxDelay + 37);
	const pending = taskSleepBuiltin(delay, context);
	assert.deepEqual(delays(), [maxDelay]);
	t.mock.timers.tick(maxDelay);
	await Promise.resolve();
	assert.deepEqual(delays(), [maxDelay, maxDelay]);
	t.mock.timers.tick(maxDelay);
	await Promise.resolve();
	assert.deepEqual(delays(), [maxDelay, maxDelay, 37]);
	t.mock.timers.tick(36);
	assert.equal(getEventListeners(context.signal, 'abort').length, 1);
	t.mock.timers.tick(1);
	await pending;
	assert.equal(getEventListeners(context.signal, 'abort').length, 0);
});

test('cancelling a long sleep clears the active timer and prevents further scheduling', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const schedule = t.mock.method(globalThis, 'setTimeout');
	const clear = t.mock.method(globalThis, 'clearTimeout');
	const controller = new AbortController();
	const pending = sleep(rootTaskContext(controller.signal), durationHours(1_200));
	t.mock.timers.tick(maxDelay);
	await Promise.resolve();
	assert.equal(schedule.mock.callCount(), 2);
	const reason = new Error('stopped');
	controller.abort(reason);
	await assert.rejects(pending, error => error instanceof TaskCancelledError && error.reason === reason);
	assert.deepEqual(clear.mock.calls.map(call => call.arguments[0]), [schedule.mock.calls[1]!.result]);
	assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
	t.mock.timers.tick(2 * maxDelay);
	assert.equal(schedule.mock.callCount(), 2);
});

test('cancellation between timer callbacks stops a long sleep before rearming', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const schedule = t.mock.method(globalThis, 'setTimeout');
	const controller = new AbortController();
	const pending = sleep(rootTaskContext(controller.signal), durationMilliseconds(maxDelay + 1));
	t.mock.timers.tick(maxDelay);
	controller.abort('stop');
	await assert.rejects(pending, error => error instanceof TaskCancelledError && error.reason === 'stop');
	assert.equal(schedule.mock.callCount(), 1);
	assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('sleep rejects invalid delays before scheduling and honors prior cancellation', async t => {
	const schedule = t.mock.method(globalThis, 'setTimeout', () => { throw new Error('unexpected timer'); });
	const context = rootTaskContext();
	for (const milliseconds of [-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
		await assert.rejects(sleep(context, { milliseconds }), RangeError);
	}
	const cancelled = rootTaskContext(AbortSignal.abort('stopped'));
	await assert.rejects(sleep(cancelled, durationHours(600)), TaskCancelledError);
	assert.equal(schedule.mock.callCount(), 0);
	assert.equal(getEventListeners(context.signal, 'abort').length, 0);
});

test('Duration conversions keep milliseconds inside the safe Int range', () => {
	for (const [make, scale] of [[durationMilliseconds, 1], [durationSeconds, 1_000],
		[durationMinutes, 60_000], [durationHours, 3_600_000]] as const) {
		const limit = Math.floor(Number.MAX_SAFE_INTEGER / scale);
		assert.equal(durationToMilliseconds(make(limit)), limit * scale);
		assert.throws(() => make(limit + 1), VirunePanic);
	}
});

test('Task.timeout treats a parent deadline as cancellation even for equal durations', async () => {
	const controller = new AbortController();
	const context = rootTaskContext(controller.signal);
	const reason = new TaskTimeoutError(50);
	const pending = taskTimeoutBuiltin(durationMilliseconds(50), async child => {
		controller.abort(reason);
		return child.signal.aborted;
	}, context);
	await assert.rejects(pending, error => error instanceof TaskCancelledError && error.reason === reason);
	assert.equal(getEventListeners(context.signal, 'abort').length, 0);
});

test('only the enclosing timeout handles its deadline after nested cleanup', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const context = rootTaskContext();
	const trace: string[] = [];
	let rejection: unknown;
	const result = await taskTimeoutBuiltin(durationMilliseconds(5), async parent => {
		try {
			const childResult = await taskTimeoutBuiltin(durationMilliseconds(40), async child => {
				const pending = sleep(child, durationMilliseconds(100));
				t.mock.timers.tick(5);
				try { await pending; }
				finally { trace.push('cleanup'); }
				return 42;
			}, parent);
			trace.push(childResult.$tag);
			return 0;
		} catch (error) {
			rejection = error;
			throw error;
		}
	}, context);
	assert.equal(result.$tag, 'Err');
	assert.equal(result.$values[0].milliseconds, 5);
	assert.deepEqual(trace, ['cleanup']);
	assert.ok(rejection instanceof TaskCancelledError);
	assert.equal(rejection.reason, result.$values[0]);
	assert.equal(getEventListeners(context.signal, 'abort').length, 0);
});

test('a timeout cancelled before dispatch does not start its operation', async () => {
	const controller = new AbortController();
	const reason = new Error('cancelled before dispatch');
	let calls = 0;
	const pending = taskTimeoutBuiltin(durationMilliseconds(50), async () => ++calls, rootTaskContext(controller.signal));
	controller.abort(reason);
	await assert.rejects(pending, error => error instanceof TaskCancelledError && error.reason === reason);
	assert.equal(calls, 0);
	assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('sleep observes cancellation triggered while reading a structural Duration', async t => {
	const controller = new AbortController();
	const reason = new Error('cancelled during duration read');
	const schedule = t.mock.method(globalThis, 'setTimeout', () => { throw new Error('unexpected timer'); });
	const duration = {
		get milliseconds() {
			controller.abort(reason);
			return maxDelay + 1;
		},
	};
	await assert.rejects(taskSleepBuiltin(duration, rootTaskContext(controller.signal)), error => error instanceof TaskCancelledError && error.reason === reason);
	assert.equal(schedule.mock.callCount(), 0);
	assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('sleep handles an abort between scheduling and subscribing', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const controller = new AbortController();
	const reason = new Error('cancelled while scheduling');
	const timers = globalThis.setTimeout;
	const clear = t.mock.method(globalThis, 'clearTimeout');
	const schedule = t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay?: number) => {
		controller.abort(reason);
		return timers(callback, delay);
	});
	await assert.rejects(sleep(rootTaskContext(controller.signal), durationMilliseconds(maxDelay + 1)),
		error => error instanceof TaskCancelledError && error.reason === reason);
	assert.equal(schedule.mock.callCount(), 1);
	assert.deepEqual(clear.mock.calls.map(call => call.arguments[0]), [schedule.mock.calls[0]!.result]);
	assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});
