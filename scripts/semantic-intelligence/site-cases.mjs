// Each key identifies a source line with one criterion. Each list contains
// every OTHER definition or predicate needed to explain that site. Include
// the criterion itself when scoring. Read from the pinned source functions.
// The forward question is the converse of this same labeled relation.
export const siteCases = [
	{
		file: 'src/emitter.virune',
		sha256: '95331a230a2e2d4d344fff9c31e7634d6e5a4b23c8de23d06f4d647abcabed06',
		name: 'indentation',
		needs: {
			735: [], 736: [], 737: [736, 739],
			738: [735, 736, 737, 739], 739: [736, 737],
			741: [735, 736, 737, 738, 739],
		},
	},
	{
		file: 'src/checker.virune',
		sha256: 'e8cfa6053f9cdcf764bab48aa473a089b5777726a46a5250e7e743faa0a4f4cd',
		name: 'invalidFieldOperand',
		needs: { 6641: [], 6642: [6641], 6643: [6641, 6642], 6645: [6641] },
	},
	{
		file: 'src/frontend-symbol-visibility.virune',
		sha256: 'bb8d230485ba2db730184893d4845224838f51f82455a2a403b1339a21204799',
		name: 'visibilityRank',
		needs: { 181: [], 182: [181], 184: [181], 185: [181, 184], 187: [181, 184] },
	},
	{
		file: 'src/frontend-control-flow.virune',
		sha256: 'e3ffd9d92a42dc0b09320a0c22bc928b798f27ba29d2badcc30810aa778a71fc',
		name: 'validChildCount',
		needs: {
			106: [], 107: [106], 109: [106], 110: [106, 109],
			112: [106, 109], 113: [106, 109, 112], 115: [106, 109, 112],
		},
	},
	{
		file: 'src/frontend-parser-core.virune',
		sha256: '6c96300959fe4292281e6632757f01137cb005debfcf9603cb831a620c526422',
		name: 'binaryPrecedence',
		needs: {
			394: [], 395: [394], 397: [394], 398: [394, 397],
			400: [394, 397], 401: [394, 397, 400],
			403: [394, 397, 400], 404: [394, 397, 400, 403],
			406: [394, 397, 400, 403], 407: [394, 397, 400, 403, 406],
			409: [394, 397, 400, 403, 406], 410: [394, 397, 400, 403, 406, 409],
			412: [394, 397, 400, 403, 406, 409], 413: [394, 397, 400, 403, 406, 409, 412],
			415: [394, 397, 400, 403, 406, 409, 412],
		},
	},
	{
		file: 'src/project-linker.virune',
		sha256: 'fcb1f1d624f0149a4027fc95d3370977259a6b771ab86c592ac4ac253c681a5e',
		name: 'dependencyLessThan',
		needs: {
			265: [], 266: [265], 268: [265], 269: [265, 268],
			271: [265, 268], 272: [265, 268, 271], 274: [265, 268, 271],
			275: [265, 268, 271, 274], 277: [265, 268, 271, 274],
		},
	},
];
