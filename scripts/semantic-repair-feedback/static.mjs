import { compileSource } from '@virune/compiler/experimental';
import { buildDemoIdentity, snapshotDemoSource } from '../demo-semantic-evidence.mjs';

const identity = buildDemoIdentity();
export function inspect(text) {
	const checked = compileSource({ id: 1, path: 'example.virune', text }, { emit: false, platform: 'neutral' });
	const diagnostics = checked.diagnostics.map(d => ({
		code: d.code, severity: d.severity, message: d.message,
		start: d.span?.start.offset, end: d.span?.end.offset,
	}));
	if (diagnostics.some(d => d.severity === 'error')) return { diagnostics, snapshot: null };
	return { diagnostics, snapshot: snapshotDemoSource(text, identity) };
}
