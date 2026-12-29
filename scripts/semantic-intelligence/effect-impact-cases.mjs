// Predict a change to the declared contract, never perform the operation.
// Hand-written expected rounds for the current checker, excluding the seed.
// An annotation-only repair is undefined when a fixed callback type rejects
// the edit or when an inner lambda, rather than its creator, needs the effect.
const entry = 'main.virune#';
const leaf = 'fn leaf(n: Int) -> Int => n\n';

export const changes = [
	{
		name: 'joined paths, recursion and an existing capability',
		files: { 'main.virune': leaf + `fn ready(n: Int) -> Int uses Network => leaf(n)
fn sheltered(n: Int) -> Int uses Network => ready(n)
fn first(n: Int) -> Int => if n == 0 then leaf(n) else second(n - 1)
fn second(n: Int) -> Int => first(n)
fn pipe(n: Int) -> Int => n |> leaf
fn both(n: Int) -> Int => second(n) + pipe(n) + pipe(n)
fn note() -> String => "leaf(1)"
pub fn root(n: Int) -> Int => both(n)
` },
		seed: entry + 'leaf',
		rounds: [['first', 'pipe'], ['both', 'second'], ['root']],
	},
	{
		name: 're-export, same spelling and explicit pipeline',
		files: {
			'source.virune': 'pub ' + leaf,
			'bridge.virune': 'pub import { leaf as exposed } from "./source.virune"\n',
			'main.virune': `import { exposed as other } from "./bridge.virune"
fn leaf(n: Int) -> Int => n - 1
fn unrelated(n: Int) -> Int => leaf(n)
fn call(n: Int) -> Int => n |> other()
pub fn root(n: Int) -> Int => call(n)
`,
		},
		seed: 'source.virune#leaf',
		rounds: [['call'], ['root']],
	},
	{
		name: 'recursive seed already supplies its own new effect',
		files: { 'main.virune': `fn recur(n: Int) -> Int => if n == 0 then n else recur(n - 1)
pub fn root(n: Int) -> Int uses Console => recur(n)
` },
		seed: entry + 'recur',
		rounds: [['root']],
	},
	{
		name: 'inferred function value, unused value and open callback',
		files: { 'main.virune': leaf + `fn apply(cb: fn (Int) -> Int uses *) -> Int uses * => cb(1)
fn used() -> Int {
	let cb = leaf
	return cb(1)
}
fn unused() -> Int {
	let cb = leaf
	return 1
}
fn passed() -> Int => apply(leaf)
fn explicit() -> Int => leaf |> apply()
fn bare() -> Int => leaf |> apply
pub fn root() -> Int => used() + unused() + passed() + explicit() + bare()
` },
		seed: entry + 'leaf',
		// The bare pipeline discrepancy is a known limitation of this
		// checker as an oracle. Absence of a diagnostic is not safety.
		rounds: [['explicit', 'passed', 'used'], ['root']],
	},
	{
		name: 'lambda needs its own annotation',
		files: { 'main.virune': leaf + `fn use(cb: fn (Int) -> Int) -> Int => cb(1)
pub fn root() -> Int => use(fn (n: Int) => leaf(n))
` },
		seed: entry + 'leaf',
		incomplete: true,
	},
	{
		name: 'closed callback contract',
		files: { 'main.virune': leaf + `fn use(cb: fn (Int) -> Int) -> Int => cb(1)
pub fn root() -> Int => use(leaf)
` },
		seed: entry + 'leaf',
		incomplete: true,
	},
];

// Exhaust all non-declaring functions in user-directory for Network and
// Console, and in kernel for Network. Application hashes are in call-cases.
// Hold back three cross-module seeds in the full MVP closure at 58ebdc9,
// from the linker and parser interfaces. Hash sorted [relative path, text].
export const mvpChanges = {
	sha256: '9f92e6896fa60c903298494f7da539d662396b071e5c764e1883d579de46ea43',
	seeds: [
		'src/project-linker.virune#linkModules',
		'src/project-linker.virune#publicPrefixAt',
		'src/frontend-parser-model.virune#parserPosition',
	],
};

// Additional application, chosen after the small fixture results. Read
// directly from the four modules before evaluating them. Last node showcase
// before #438 (1da989b177939886aa666a53d1357b58f9224716). The Console case
// omits the already covered main. Do not pool this with the initial sample.
const main = 'src/main.virune#main';
const workflow = 'src/workflow.virune#';
const directory = [workflow + 'loadDirectory'];
const loads = [workflow + 'loadPrimary', workflow + 'loadSecondary'];
const domain = 'src/domain.virune#';
export const showcaseChanges = {
	sha256: '0e6579615850454b8c63210b779dab7c36748e1804799b0f6945d246583cf436',
	main,
	network: {
		[domain + 'createUser']: [[domain + 'createUserFromInt'], loads, directory, [main]],
		[domain + 'createUserFromInt']: [loads, directory, [main]],
		[domain + 'displayUser']: [loads, directory, [main]],
		[domain + 'findUser']: [],
		['src/collections.virune#summarizeDirectory']: [[main]],
		[workflow + 'cleanupLoad']: [directory, [main]],
		[workflow + 'loadPrimary']: [directory, [main]],
		[workflow + 'loadSecondary']: [directory, [main]],
		[workflow + 'loadDirectory']: [[main]],
		[main]: [],
	},
};
