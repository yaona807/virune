// Only written task parameters and inert input values are used for the oracle.
// The compiler, candidate bodies and measurements are not oracle inputs.

export function requirement(t) {
	const { batch: b, hold: h } = t;
	const rules = {
		limit: 'Use the smaller of x and y.',
		bundle: 'Use the largest multiple of ' + b + ' that fits both x and y.',
		buffer: 'Keep ' + h + ' in stock. Allocate at most x from the rest.',
		transfer: 'Use x if it fits in y. Otherwise book only the shortfall x minus y.',
		bonus: 'Use x plus ' + h + ' when x is at least ' + b + ', else x. If that whole amount exceeds y, book nothing.',
		round: 'Round x up to a multiple of ' + b + '. If this exceeds y, use the largest multiple of ' + b + ' within y.',
		split: 'Use x if it fits in y. Otherwise use y plus one unit per complete group of ' + b + ' in the shortfall.',
		inspect: 'If x exceeds y, book nothing. Otherwise use x if y minus x is divisible by ' + b + ', else x minus one.',
	};
	const outcomes = {
		positive: 'Return the amount on z > 0, -4 on z = 0 and -3 on error.',
		echo: 'Return ten times the amount plus z on success, -3 on error.',
		flag: 'Return the amount only when z = 1, -4 on another success code and -3 on error.',
		tolerant: 'On success or error return the amount. Still attempt book exactly once and handle both outcomes.',
	};
	const range = 'If x is outside the inclusive range ' + t.start + '..' + t.end + ', return 0.';
	const load = 'Call stock() once for y. Return -2 on failure and -5 on negative y.';
	return [
		'Replace only the body of read. Use the given API. No notify or preview calls. Handle results without discard.',
		'Request x ranges from -2..24, stock y from -1..14, receipt z is 0, 1, 2 or 7. Each operation can also fail.',
		'In this exact order, stop on return. No additional calls to the adapter.',
		'Call request() once for x. Return -1 on failure.',
		...(t.query === 'early' ? [range, load] : [load, range]),
		rules[t.family],
		'If nothing is bookable (amount <= 0) return 0 without booking. Otherwise call book(amount) once for z.',
		outcomes[t.receipt],
	].join('\n');
}

function units({ family, batch, hold }, x, y) {
	switch (family) {
		case 'limit': return Math.min(x, y);
		case 'bundle': return Math.floor(Math.min(x, y) / batch) * batch;
		case 'buffer': return Math.min(x, Math.max(0, y - hold));
		case 'transfer': return x - (x > y ? y : 0);
		case 'bonus': {
			const q = x + (x < batch ? 0 : hold);
			return q > y ? 0 : q;
		}
		case 'round': return Math.min(Math.ceil(x / batch), Math.floor(y / batch)) * batch;
		case 'split': return Math.min(x, y) + Math.floor(Math.max(x - y, 0) / batch);
		case 'inspect': return x > y ? 0 : x - Number((y - x) % batch !== 0);
		default: throw new Error('Unknown business rule');
	}
}

export function oracle(t, [x, y, z]) {
	const calls = [['request']];
	const done = value => ({ value, calls, threw: false });
	if (x === null) return done(-1);
	const valid = x >= t.start && x <= t.end;
	if (!valid && t.query === 'early') return done(0);
	calls.push(['stock']);
	if (y === null) return done(-2);
	if (y < 0) return done(-5);
	if (!valid) return done(0);
	const q = units(t, x, y);
	if (q <= 0) return done(0);
	calls.push(['book', q]);
	if (t.receipt === 'tolerant') return done(q);
	if (z === null) return done(-3);
	switch (t.receipt) {
		case 'echo': return done(q * 10 + z);
		case 'flag': return done(z === 1 ? q : -4);
		case 'positive': return done(z > 0 ? q : -4);
		default: throw new Error('Unknown receipt policy');
	}
}
