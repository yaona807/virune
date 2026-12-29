import type { Diagnostic } from './diagnostic.js';

const ACTIONABLE_HELP: Readonly<Record<string, string>> = {
	L2076: 'Declare the required effect in the enclosing function uses clause, or move the call into a function that already declares that effect.',
	L2097: 'Use the value by binding, returning, awaiting, or handling it. If ignoring it is intentional, write discard <expression>.',
	L2113: 'uses * callbacks are non-escaping. Invoke the callback directly in the receiving scope; if it must escape, give it an explicit effect set instead of uses *.',
	L4006: 'Build this code for the node platform, or replace the Node.js dependency with an API available on the current platform.',
	L4007: 'Declare the containing module as unsafe module, and keep it under the project source ffi/ directory.',
	L4008: 'Move the unsafe module under the project source ffi/ directory (normally src/ffi/).',
	L4009: 'Move the unsafe module under the project source ffi/ directory (normally src/ffi/).',
	L4204: 'Use a typed TypeScript interop adapter for a concrete supported shape. For genuinely dynamic data, cross as Unknown and validate it; use unsafe extern js only when a safe adapter cannot model the boundary.',
	L4212: 'Prefer a typed TypeScript adapter that exposes a concrete type. If the value is genuinely dynamic, expose Unknown and decode it; use unsafe extern js only when neither safe path can model the boundary.',
	L4213: 'Use a boundary shape that can be validated, or accept/return Unknown and decode/encode explicitly. Use unsafe extern js only when validation is intentionally unavailable.',
};

export function diagnosticHelp(code: string): string | undefined {
	return Object.hasOwn(ACTIONABLE_HELP, code) ? ACTIONABLE_HELP[code] : undefined;
}

// Decorate user-facing compiler results, not cached compiler state or kernel packets.
// This entry point only receives diagnostics produced by the compiler being presented.
export function presentDiagnostics(items: readonly Diagnostic[]): readonly Diagnostic[] {
	let changed: Diagnostic[] | undefined;
	for (const [index, item] of items.entries()) {
		// These codes are also used by signature-visibility failures. Fail closed unless
		// the producer's platform-specific diagnostic is present.
		const platform = item.code === 'L4010' ? 'node' : item.code === 'L4011' ? 'browser' : undefined;
		const help = item.help ?? (platform !== undefined && item.message.endsWith(` is only available on the ${platform} platform`)
			? `Target the ${platform} platform, or use an API available on the current platform.`
			: diagnosticHelp(item.code));
		// L2097 reports the whole ignored expression statement. Its edit is opt-in;
		// it does not speculate about error handling, a binding, or a return type.
		const fixes = item.fixes ?? (item.code === 'L2097' && item.severity === 'error'
			? [{ id: 'discard-must-use-value', title: 'Discard this value explicitly', kind: 'insert' as const, span: item.span, text: 'discard ' }]
			: undefined);
		if (help === item.help && fixes === item.fixes) continue;
		changed ??= [...items];
		changed[index] = { ...item, ...(help === undefined ? {} : { help }), ...(fixes === undefined ? {} : { fixes }) };
	}
	return changed ?? items;
}
