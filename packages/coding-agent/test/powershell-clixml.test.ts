import assert from "node:assert/strict";
import { test } from "vitest";
import { createPowerShellClixmlDecoder } from "../src/core/tools/powershell-clixml.ts";

const MIB = 1024 * 1024;
const OBJS = '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">';

function decode(chunks: Buffer[]): string {
	const decoder = createPowerShellClixmlDecoder();
	return Buffer.concat([...chunks.map((chunk) => decoder.push(chunk)), decoder.flush()]).toString("utf8");
}

// Captured from Windows PowerShell 5.1.26100 on Windows 11 Pro: `powershell.exe -NoProfile -NonInteractive
// -ExecutionPolicy Bypass -EncodedCommand <script>` with stdout and stderr redirected to one file, which is how the
// task supervisor merges them. The host writes `#< CLIXML` when it first serializes a record, the command's stdout
// keeps flowing, and the document body follows when the host exits. The progress samples ran without the progress
// preference the tool now sets. User and computer names are replaced.
const corpus: Array<{ name: string; raw: string; decoded: string }> = [
	{
		name: "Write-Error",
		raw: `#< CLIXML\r\n${OBJS}<S S="Error">$ProgressPreference = 'SilentlyContinue'; try { _x000D__x000A_</S><S S="Error">[Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}_x000D__x000A_</S><S S="Error">Write-Error 'boom'_x000D__x000A_</S><S S="Error">;_x000D__x000A_</S><S S="Error">if ($?) { exit 0 }_x000D__x000A_</S><S S="Error">if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like _x000D__x000A_</S><S S="Error">"NativeCommandError*")) { exit 0 }_x000D__x000A_</S><S S="Error">exit 1 : boom_x000D__x000A_</S><S S="Error">    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException_x000D__x000A_</S><S S="Error">    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException_x000D__x000A_</S><S S="Error"> _x000D__x000A_</S></Objs>`,
		decoded:
			"$ProgressPreference = 'SilentlyContinue'; try { \r\n" +
			"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\r\n" +
			"Write-Error 'boom'\r\n" +
			";\r\n" +
			"if ($?) { exit 0 }\r\n" +
			'if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like \r\n' +
			'"NativeCommandError*")) { exit 0 }\r\n' +
			"exit 1 : boom\r\n" +
			"    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException\r\n" +
			"    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException\r\n" +
			" \r\n",
	},
	{
		name: "Write-Warning",
		raw: `#< CLIXML\r\nafter\r\n${OBJS}<S S="warning">careful</S></Objs>`,
		decoded: "after\r\nWARNING: careful\r\n",
	},
	{
		name: "multi-line error",
		raw: `#< CLIXML\r\n${OBJS}<S S="Error">Get-Item : Cannot find path 'C:\\atomic-missing-7007' because it does not exist._x000D__x000A_</S><S S="Error">At line:2 char:1_x000D__x000A_</S><S S="Error">+ Get-Item C:\\atomic-missing-7007; throw "first line\`nsecond line"_x000D__x000A_</S><S S="Error">+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~_x000D__x000A_</S><S S="Error">    + CategoryInfo          : ObjectNotFound: (C:\\atomic-missing-7007:String) [Get-Item], ItemNot _x000D__x000A_</S><S S="Error">   FoundException_x000D__x000A_</S><S S="Error">    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand_x000D__x000A_</S><S S="Error"> _x000D__x000A_</S><S S="Error">first line_x000D__x000A_</S><S S="Error">second line_x000D__x000A_</S><S S="Error">At line:2 char:34_x000D__x000A_</S><S S="Error">+ Get-Item C:\\atomic-missing-7007; throw "first line\`nsecond line"_x000D__x000A_</S><S S="Error">+                                  ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~_x000D__x000A_</S><S S="Error">    + CategoryInfo          : OperationStopped: (first line_x000D__x000A_</S><S S="Error">second line:String) [], RuntimeException_x000D__x000A_</S><S S="Error">    + FullyQualifiedErrorId : first line_x000D__x000A_</S><S S="Error">second line_x000D__x000A_</S><S S="Error"> _x000D__x000A_</S></Objs>`,
		decoded:
			"Get-Item : Cannot find path 'C:\\atomic-missing-7007' because it does not exist.\r\n" +
			"At line:2 char:1\r\n" +
			'+ Get-Item C:\\atomic-missing-7007; throw "first line`nsecond line"\r\n' +
			"+ ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\r\n" +
			"    + CategoryInfo          : ObjectNotFound: (C:\\atomic-missing-7007:String) [Get-Item], ItemNot \r\n" +
			"   FoundException\r\n" +
			"    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand\r\n" +
			" \r\n" +
			"first line\r\n" +
			"second line\r\n" +
			"At line:2 char:34\r\n" +
			'+ Get-Item C:\\atomic-missing-7007; throw "first line`nsecond line"\r\n' +
			"+                                  ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\r\n" +
			"    + CategoryInfo          : OperationStopped: (first line\r\n" +
			"second line:String) [], RuntimeException\r\n" +
			"    + FullyQualifiedErrorId : first line\r\n" +
			"second line\r\n" +
			" \r\n",
	},
	{
		name: "progress then an error",
		raw: `#< CLIXML\r\nout\r\n${OBJS}<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj><Obj S="progress" RefId="1"><TNRef RefId="0" /><MS><I64 N="SourceId">0</I64><PR N="Record"><AV>atomic progress</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Processing</T><SR>-1</SR><SD>working</SD></PR></MS></Obj><S S="Error">try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}_x000D__x000A_</S><S S="Error">Write-Progress -Activity 'atomic progress' -Status working; Write-Output 'out'; Write-Error _x000D__x000A_</S><S S="Error">'after progress'_x000D__x000A_</S><S S="Error">;_x000D__x000A_</S><S S="Error">if ($?) { exit 0 }_x000D__x000A_</S><S S="Error">if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like _x000D__x000A_</S><S S="Error">"NativeCommandError*")) { exit 0 }_x000D__x000A_</S><S S="Error">exit 1 : after progress_x000D__x000A_</S><S S="Error">    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException_x000D__x000A_</S><S S="Error">    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException_x000D__x000A_</S><S S="Error"> _x000D__x000A_</S></Objs>`,
		decoded:
			"out\r\n" +
			"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\r\n" +
			"Write-Progress -Activity 'atomic progress' -Status working; Write-Output 'out'; Write-Error \r\n" +
			"'after progress'\r\n" +
			";\r\n" +
			"if ($?) { exit 0 }\r\n" +
			'if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like \r\n' +
			'"NativeCommandError*")) { exit 0 }\r\n' +
			"exit 1 : after progress\r\n" +
			"    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException\r\n" +
			"    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException\r\n" +
			" \r\n",
	},
	{
		name: "progress then a warning",
		raw: `#< CLIXML\r\nfirst\r\nsecond\r\n${OBJS}<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T><T>System.Object</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>Preparing modules for first use.</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Completed</T><SR>-1</SR><SD> </SD></PR></MS></Obj><Obj S="progress" RefId="1"><TNRef RefId="0" /><MS><I64 N="SourceId">0</I64><PR N="Record"><AV>act</AV><AI>0</AI><Nil /><PI>-1</PI><PC>-1</PC><T>Processing</T><SR>-1</SR><SD>st</SD></PR></MS></Obj><S S="warning">w1</S></Objs>`,
		decoded: "first\r\nsecond\r\nWARNING: w1\r\n",
	},
	{
		name: "escapes round-trip",
		raw: `#< CLIXML\r\n${OBJS}<S S="warning">tab_x0009_here _x005F_x0041_ under_score h\u00e9llo \u20ac _xD83D__xDE00_ &lt;&amp;&gt; 'q' "dq"</S><S S="Error">$ProgressPreference = 'SilentlyContinue'; try { _x000D__x000A_</S><S S="Error">[Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}_x000D__x000A_</S><S S="Error">Write-Warning "tab\`there _x005F_x0041_ under_score h\u00e9llo \u20ac _xD83D__xDE00_ &lt;&amp;&gt; 'q' ""dq"""; Write-Error "bell\`a end"_x000D__x000A_</S><S S="Error">;_x000D__x000A_</S><S S="Error">if ($?) { exit 0 }_x000D__x000A_</S><S S="Error">if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like _x000D__x000A_</S><S S="Error">"NativeCommandError*")) { exit 0 }_x000D__x000A_</S><S S="Error">exit 1 : bell_x0007_ end_x000D__x000A_</S><S S="Error">    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException_x000D__x000A_</S><S S="Error">    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException_x000D__x000A_</S><S S="Error"> _x000D__x000A_</S></Objs>`,
		decoded:
			"WARNING: tab\there _x0041_ under_score h\u00e9llo \u20ac \u{1F600} <&> 'q' \"dq\"\r\n" +
			"$ProgressPreference = 'SilentlyContinue'; try { \r\n" +
			"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\r\n" +
			'Write-Warning "tab`there _x0041_ under_score h\u00e9llo \u20ac \u{1F600} <&> \'q\' ""dq"""; Write-Error "bell`a end"\r\n' +
			";\r\n" +
			"if ($?) { exit 0 }\r\n" +
			'if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like \r\n' +
			'"NativeCommandError*")) { exit 0 }\r\n' +
			"exit 1 : bell\u0007 end\r\n" +
			"    + CategoryInfo          : NotSpecified: (:) [Write-Error], WriteErrorException\r\n" +
			"    + FullyQualifiedErrorId : Microsoft.PowerShell.Commands.WriteErrorException\r\n" +
			" \r\n",
	},
	{
		name: "verbose, debug and information records",
		raw: `#< CLIXML\r\nhost\nout\r\n${OBJS}<S S="verbose">verb</S><S S="debug">dbg</S><Obj S="information" RefId="0"><TN RefId="0"><T>System.Management.Automation.InformationRecord</T><T>System.Object</T></TN><ToString>info</ToString><Props><S N="MessageData">info</S><S N="Source">Write-Information</S><DT N="TimeGenerated">2026-12-03T03:46:16.6752976-08:00</DT><Obj N="Tags" RefId="1"><TN RefId="1"><T>System.Collections.Generic.List\`1[[System.String, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089]]</T><T>System.Object</T></TN><LST /></Obj><S N="User">HOST\\user</S><S N="Computer">HOST</S><U32 N="ProcessId">4980</U32><U32 N="NativeThreadId">1332</U32><U32 N="ManagedThreadId">7</U32></Props></Obj><Obj S="information" RefId="2"><TNRef RefId="0" /><ToString>host</ToString><Props><Obj N="MessageData" RefId="3"><TN RefId="2"><T>System.Management.Automation.HostInformationMessage</T><T>System.Object</T></TN><ToString>host</ToString><Props><S N="Message">host</S><B N="NoNewLine">false</B><S N="ForegroundColor">DarkYellow</S><S N="BackgroundColor">DarkMagenta</S></Props></Obj><S N="Source">Write-Host</S><DT N="TimeGenerated">2026-12-03T03:46:16.6816284-08:00</DT><Obj N="Tags" RefId="4"><TNRef RefId="1" /><LST><S>PSHOST</S></LST></Obj><S N="User">HOST\\user</S><S N="Computer">HOST</S><U32 N="ProcessId">4980</U32><U32 N="NativeThreadId">1332</U32><U32 N="ManagedThreadId">7</U32></Props></Obj></Objs>`,
		decoded: "host\nout\r\nVERBOSE: verb\r\nDEBUG: dbg\r\n",
	},
];

