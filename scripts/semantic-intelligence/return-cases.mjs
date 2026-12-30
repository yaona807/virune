// Hand-derived, one-based lines. One definition, predicate or return value
// per labeled line. Count sites, not executable statements or source bytes.
// Record inputs separately. Normal completion, all syntactic branch choices,
// no proof of feasibility, arithmetic safety or termination.
export const returnCases = [
	{
		name: 'overwrite',
		source: `fn overwrite(x: Int, other: Int) -> Int {
	let mut value = other
	let spare = other + 1
	value = x
	return value
}`,
		all: [2, 3, 4, 5], required: [4, 5], inputs: ['x'],
	},
	{
		name: 'diamond',
		source: `fn diamond(x: Int, y: Int, flag: Bool) -> Int {
	let mut value = 42
	if flag {
		value = x
	} else {
		value = y
	}
	return value
}`,
		all: [2, 3, 4, 6, 8], required: [3, 4, 6, 8], inputs: ['x', 'y', 'flag'],
	},
	{
		name: 'oneSided',
		source: `fn oneSided(x: Int, flag: Bool, spare: Bool) -> Int {
	let mut value = x
	if flag {
		value = value + 1
	}
	if spare {
		let ignored = value
	}
	return value
}`,
		all: [2, 3, 4, 6, 7, 9], required: [2, 3, 4, 9], inputs: ['x', 'flag'],
	},
	{
		name: 'early',
		source: `fn early(x: Int, ok: Bool) -> Int {
	let rejected = !ok
	if rejected {
		return 0
	}
	let accepted = x + 2
	return accepted
}`,
		all: [2, 3, 4, 6, 7], required: [2, 3, 4, 6, 7], inputs: ['x', 'ok'],
	},
	{
		name: 'carry',
		source: `fn carry(limit: Int, initial: Int) -> Int {
	let mut i = 0
	let mut value = initial
	while i < limit {
		value = value + i
		i = i + 1
	}
	let unused = i
	return value
}`,
		all: [2, 3, 4, 5, 6, 8, 9], required: [2, 3, 4, 5, 6, 9], inputs: ['limit', 'initial'],
	},
	{
		name: 'nested',
		source: `fn nested(x: Int, skip: Bool, deeper: Bool) -> Int {
	let mut result = 0
	if !skip {
		let local = x + 1
		if deeper {
			result = local
		}
	} else {
		let local = x - 1
	}
	return result
}`,
		all: [2, 3, 4, 5, 6, 9, 11], required: [2, 3, 4, 5, 6, 11], inputs: ['x', 'skip', 'deeper'],
	},
	{
		name: 'afterJoin',
		source: `fn afterJoin(x: Int, other: Int, flag: Bool) -> Int {
	let mut result = other
	if flag {
		result = other + 1
	}
	result = x
	return result
}`,
		all: [2, 3, 4, 6, 7], required: [6, 7], inputs: ['x'],
	},
	{
		name: 'twoLoops',
		source: `fn twoLoops(n: Int, extra: Int) -> Int {
	let mut i = 0
	while i < n {
		i = i + 1
	}
	let mut j = 0
	while j < extra {
		j = j + 1
	}
	return i
}`,
		all: [2, 3, 4, 6, 7, 8, 10], required: [2, 3, 4, 10], inputs: ['n'],
	},
];
