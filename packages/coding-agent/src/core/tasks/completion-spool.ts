export const SPOOL_SUFFIX_PATTERN = /^\d+-[0-9a-f]{32}$/u;

/** Attempt-bound provenance of a live background command's own output spool file on POSIX. */
export interface LiveSpoolProvenance {
	readonly spoolFile: string;
	readonly spoolDev: string;
	readonly spoolIno: string;
}
