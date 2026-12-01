export type InstallableTool = 'tar' | 'zip' | 'unzip' | 'gzip' | 'bzip2' | 'cp' | 'ln' | 'od' | 'zipinfo';

/** Technical command facts; no Remote, Targets or Shared application objects. */
export type NativeArchiveFormat = 'zip' | 'tar.gz' | 'tar.bz2';

export type NativeArchiveFailureReason =
	| 'missing_tool'
	| 'invalid_output'
	| 'cleanup_failed'
	| 'limit_exceeded'
	| 'rejected'
	| 'password_required'
	| 'invalid_password';

export type NativeCommandOutcome = { status: 'completed' } | { status: 'nonzero'; exitCode: number };

export interface NativeArchiveMember {
	name: string;
	kind: 'file' | 'directory' | 'symlink' | 'hardlink' | 'special';
	size: number;
	/** Null when the archive stores no POSIX permission metadata. */
	mode: number | null;
	/** TAR link target; ZIP stores it in the member payload. */
	linkTarget: string | null;
}

export type ZipSourceEntry =
	{ kind: 'directory'; name: string } | { kind: 'file'; name: string; bytes: AsyncIterable<Uint8Array> };

export type ZipStream = (
	entries: (signal: AbortSignal) => AsyncIterable<ZipSourceEntry>,
	signal: AbortSignal,
	onChunk: (bytes: Uint8Array, signal: AbortSignal) => Promise<void>,
) => Promise<void>;

export type NativeArchiveOperationOutcome =
	| { status: 'completed' }
	| { status: 'rejected'; reason: 'missing_tool'; tool: string }
	| {
			status: 'rejected';
			reason: 'limit_exceeded' | 'rejected' | 'password_required' | 'invalid_password';
	  };

export interface NativeArchiveCompression {
	outcome: NativeArchiveOperationOutcome;
	count: number;
	finished: boolean;
	writerExited: boolean;
}

export interface NativeArchiveExtraction {
	outcome: NativeArchiveOperationOutcome;
	done: boolean;
}

export interface NativeArchiveMembers {
	names: string[];
	modes: NativeArchiveMember[];
}

export interface NativeArchiveExtractionPlan {
	snapshot: string;
	stage: string;
	format: NativeArchiveFormat;
	excludedMembers: readonly string[];
	hasContent: boolean;
}
