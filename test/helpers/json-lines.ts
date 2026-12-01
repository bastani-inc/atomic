export function jsonObjectLines<T = Record<string, unknown>>(output: string): T[] {
	return output
		.slice(0, output.lastIndexOf("\n") + 1)
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as T);
}
