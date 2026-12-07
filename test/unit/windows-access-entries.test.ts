import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	evaluateWindowsDirectoryAbove,
	type WindowsAccessRule,
	type WindowsDirectorySecurity,
	windowsAccessEntries,
} from "../../packages/coding-agent/src/core/tools/windows-directory-security.ts";

const ME = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const SYSTEM = "S-1-5-18";
const EVERYONE = "S-1-1-0";

/** A folder's security as PowerShell reads it: its SDDL DACL and the rules `GetAccessRules` resolves, in order. */
function security(dacl: string, rules: readonly WindowsAccessRule[], ownerSid = ME): WindowsDirectorySecurity {
	return { currentSid: ME, ownerSid, dacl, accessRules: rules };
}

const allow = (sid: string): WindowsAccessRule => ({ allow: true, sid });
const deny = (sid: string): WindowsAccessRule => ({ allow: false, sid });

describe("the entries of a Windows folder's access control list", () => {
	test("each entry's rights, account and inheritance, in order, from a list with surrounding white space", () => {
		assert.deepEqual(
			windowsAccessEntries(
				security(` D:PAI(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;${ME})(D;;WD;;;WD)(A;OICIIO;GA;;;CO)\r\n`, [
					allow(SYSTEM),
					allow(ME),
					deny(EVERYONE),
					allow("S-1-3-0"),
				]),
			),
			[
				{ allow: true, sid: SYSTEM, mask: 0x1f01ff, inheritOnly: false },
				{ allow: true, sid: ME, mask: 0x1301bf, inheritOnly: false },
				{ allow: false, sid: EVERYONE, mask: 0x40000, inheritOnly: false },
				{ allow: true, sid: "S-1-3-0", mask: 0x10000000, inheritOnly: true },
			],
		);
	});

	test("rights written as several abbreviations or as hex in either case", () => {
		assert.deepEqual(
			windowsAccessEntries(security("D:(A;;RCSDWDWO;;;SY)(A;;0X1F01FF;;;SY)", [allow(SYSTEM), allow(SYSTEM)])),
			[
				{ allow: true, sid: SYSTEM, mask: 0xf0000, inheritOnly: false },
				{ allow: true, sid: SYSTEM, mask: 0x1f01ff, inheritOnly: false },
			],
		);
	});

	test("an entry that doesn't pass to new folders and files, or that the folder inherited", () => {
		assert.deepEqual(
			windowsAccessEntries(security("D:(A;NP;FA;;;SY)(A;OICIID;FA;;;SY)", [allow(SYSTEM), allow(SYSTEM)])),
			[
				{ allow: true, sid: SYSTEM, mask: 0x1f01ff, inheritOnly: false },
				{ allow: true, sid: SYSTEM, mask: 0x1f01ff, inheritOnly: false },
			],
		);
	});

	test("an empty list, with or without list flags, grants nothing", () => {
		assert.deepEqual(windowsAccessEntries(security("D:", [])), []);
		assert.deepEqual(windowsAccessEntries(security("D:PAI", [])), []);
	});

	for (const [what, dacl, rules] of [
		["no list at all", "", []],
		["an entry flag that isn't one", "D:(A;OIXX;FA;;;SY)", [allow(SYSTEM)]],
		["entry flags cut in the middle of one", "D:(A;OIC;FA;;;SY)", [allow(SYSTEM)]],
		["rights that aren't hex or abbreviations", "D:(A;;x0x10;;;SY)", [allow(SYSTEM)]],
		["hex rights with more after them", "D:(A;;0x10zz;;;SY)", [allow(SYSTEM)]],
		["no rights", "D:(A;;;;;SY)", [allow(SYSTEM)]],
		["an object entry", "D:(OA;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;SY)", [allow(SYSTEM)]],
		[
			"an entry for objects of an inherited type",
			"D:(A;;FA;;bf967aba-0de6-11d0-a285-00aa003049e2;SY)",
			[allow(SYSTEM)],
		],
		["an entry with a field too many", "D:(A;;FA;;;SY;)", [allow(SYSTEM)]],
		["an allow entry whose rule denies", "D:(A;;FA;;;SY)", [deny(SYSTEM)]],
		["an entry whose rule names another account", "D:(A;;FA;;;SY)", [allow(EVERYONE)]],
		["more rules than entries", "D:(A;;FA;;;SY)", [allow(SYSTEM), allow(ME)]],
		["text between entries", "D:(A;;FA;;;SY)x(A;;FA;;;SY)", [allow(SYSTEM), allow(SYSTEM)]],
		["list flags followed by something that isn't an entry", "D:PAI)", []],
	] as const) {
		test(`can't be read from ${what}`, () => {
			assert.equal(windowsAccessEntries(security(dacl, rules)), undefined);
		});
	}
});

describe("whether another account could replace a folder above a private one", () => {
	test("can't tell when the folder's owner isn't a SID", () => {
		assert.deepEqual(evaluateWindowsDirectoryAbove(security("D:(A;;FA;;;SY)", [allow(SYSTEM)], "O:unknown"), false), {
			kind: "unverified",
		});
	});
});
