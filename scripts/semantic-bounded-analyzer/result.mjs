// Interpret only the direct return from the fixed trusted launcher.
// These checks cannot authenticate data supplied by another process or cache.
import { createHash } from 'node:crypto';

export const failure = reason => ({ status: 'incomplete', reason });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function validReport(bytes, reporter, base, head) {
	try {
		// Enforce the pinned reporter's complete wire representation (including
		// its final LF). Never repair or reformat a truncated record.
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		const report = JSON.parse(text);
		if (JSON.stringify(report, null, 2) + '\n' !== text
			|| report.schemaVersion !== 1 || report.experimental !== true
			|| report.reporterSha256 !== reporter || !report.comparison) return false;
		for (const [snapshot, source] of [[report.base, base], [report.head, head]]) {
			if (snapshot.version !== 1 || snapshot.experimental !== true || snapshot.rootScope.status !== 'partial'
				|| snapshot.roots.length !== 1 || snapshot.roots[0].root !== 'read'
				|| snapshot.closure.sourceManifestSha256 !== sha(source)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function interpret(child, limits, reporter, base, head) {
	if (child.error?.code === 'ETIMEDOUT') return failure('deadline');
	if (child.error?.code === 'ENOBUFS' || child.stdout?.length > limits.outputBytes
		|| child.stderr?.length > limits.outputBytes) return failure('output-limit');
	if (child.error) return failure('launcher-error');
	if (child.signal) return failure('interrupted');
	if (child.status !== 0 || child.stderr?.length !== 0) return failure('unsuccessful-run');
	if (!validReport(child.stdout, reporter, base, head)) return failure('unexpected-report');
	return { status: 'partial', reportBytes: child.stdout };
}
