import { objectId } from './pair.mjs';

function check(ok) {
	if (!ok) throw new Error('Unsupported experimental source inventory.');
}

// Input is complete "git ls-tree -rz --full-tree" output in a trusted
// controller. Only ASCII regular-file trees in this experiment. No path from
// the tree is passed to a command, resolved as a link or used as a ref.
export function sourceInventory(wire) {
	check(Buffer.isBuffer(wire) && wire.length <= 2 ** 20);
	const rows = wire.toString('latin1').split('\0');
	check(rows.pop() === '' && rows.length <= 4096);
	const seen = new Map();
	const scope = new Map();
	for (const row of rows) {
		const fields = /^(100644|100755) blob ([0-9a-f]{40})\t([A-Za-z0-9_./-]{1,256})$/u.exec(row);
		check(fields);
		const [, mode, id, path] = fields;
		objectId(id);
		// Reject collisions at directory components, not only at the leaf.
		const parts = path.split('/');
		check(parts.length <= 24);
		let name = '';
		for (const [i, part] of parts.entries()) {
			check(part && part.toLowerCase() !== '.git' && !part.endsWith('.')
				&& !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
			name += (i ? '/' : '') + part;
			const key = name.toLowerCase();
			const value = i === parts.length - 1 ? name : name + '/';
			check(!seen.has(key) || (name !== path && seen.get(key) === value));
			seen.set(key, value);
		}
		if (parts.at(-1) === 'virune.json' || path.endsWith('.virune')) scope.set(path, [mode, id]);
	}
	return new Map([...scope.keys()].sort().map(path => [path, scope.get(path)]));
}

// The universe is potential sources and manifests, not checked roots.
// Keep both pre- and post-images. A path alone hides base drift in a file.
export function changes(before, after) {
	const result = [];
	for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
		const left = before.get(path) ?? null;
		const right = after.get(path) ?? null;
		if (left?.[0] !== right?.[0] || left?.[1] !== right?.[1]) result.push([path, left, right]);
	}
	return result;
}
