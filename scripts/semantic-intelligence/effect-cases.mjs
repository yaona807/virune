// Source-level labels for a policy on distinct concrete effect names in
// callee and directly passed function types. A signature alone is not a
// call site. No claim about actually invoking a callback or performing I/O.
const common = `fn quiet() -> Unit {
	return Unit
}
fn log() -> Unit uses Console {
	Console.print("log")
	return Unit
}
fn pass(action: fn() -> Unit uses Console) -> Unit {
	return Unit
}
fn run(action: fn() -> Unit uses *) -> Unit uses * {
	action()
	return Unit
}
fn format(value: String) -> String uses Console {
	return value
}
`;

function body(statements = '', effects = 'Console') {
	return common + 'fn focus() -> Unit' + (effects ? ' uses ' + effects : '') + ' {\n'
		+ (statements ? '\t' + statements + '\n' : '') + '\treturn Unit\n}\n';
}

function request(statement) {
	return 'async fn focus(url: String) -> Unit uses Network {\n'
		+ (statement ? '\tdiscard await ' + statement + '\n' : '') + '\treturn Unit\n}\n';
}

// The last column lists new names, or null where absence cannot be decided.
export const changes = [
	['predeclared builtin', body(), body('Console.print("event")'), ['Console']],
	['named call', body('quiet()'), body('log()'), ['Console']],
	['alias', body(), body('let action = log\n\taction()'), ['Console']],
	['pipeline', body(), body('let text = "ok" |> format'), ['Console']],
	['callable argument', body(), body('pass(log)'), ['Console']],
	['piped callable', body(), body('log |> pass'), ['Console']],
	['open callee with concrete argument', body(), body('run(log)'), ['Console']],
	['network capability', request(''), request('Http.get(url)'), ['Network']],
	['second effect', body('log()', 'Console, Clock'), body('log()\n\tlet now = Timer.now()', 'Console, Clock'), ['Clock']],
	['signature alone', body('', ''), body(), []],
	['duplicate', body('log()'), body('log()\n\tlog()'), []],
	['remove', body('log()'), body(), []],
	['same capability, different endpoint', request('Http.get(url)'), request('Http.get("https://example.invalid")'), []],
	['text only', body(), body('let label = "Console.print()"'), []],
	['new open call', body(), body('run(quiet)'), null],
	['open baseline', body('run(quiet)'), body('log()'), null],
	['missing function', common, body(), null],
];

// Independent occurrence counts from the source and builtin signatures.
// Triples denote function, role and effect. Repeated lines count separately.
export const examples = [
	['examples/hello.virune', ['main callee Console']],
	['examples/resources.virune', ['close callee File', ...Array(3).fill('readPreview callee File')]],
	['examples/user-directory/src/main.virune', Array(3).fill('main callee Console')],
	['conformance/effects/declared-ok.virune', ['writeMessage callee Console', 'main callee Console']],
	['conformance/types/function-type-ok.virune', [
		'audit callee Console', 'invoke callee Console', 'main callee Console', 'main argument Console',
	]],
	['conformance/effects/open-effect-set-ok.virune', ['log callee Console', 'main argument Console']],
	['conformance/tasks/task-apis-ok.virune', Array(5).fill('run callee Task')],
	['conformance/streams/stream-apis-ok.virune', ['collect callee Task']],
	['conformance/functions/async-block-lambda-ok.virune', ['run callee Task']],
];
