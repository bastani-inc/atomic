// azlist.mjs ACCOUNT CONTAINER PREFIX : prints the number of blobs under PREFIX, using the VM's managed identity (IMDS).
const [acct, container, prefix] = process.argv.slice(2);
const clientId = process.env.P5_MI_CLIENT_ID ? `&client_id=${process.env.P5_MI_CLIENT_ID}` : "";
const tok = await fetch(`http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://storage.azure.com/${clientId}`, { headers: { Metadata: "true" } })
	.then((r) => r.json())
	.then((j) => j.access_token);
let marker = "";
let n = 0;
for (;;) {
	const url = `https://${acct}.blob.core.windows.net/${container}?restype=container&comp=list&maxresults=5000&prefix=${encodeURIComponent(prefix)}${marker ? `&marker=${encodeURIComponent(marker)}` : ""}`;
	const r = await fetch(url, { headers: { Authorization: `Bearer ${tok}`, "x-ms-version": "2022-11-02" } });
	const t = await r.text();
	if (!r.ok) {
		console.log(`ERR ${r.status} ${t.slice(0, 200)}`);
		process.exit(0);
	}
	n += (t.match(/<Blob>/g) || []).length;
	marker = (t.match(/<NextMarker>([^<]*)<\/NextMarker>/) || [])[1] || "";
	if (!marker) break;
}
console.log(n);