test("decodes captured Windows PowerShell 5.1 CLIXML into the text the console shows (#7007)", () => {
	assert.deepEqual(
		corpus.map(({ name, raw }) => [name, decode([Buffer.from(raw, "utf8")])]),
		corpus.map(({ name, decoded }) => [name, decoded]),
	);
});

test("decodes the same at every chunk split point as from the whole stream (#7007)", () => {
	for (const { name, raw } of corpus) {
		const bytes = Buffer.from(raw, "utf8");
		const whole = decode([bytes]);
		for (let split = 0; split <= bytes.length; split++) {
			assert.equal(decode([bytes.subarray(0, split), bytes.subarray(split)]), whole, `${name} split at ${split}`);
		}
		assert.equal(decode([...bytes].map((byte) => Buffer.from([byte]))), whole, `${name} byte by byte`);
	}
});

test("passes text before and after a document through untouched (#7007)", () => {
	const raw = `before\r\n#< CLIXML\r\nmiddle\r\n${OBJS}<S S="warning">careful</S></Objs>after <Objs> #< CLIX`;
	assert.equal(decode([Buffer.from(raw, "utf8")]), "before\r\nmiddle\r\nWARNING: careful\r\nafter <Objs> #< CLIX");
});

test("keeps a document it cannot decode as it arrived, with its marker (#7007)", () => {
	const documents = [
		`${OBJS}<S S="Error">boom_x000D__x000A_</S><Unknown /></Objs>`,
		`${OBJS}<S S="Error">a &copy; b</S></Objs>`,
		`${OBJS}<S S="output">value</S></Objs>`,
		`${OBJS}<S S="warning">warning 79 xxxout 79\r\nout 80\r\nxxx</S></Objs>`,
		`${OBJS}<S S="Error">unclosed</Objs>`,
	];
	for (const document of documents) {
		const raw = `#< CLIXML\r\n${document}`;
		assert.equal(decode([Buffer.from(raw, "utf8")]), raw);
		assert.equal(decode([Buffer.from(`#< CLIXML\r\nstdout\r\n${document}`, "utf8")]), `stdout\r\n${raw}`);
	}
});

