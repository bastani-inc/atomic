/** Base64 of a PNG signature and IHDR chunk: enough for a Kitty line to carry its own pixel size. */
export function pngHeaderBase64(widthPx: number, heightPx: number): string {
	const header = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
	header.writeUInt32BE(13, 8);
	header.write("IHDR", 12, "ascii");
	header.writeUInt32BE(widthPx, 16);
	header.writeUInt32BE(heightPx, 20);
	return header.toString("base64");
}
