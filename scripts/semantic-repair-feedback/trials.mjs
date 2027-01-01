import assert from 'node:assert/strict';

const integers = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => i + lo);
export const smoke = [[3, 6, 1], [8, 4, 0], [null, 4, 1], [12, 9, null]];
export const domain = [...integers(-2, 24), null].flatMap(x =>
	[...integers(-1, 14), null].flatMap(y => [0, 1, 2, 7, null].map(z => [x, y, z])));
assert.equal(domain.length, 2380);