test("shows stdout at once when it lands inside a document body (#7007)", () => {
	const decoder = createPowerShellClixmlDecoder();
	const piece = `${OBJS}<S S="warning">warning 79 xxx`;
	const shown = ["#< CLIXML\r\nout 78\r\n", piece, "out 79\r\n", "out 80\r\n"].map((chunk) =>
		decoder.push(Buffer.from(chunk)).toString("utf8"),
	);
	assert.deepEqual(shown, ["out 78\r\n", "", `#< CLIXML\r\n${piece}out 79\r\n`, "out 80\r\n"]);
});

test("emits a document over 1 MiB as it arrived (#7007)", () => {
	const raw = Buffer.from(`#< CLIXML\r\n${OBJS}<S S="warning">${"x".repeat(MIB)}</S></Objs>`, "utf8");
	assert.ok(decode([raw]) === raw.toString("utf8"));
	const chunks = [];
	for (let start = 0; start < raw.length; start += 8192) chunks.push(raw.subarray(start, start + 8192));
	assert.ok(decode(chunks) === raw.toString("utf8"));
});

test("emits an unfinished document and a lone marker when the stream ends (#7007)", () => {
	assert.equal(
		decode([Buffer.from(`#< CLIXML\r\nout\r\n${OBJS}<S S="Error">bo`)]),
		`out\r\n#< CLIXML\r\n${OBJS}<S S="Error">bo`,
	);
	assert.equal(decode([Buffer.from("#< CLIXML\r\nout\r\n")]), "out\r\n#< CLIXML\r\n");
});
