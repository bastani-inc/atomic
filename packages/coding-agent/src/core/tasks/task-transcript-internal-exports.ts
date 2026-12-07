/**
 * The task-transcript fragment helpers the package root exports for Atomic's own task pages and the subagents
 * extension. The root marks its export of this module internal, so the published declarations leave these out; a
 * module of its own keeps that export statement from merging with the public exports of task-view-source.
 */
export {
	bindTaskTranscriptFragments,
	type TaskTranscriptFragments,
	taskTranscriptFragments,
	withTaskTranscriptArchive,
} from "./task-view-source.js";
