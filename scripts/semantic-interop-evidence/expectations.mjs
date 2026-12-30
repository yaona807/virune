// Hand-written labels. Never consulted by the compiler observer.
// A letter identifies BOTH the request and the intended locator (see table).
// Repetition counts declarations, not how often module code runs.
export const slots = {
	a: ['evidence-a', 'evidence-a/one.mjs'],
	b: ['evidence-a', 'evidence-a/two.mjs'],
	c: ['evidence-a', 'evidence-a/three.cjs'],
	d: ['evidence-b', 'evidence-b/one.mjs'],
	i: ['evidence-a', 'evidence-a/index.js'],
	e: ['evidence-a', 'evidence-a/entry.js'],
	l: ['evidence-a', 'evidence-a/lib/index.js'],
	n: ['evidence-a', 'evidence-a/lib/entry.js'],
	r: ['./library.js', 'evidence-host/src/library.js'],
	p: ['node:path', 'node:path'],
	q: ['path', 'node:path'],
	u: ['node:url', 'node:url'],
};
export const endpoints = {
	P1: ['a', 'b'], P2: ['a', 'a'],
	H431: ['a', 'c'], H523: ['ad', 'ad'], H610: ['i', 'e'],
	R01: ['a', 'b'], R02: ['a', 'b'], R03: ['a', 'b'], R04: ['a', 'b'],
	R05: ['a', 'b'], R06: ['a', 'b'], R07: ['a', 'c'], R08: ['l', 'i'],
	R09: ['ad', 'bd'], R10: ['a', 'd'], R11: ['', 'a'], R12: ['a', 'aa'],
	R13: ['ad', 'd'], R14: ['r', 'a'], R15: ['p', 'u'], R16: ['aa', 'ad'],
	R17: ['a', 'a'], R18: ['a', 'a'], R19: ['a', 'a'], R20: ['a', 'a'],
	R21: ['a', 'a'], R22: ['a', 'a'], R23: ['a', 'a'], R24: ['a', 'a'],
	R25: ['ad', 'da'], R26: ['a', 'a'], R27: ['a', 'a'], R28: ['', ''],
	R29: ['q', 'p'], R30: ['n', 'n'], R31: ['a', 'a'], R32: ['e', 'e'],
};

// Distinct coverage claims, never counted as locator detections.
export const coverage = {
	P3: 'pending/pending', P4: 'ready/unresolved', H567: 'ready/pending',
	U1: 'ready/unresolved', U2: 'unresolved/ready', U3: 'ready/unresolved',
	U4: 'pending/ready', U5: 'unresolved/unresolved', U6: 'ready/unresolved',
	U7: 'unresolved/unresolved', U8: 'ready/unresolved',
	D1: 'ready/invalid', D2: 'ready/invalid', D3: 'ready/invalid', D4: 'ready/invalid',
	X1: 'ready/pending', X2: 'unresolved/ready',
	E1: 'extern/unsafe', E2: 'extern/extern',
};
