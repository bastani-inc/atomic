import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * A stand-in for the Windows storage commands the worktree snapshot scripts call (`Get-DiskImage`, `Mount-DiskImage`,
 * `Get-Partition` and its CIM class, `Add-PartitionAccessPath`, `icacls.exe`, `diskpart.exe`, ...), run by PowerShell 7 (`pwsh`) on any
 * operating system. The scripts run unchanged against a small JSON model of disks, partitions and attached images,
 * so a test can check what a script decides (its exit code, what it prints) and what it asks Windows to do (every
 * call is logged), without an Administrator shell or a real VHDX.
 *
 * Two .NET calls are replaced in the script text on every system: the Administrator check, which the model answers,
 * and the current user's SID, which is `STAND_IN_SID`. A test then gets the same answers on Windows, elevated or not,
 * as anywhere else.
 */

/** A partition of a disk in the model. */
export interface FakePartition {
	PartitionNumber: number;
	Guid: string;
	Type: string;
	Size: number;
	AccessPaths: string[];
}

/** A disk in the model: an attached image (its `Location` is the image path) or a disk of the machine. */
export interface FakeDisk {
	Number: number;
	Guid: string;
	Location: string;
	IsOffline: boolean;
	partitions: FakePartition[];
	/** `RAW`, `GPT` or `MBR`; without it, `GPT` when the disk has partitions and `RAW` when it has none. */
	PartitionStyle?: string;
	/** Whether `Get-Disk` reports the disk read-only; without it, `Get-Disk` reports no `IsReadOnly`. */
	IsReadOnly?: boolean;
}

/** The whole model, kept in a JSON file between the PowerShell runs of one test. */
export interface WindowsStorageModel {
	/** Whether the script runs elevated. */
	admin: boolean;
	/** Image path → the disk number it shows as while attached. Disks whose number isn't here are always present. */
	images: Record<string, number>;
	/** Image paths that are attached. */
	attached: string[];
	disks: FakeDisk[];
	/**
	 * Folder (with a trailing backslash) → the target of a reparse point there: a volume mount point whose volume is
	 * gone (`\\??\\Volume{…}\\`), or another kind of link. Windows shows the folder as a reparse point; Linux can't make
	 * one, so the stand-in answers for it.
	 */
	staleMountPoints: Record<string, string>;
	/**
	 * Processes `Get-CimInstance Win32_Process` lists; `CreationDate` is when one started, in 100-ns ticks since 1601 UTC
	 * (as `ToFileTimeUtc` gives it), written as decimal digits so no tick is lost.
	 */
	processes: {
		ProcessId: number;
		Name: string;
		ExecutablePath: string;
		ParentProcessId?: number;
		CreationDate?: string;
	}[];
	/**
	 * How long each next `Get-CimInstance Win32_Process` takes to answer, in ms, one entry per call (every call is
	 * logged as `Get-CimInstance`). Once used up, calls answer at once.
	 */
	processListingDelaysMs: number[];
	/** Volume name → how many lock attempts fail before `LockAndDismount` locks it; absent means it locks at once. */
	lockFailures: Record<string, number>;
	/**
	 * Volume name → how many detaches (one PowerShell run each) find it held by something Windows doesn't name, so that
	 * every lock attempt of that run fails; `-1` means every detach does.
	 */
	refusedDetaches: Record<string, number>;
	/** What Restart Manager reports as using files: `pid<TAB>name<TAB>start` lines (start as in `processes`). */
	holders: string[];
	/** What Restart Manager reports on its next asks, one list per ask, before it falls back to `holders`. */
	holdersQueue: string[][];
	/** Folder → the volume it shows once a path is added there (a mount point Windows resolves to another volume). */
	shadowedAfterAdd: Record<string, string>;
	/** Images `Dismount-DiskImage` leaves attached although it reports no error. */
	stuckAttached: string[];
	/** Wildcard patterns (`-like`) of images `Dismount-DiskImage` leaves attached, for names a test can't know. */
	stuckAttachedLike: string[];
	/** Path → the file identity `AtomicFileIdentity` reads for it when opened; a path without one reads as `id:<path>`. */
	fileIds: Record<string, string>;
	/** Images `Get-DiskImage` answers for with nothing at all: no record and no error. */
	diskImageSilent: string[];
	/** Images `Get-DiskImage` answers for with a record that has no `Attached`. */
	diskImageWithoutAttached: string[];
	/** Identities `Mount-DiskImage` sets in `fileIds`: another file put at a name while the script works. */
	fileIdsOnMount: Record<string, string>;
	/**
	 * A command that waits, once called, until the file `<state file>.release` exists (at most 30 s): its name, or
	 * `<name>:<image path>` for `Dismount-DiskImage` of one image.
	 */
	hangOn: string;
	/** Command name → the message it fails with (after logging the call). */
	fail: Record<string, string>;
	/** Command name → the error id it fails with, such as `HRESULT 0x80070020` for a sharing violation. */
	failId: Record<string, string>;
	icaclsExit: number;
	diskpartExit: number;
	diskpartOutput: string;
	/** Exit codes and output for the next diskpart runs, one each, before `diskpartExit` and `diskpartOutput` apply. */
	diskpartQueue: { exit: number; output: string }[];
	/**
	 * Images another program attaches at the moment a script attaches one (each needs its disk in `disks` and its
	 * number in `images`): a disk that appears while the script works.
	 */
	alsoAttachedOnMount: string[];
	/**
	 * File → the file diskpart copies over it when it runs: an image whose pending log diskpart plays back by attaching
	 * and detaching it becomes the same image with its log written in.
	 */
	diskpartWrites: Record<string, string>;
	/** Images diskpart leaves attached when it runs, as if its `detach vdisk` failed. */
	diskpartLeavesAttached: string[];
	/**
	 * Images Windows refuses to describe or attach ("Access is denied"), as it refuses one whose log a shutdown left
	 * pending, until diskpart plays their log back (`diskpartWrites`).
	 */
	deniedUntilPlayedBack: string[];
	/** Files another program holds open, so that opening one for this process alone fails. */
	heldOpen: string[];
	/** The file diskpart copies over whichever image it selected when it runs, as a play-back of its log leaves it. */
	diskpartWritesSelected?: string;
	/** diskpart leaves whichever image it selected attached when it runs, as if its `detach vdisk` failed. */
	diskpartLeavesSelectedAttached?: boolean;
	/** The first diskpart run (counting from 1) that applies `diskpartWritesSelected`; earlier runs leave it as it was. */
	diskpartWritesFromRun?: number;
	/** How many times diskpart has run. */
	diskpartRuns?: number;
}

/** An image's disk: a reserved partition, then its data partition with a volume name and no folder. */
export function imageDisk(number: number, location: string, partitionGuid: string, volume: string): FakeDisk {
	return {
		Number: number,
		Guid: `{D${number}}`,
		Location: location,
		IsOffline: false,
		partitions: [
			{ PartitionNumber: 1, Guid: `{R${number}}`, Type: "Reserved", Size: 16_777_216, AccessPaths: [] },
			{ PartitionNumber: 2, Guid: partitionGuid, Type: "Basic", Size: 1_073_741_824, AccessPaths: [volume] },
		],
	};
}

export function emptyModel(): WindowsStorageModel {
	return {
		admin: true,
		images: {},
		attached: [],
		disks: [],
		staleMountPoints: {},
		processes: [],
		processListingDelaysMs: [],
		lockFailures: {},
		refusedDetaches: {},
		holders: [],
		holdersQueue: [],
		stuckAttached: [],
		stuckAttachedLike: [],
		fileIds: {},
		fileIdsOnMount: {},
		diskImageSilent: [],
		diskImageWithoutAttached: [],
		hangOn: "",
		shadowedAfterAdd: {},
		fail: {},
		failId: {},
		icaclsExit: 0,
		diskpartExit: 0,
		diskpartOutput: "",
		diskpartQueue: [],
		alsoAttachedOnMount: [],
		diskpartWrites: {},
		diskpartLeavesAttached: [],
		deniedUntilPlayedBack: [],
		heldOpen: [],
	};
}

/** The PowerShell defined before each script: the commands above, reading and writing the model. */
const PRELUDE = String.raw`
$global:FakeStateFile = $env:ATOMIC_TEST_WINSTORE
$global:FakeLogFile = $env:ATOMIC_TEST_WINSTORE_LOG
function global:Read-FakeState { Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable }
function global:Save-FakeState($s) { $tmp = $global:FakeStateFile + '.' + $PID + '.tmp'; $s | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $tmp; [System.IO.File]::Move($tmp, $global:FakeStateFile, $true) }
function global:Write-FakeCall([string]$name, [object[]]$parts) { $line = (@($name) + @($parts | ForEach-Object { [string]$_ })) -join [char]31; Add-Content -LiteralPath $global:FakeLogFile -Value $line }
function global:Assert-FakeOk([string]$name, $cmdlet) {
  $s = Read-FakeState
  if (-not $s.fail.ContainsKey($name)) { return $false }
  $id = if ($s.failId.ContainsKey($name)) { $s.failId[$name] } else { 'FakeFailure' }
  $cmdlet.WriteError([System.Management.Automation.ErrorRecord]::new([Exception]::new($s.fail[$name]), $id, [System.Management.Automation.ErrorCategory]::NotSpecified, $null))
  return $true
}
function global:Assert-FakeNotDenied([string]$image, $cmdlet) {
  $s = Read-FakeState
  if (-not ($s.ContainsKey('deniedUntilPlayedBack') -and @($s.deniedUntilPlayedBack) -contains $image)) { return $false }
  $cmdlet.WriteError([System.Management.Automation.ErrorRecord]::new([Exception]::new('Access is denied.'), 'HRESULT 0x80070005', [System.Management.Automation.ErrorCategory]::PermissionDenied, $null))
  return $true
}
function global:Open-FakeExclusive($a) {
  $path = @($a)[0]
  Write-FakeCall 'Open-Exclusive' @($path)
  $s = Read-FakeState
  if ($s.ContainsKey('heldOpen') -and @($s.heldOpen) -contains $path) { throw [System.IO.IOException]::new("The process cannot access the file '$path' because it is being used by another process.") }
  return [System.IO.MemoryStream]::new()
}
function global:Test-FakeDiskPresent($s, $disk) {
  $image = $null
  foreach ($k in $s.images.Keys) { if ($s.images[$k] -eq $disk.Number) { $image = $k } }
  if ($null -eq $image) { return $true }
  return [bool]($s.attached | Where-Object { $_ -eq $image })
}
function global:ConvertTo-FakePartition($disk, $p) {
  [pscustomobject]@{ DiskNumber = $disk.Number; PartitionNumber = $p.PartitionNumber; Guid = $p.Guid; Type = $p.Type; Size = $p.Size; AccessPaths = @($p.AccessPaths) }
}
function global:ConvertTo-FakeDisk($d) {
  $style = if ($d.PartitionStyle) { $d.PartitionStyle } elseif (@($d.partitions).Count -gt 0) { 'GPT' } else { 'RAW' }
  [pscustomobject]@{ Number = $d.Number; Guid = $d.Guid; Location = $d.Location; IsOffline = $d.IsOffline; PartitionStyle = $style; IsReadOnly = $d.IsReadOnly }
}
function global:Get-DiskImage {
  [CmdletBinding()] param([string]$ImagePath)
  Write-FakeCall 'Get-DiskImage' @($ImagePath)
  if (Assert-FakeOk 'Get-DiskImage' $PSCmdlet) { return }
  if (Assert-FakeNotDenied $ImagePath $PSCmdlet) { return }
  $s = Read-FakeState
  if (@($s.diskImageSilent) -contains $ImagePath) { return }
  if (@($s.diskImageWithoutAttached) -contains $ImagePath) { return [pscustomobject]@{ ImagePath = $ImagePath; FakeDiskNumber = $s.images[$ImagePath] } }
  if (-not $s.images.ContainsKey($ImagePath)) { Write-Error -Message ('The system cannot find the file specified: ' + $ImagePath) -ErrorId 'HRESULT 0x80070002'; return }
  [pscustomobject]@{ ImagePath = $ImagePath; Attached = [bool]($s.attached | Where-Object { $_ -eq $ImagePath }); FakeDiskNumber = $s.images[$ImagePath] }
}
function global:Mount-DiskImage {
  [CmdletBinding()] param([string]$ImagePath, [switch]$NoDriveLetter, [string]$Access)
  Write-FakeCall 'Mount-DiskImage' @($ImagePath, $(if ($Access) { 'Access=' + $Access } else { 'Access=ReadWrite' }))
  if (Assert-FakeOk 'Mount-DiskImage' $PSCmdlet) { return }
  if (Assert-FakeNotDenied $ImagePath $PSCmdlet) { return }
  $s = Read-FakeState
  if (-not $s.images.ContainsKey($ImagePath)) { Write-Error -Message ('No such image ' + $ImagePath); return }
  $s.attached = @(@($s.attached) + $ImagePath + @($s.alsoAttachedOnMount) | Select-Object -Unique)
  foreach ($k in @($s.fileIdsOnMount.Keys)) { $s.fileIds[$k] = $s.fileIdsOnMount[$k] }
  Save-FakeState $s
}
function global:Dismount-DiskImage {
  [CmdletBinding()] param([string]$ImagePath)
  Write-FakeCall 'Dismount-DiskImage' @($ImagePath)
  Wait-FakeRelease 'Dismount-DiskImage' $ImagePath
  if (Assert-FakeOk 'Dismount-DiskImage' $PSCmdlet) { return }
  $s = Read-FakeState
  if ($s.stuckAttached -contains $ImagePath) { return }
  foreach ($pattern in @($s.stuckAttachedLike)) { if ($ImagePath -like $pattern) { return } }
  $s.attached = @($s.attached | Where-Object { $_ -ne $ImagePath })
  if ($s.images.ContainsKey($ImagePath)) {
    foreach ($d in $s.disks) { if ($d.Number -eq $s.images[$ImagePath]) { foreach ($p in $d.partitions) { $p.AccessPaths = @($p.AccessPaths | Where-Object { $_ -like '\\?\Volume{*' }) } } }
  }
  Save-FakeState $s
}
function global:Get-Disk {
  [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, [object]$Number)
  process {
    $s = Read-FakeState
    if ($InputObject -and $InputObject.PSObject.Properties['FakeDiskNumber']) {
      if (-not $InputObject.Attached) { return }
      $Number = $InputObject.FakeDiskNumber
    }
    foreach ($d in $s.disks) {
      if (-not (Test-FakeDiskPresent $s $d)) { continue }
      if ($null -ne $Number -and $d.Number -ne [int]$Number) { continue }
      ConvertTo-FakeDisk $d
    }
  }
}
function global:Set-Disk {
  [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, [int]$Number, [bool]$IsOffline)
  process {
    if ($InputObject) { $Number = $InputObject.Number }
    Write-FakeCall 'Set-Disk' @($Number, ('IsOffline=' + $IsOffline))
    $s = Read-FakeState
    foreach ($d in $s.disks) { if ($d.Number -eq $Number) { $d.IsOffline = $IsOffline } }
    Save-FakeState $s
  }
}
function global:Initialize-Disk {
  [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, [string]$PartitionStyle)
  process {
    Write-FakeCall 'Initialize-Disk' @($InputObject.Number, $InputObject.Location, $PartitionStyle)
    if (Assert-FakeOk 'Initialize-Disk' $PSCmdlet) { return }
    $s = Read-FakeState
    foreach ($d in $s.disks) { if ($d.Number -eq $InputObject.Number) { $d.PartitionStyle = $PartitionStyle } }
    Save-FakeState $s
  }
}
function global:New-Partition {
  [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$UseMaximumSize)
  process {
    Write-FakeCall 'New-Partition' @($InputObject.Number, $InputObject.Location)
    if (Assert-FakeOk 'New-Partition' $PSCmdlet) { return }
    $s = Read-FakeState
    foreach ($d in $s.disks) {
      if ($d.Number -ne $InputObject.Number) { continue }
      $p = @{ PartitionNumber = @($d.partitions).Count + 1; Guid = '{N' + $d.Number + '}'; Type = 'Basic'; Size = 1073741824; AccessPaths = @('\\?\Volume{n' + $d.Number + '}\') }
      $d.partitions = @(@($d.partitions) + $p)
      Save-FakeState $s
      return ConvertTo-FakePartition $d $p
    }
  }
}
function global:Wait-FakeRelease([string]$name, [string]$path = '') {
  $s = Read-FakeState
  if ($s.hangOn -ne $name -and $s.hangOn -ne ($name + ':' + $path)) { return }
  for ($i = 0; $i -lt 300 -and -not (Test-Path -LiteralPath ($global:FakeStateFile + '.release')); $i++) { [System.Threading.Thread]::Sleep(100) }
}
function global:Format-Volume {
  [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, [string]$FileSystem, [string]$NewFileSystemLabel, [switch]$Confirm)
  process {
    Write-FakeCall 'Format-Volume' @($InputObject.DiskNumber, $InputObject.PartitionNumber, $FileSystem, $NewFileSystemLabel)
    Wait-FakeRelease 'Format-Volume'
    if (Assert-FakeOk 'Format-Volume' $PSCmdlet) { return }
    [pscustomobject]@{ FileSystem = $FileSystem; FileSystemLabel = $NewFileSystemLabel }
  }
}
function global:Get-Partition {
  [CmdletBinding()] param([object]$DiskNumber, [object]$PartitionNumber)
  if (Assert-FakeOk 'Get-Partition' $PSCmdlet) { return }
  $s = Read-FakeState
  foreach ($d in $s.disks) {
    if (-not (Test-FakeDiskPresent $s $d)) { continue }
    if ($null -ne $DiskNumber -and $d.Number -ne [int]$DiskNumber) { continue }
    foreach ($p in $d.partitions) {
      if ($null -ne $PartitionNumber -and $p.PartitionNumber -ne [int]$PartitionNumber) { continue }
      ConvertTo-FakePartition $d $p
    }
  }
}
function global:Get-Volume {
  [CmdletBinding()] param($Partition)
  $path = @($Partition.AccessPaths | Where-Object { $_ -like '\\?\Volume{*' }) | Select-Object -First 1
  if ($path) { [pscustomobject]@{ Path = $path } }
}
function global:Add-PartitionAccessPath {
  [CmdletBinding()] param($InputObject, [string]$AccessPath)
  Write-FakeCall 'Add-PartitionAccessPath' @($InputObject.DiskNumber, $InputObject.PartitionNumber, $AccessPath)
  if (Assert-FakeOk 'Add-PartitionAccessPath' $PSCmdlet) { return }
  $s = Read-FakeState
  foreach ($d in $s.disks) { if ($d.Number -eq $InputObject.DiskNumber) { foreach ($p in $d.partitions) { if ($p.PartitionNumber -eq $InputObject.PartitionNumber) { $p.AccessPaths = @(@($p.AccessPaths) + $AccessPath) } } } }
  if ($s.shadowedAfterAdd.ContainsKey($AccessPath)) { if (-not $s.ContainsKey('shadowed')) { $s.shadowed = @{} }; $s.shadowed[$AccessPath] = $s.shadowedAfterAdd[$AccessPath] }
  Save-FakeState $s
}
function global:Remove-PartitionAccessPath {
  [CmdletBinding()] param($InputObject, [string]$AccessPath)
  Write-FakeCall 'Remove-PartitionAccessPath' @($InputObject.DiskNumber, $InputObject.PartitionNumber, $AccessPath)
  if (Assert-FakeOk 'Remove-PartitionAccessPath' $PSCmdlet) { return }
  $s = Read-FakeState
  foreach ($d in $s.disks) { if ($d.Number -eq $InputObject.DiskNumber) { foreach ($p in $d.partitions) { if ($p.PartitionNumber -eq $InputObject.PartitionNumber) { $p.AccessPaths = @($p.AccessPaths | Where-Object { $_.TrimEnd('\') -ine $AccessPath.TrimEnd('\') }) } } } }
  Save-FakeState $s
}
function global:Get-CimInstance {
  [CmdletBinding()] param([string]$Namespace, [string]$ClassName, [string]$Filter)
  $s = Read-FakeState
  if ($ClassName -eq 'MSFT_Partition') {
    if (Assert-FakeOk 'Get-Partition' $PSCmdlet) { return }
    foreach ($d in $s.disks) { if (Test-FakeDiskPresent $s $d) { foreach ($p in $d.partitions) { ConvertTo-FakePartition $d $p } } }
    return
  }
  if ($ClassName -eq 'MSFT_Disk') {
    $number = if ($Filter -match 'Number = (\d+)') { [int]$Matches[1] } else { $null }
    foreach ($d in $s.disks) { if ((Test-FakeDiskPresent $s $d) -and ($null -eq $number -or $d.Number -eq $number)) { ConvertTo-FakeDisk $d } }
    return
  }
  $delays = @($s.processListingDelaysMs)
  $delayMs = 0
  if ($delays.Count -gt 0) {
    $delayMs = [int]$delays[0]
    $s.processListingDelaysMs = @($delays | Select-Object -Skip 1)
    Save-FakeState $s
  }
  Write-FakeCall 'Get-CimInstance' @('Win32_Process')
  if ($delayMs -gt 0) { [System.Threading.Thread]::Sleep($delayMs) }
  foreach ($p in $s.processes) { $o = [pscustomobject]$p; if ($p.CreationDate) { $o.CreationDate = [datetime]::FromFileTimeUtc([long]$p.CreationDate) }; $o }
}
function global:Get-CimAssociatedInstance {
  [CmdletBinding()] param($InputObject, [string]$ResultClassName)
  $path = @($InputObject.AccessPaths | Where-Object { $_ -like '\\?\Volume{*' }) | Select-Object -First 1
  if ($path) { [pscustomobject]@{ Path = $path; DriveType = 3; FileSystem = 'NTFS' } }
}
function global:icacls.exe {
  Write-FakeCall 'icacls.exe' $args
  $s = Read-FakeState
  $global:LASTEXITCODE = $s.icaclsExit
  if ($s.icaclsExit -ne 0) { 'Access is denied.' }
}
function global:diskpart.exe {
  $s = Read-FakeState
  # Commands come from a script file (diskpart /s FILE), where diskpart stops at the first command that fails, or
  # typed into its input, where it goes on with the next one.
  $fromFile = $args.Count -ge 2
  $lines = if ($fromFile) { @(Get-Content -LiteralPath $args[1]) } else { @($input) }
  Write-FakeCall 'diskpart.exe' @($lines -join ' | ')
  $exit = $s.diskpartExit; $output = $s.diskpartOutput
  if (@($s.diskpartQueue).Count -gt 0) {
    $next = @($s.diskpartQueue)[0]
    $s.diskpartQueue = @(@($s.diskpartQueue) | Select-Object -Skip 1)
    $exit = [int]$next.exit; $output = $next.output
  }
  # A run that succeeds makes the image it creates: a new empty disk, shown while the image is attached.
  $created = [regex]::Match(($lines -join [char]10), 'create vdisk file="([^"]+)"')
  if ($exit -eq 0 -and $created.Success -and -not $s.images.ContainsKey($created.Groups[1].Value)) {
    $number = 10; foreach ($d in $s.disks) { if ($d.Number -ge $number) { $number = $d.Number + 1 } }
    $s.images[$created.Groups[1].Value] = $number
    $s.disks = @(@($s.disks) + @{ Number = $number; Guid = '{D' + $number + '}'; Location = $created.Groups[1].Value; IsOffline = $false; partitions = @(); PartitionStyle = 'RAW' })
  }
  if ($exit -eq 0 -and $created.Success -and -not (Test-Path -LiteralPath $created.Groups[1].Value)) { Set-Content -LiteralPath $created.Groups[1].Value -Value 'new image' }
  Save-FakeState $s
  $global:LASTEXITCODE = $exit
  $selected = $null
  $failed = $false
  foreach ($line in $lines) {
    if ($line -match '^select vdisk file="(.*)"$') { $selected = $Matches[1] }
    elseif ($line -eq 'attach vdisk' -and $null -ne $selected -and @($s.attached) -contains $selected) {
      'Virtual Disk Service error: The virtual disk is already attached.'
      $global:LASTEXITCODE = -2147212246
      $failed = $true
      if ($fromFile) { return }
    }
    elseif ($line -eq 'detach vdisk' -and $failed) {
      $s.attached = @(@($s.attached) | Where-Object { $_ -ne $selected })
      Save-FakeState $s
    }
  }
  if ($failed) { return }
  if ($exit -eq 0 -and $s.ContainsKey('diskpartWrites')) {
    foreach ($k in $s.diskpartWrites.Keys) { Copy-Item -LiteralPath $s.diskpartWrites[$k] -Destination $k -Force }
    if ($s.ContainsKey('deniedUntilPlayedBack')) { $s.deniedUntilPlayedBack = @(@($s.deniedUntilPlayedBack) | Where-Object { -not $s.diskpartWrites.ContainsKey($_) }); Save-FakeState $s }
  }
  $s.diskpartRuns = $(if ($s.ContainsKey('diskpartRuns')) { [int]$s.diskpartRuns } else { 0 }) + 1; Save-FakeState $s
  $fromRun = $(if ($s.ContainsKey('diskpartWritesFromRun') -and $s.diskpartWritesFromRun) { [int]$s.diskpartWritesFromRun } else { 1 })
  if ($exit -eq 0 -and $s.diskpartRuns -ge $fromRun -and $s.ContainsKey('diskpartWritesSelected') -and $s.diskpartWritesSelected -and $null -ne $selected) { Copy-Item -LiteralPath $s.diskpartWritesSelected -Destination $selected -Force }
  if ($s.ContainsKey('diskpartLeavesAttached') -and @($s.diskpartLeavesAttached).Count -gt 0) { $s.attached = @(@($s.attached) + @($s.diskpartLeavesAttached) | Select-Object -Unique); Save-FakeState $s }
  if ($s.ContainsKey('diskpartLeavesSelectedAttached') -and $s.diskpartLeavesSelectedAttached -and $null -ne $selected) { $s.images[$selected] = 9; $s.attached = @(@($s.attached) + $selected | Select-Object -Unique); Save-FakeState $s }
  $output
}
function global:Add-Type {
  [CmdletBinding()] param([string]$TypeDefinition)
  $class = [regex]::Match($TypeDefinition, 'public static class (\w+)').Groups[1].Value
  Write-FakeCall 'Add-Type' @($class)
}
function global:Get-FakeAttributes([string]$path) {
  $s = Read-FakeState
  if ($s.staleMountPoints.ContainsKey($path + '\')) { return [System.IO.FileAttributes]::ReparsePoint -bor [System.IO.FileAttributes]::Directory }
  return [System.IO.File]::GetAttributes($path)
}
function global:Start-Sleep { [CmdletBinding()] param([int]$Milliseconds, [int]$Seconds) if ($Seconds -gt 0) { Write-FakeCall 'Start-Sleep' @($Seconds) } }
class AtomicMountPoint {
  static [string] VolumeAt([string]$folder) {
    $s = Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable
    if ($s.ContainsKey('shadowed') -and $s.shadowed.ContainsKey($folder)) { return $s.shadowed[$folder] }
    $want = $folder.TrimEnd('\')
    foreach ($d in $s.disks) {
      if (-not (Test-FakeDiskPresent $s $d)) { continue }
      foreach ($p in $d.partitions) {
        if (@($p.AccessPaths | Where-Object { $_.TrimEnd('\') -ieq $want }).Count -gt 0) { return @($p.AccessPaths | Where-Object { $_ -like '\\?\Volume{*' })[0] }
      }
    }
    return $null
  }
  static [bool] Remove([string]$folder) {
    Write-FakeCall 'AtomicMountPoint.Remove' @($folder)
    $s = Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable
    if ($s.fail.ContainsKey('AtomicMountPoint.Remove')) { return $false }
    $s.staleMountPoints.Remove($folder)
    Save-FakeState $s
    return $true
  }
  static [string] ReparseTarget([string]$folder) {
    $s = Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable
    if ($s.staleMountPoints.ContainsKey($folder)) { return $s.staleMountPoints[$folder] }
    return $null
  }
}
class AtomicWorktreeVolume {
  static [object] LockAndDismount([string]$volume) {
    Write-FakeCall 'AtomicWorktreeVolume.LockAndDismount' @($volume)
    $s = Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable
    $left = 0
    if ($s.lockFailures.ContainsKey($volume)) { $left = [int]$s.lockFailures[$volume] }
    if ($left -gt 0) { $s.lockFailures[$volume] = $left - 1; Save-FakeState $s; return $null }
    if ($null -eq $global:FakeDetachRefused) {
      $global:FakeDetachRefused = $false
      if ($s.refusedDetaches -and $s.refusedDetaches.ContainsKey($volume)) {
        $runs = [int]$s.refusedDetaches[$volume]
        if ($runs -ne 0) {
          $global:FakeDetachRefused = $true
          if ($runs -gt 0) { $s.refusedDetaches[$volume] = $runs - 1; Save-FakeState $s }
        }
      }
    }
    if ($global:FakeDetachRefused) { return $null }
    return [FakeVolumeLock]::new($volume)
  }
  static [string[]] RecentFiles([string]$root, [int]$limit) {
    Write-FakeCall 'AtomicWorktreeVolume.RecentFiles' @($root, $limit)
    return @(($root + '\recent.txt'))
  }
  static [string[]] Holders([string[]]$files) {
    Write-FakeCall 'AtomicWorktreeVolume.Holders' @($files -join ',')
    $s = Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable
    if (@($s.holdersQueue).Count -gt 0) {
      $next = @($s.holdersQueue)[0]
      $s.holdersQueue = @(@($s.holdersQueue) | Select-Object -Skip 1)
      Save-FakeState $s
      return @($next)
    }
    return @($s.holders)
  }
}
class FakeFileHandle {
  [string]$Path
  [string]$Id
  FakeFileHandle([string]$path, [string]$id) { $this.Path = $path; $this.Id = $id }
  [void] Dispose() { }
}
class AtomicFileIdentity {
  static [FakeFileHandle] Open([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { throw ('The system cannot find the file specified: ' + $path) }
    $s = Get-Content -Raw -LiteralPath $global:FakeStateFile | ConvertFrom-Json -AsHashtable
    $id = if ($s.fileIds.ContainsKey($path)) { $s.fileIds[$path] } else { 'id:' + $path }
    return [FakeFileHandle]::new($path, $id)
  }
  static [string] Of([FakeFileHandle]$handle) { return $handle.Id }
}
class FakeVolumeLock {
  [string]$Volume
  FakeVolumeLock([string]$volume) { $this.Volume = $volume }
  [void] Dispose() { Write-FakeCall 'FakeVolumeLock.Dispose' @($this.Volume) }
}
`;

/** The Administrator check and SID lookup of the scripts, which the stand-in answers itself. */
const ADMIN_CHECK =
	"([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
const CURRENT_SID = "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
/** The SID the stand-in reports for the current user. */
export const STAND_IN_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";

/** The PowerShell 7 executable on PATH, or `undefined` when there is none. */
export const pwshExecutable: string | undefined = (() => {
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		for (const name of process.platform === "win32" ? ["pwsh.exe"] : ["pwsh"]) {
			const candidate = join(dir.trim(), name);
			if (dir.trim() !== "" && existsSync(candidate)) return candidate;
		}
	}
	return undefined;
})();

/** What the stand-in answers in place of Windows: the Administrator check, the SID, and a folder's attributes. */
const SCRIPT_REWRITES: readonly (readonly [string, string])[] = [
	[ADMIN_CHECK, "((Read-FakeState).admin)"],
	["(Join-Path ([Environment]::SystemDirectory) 'diskpart.exe')", "'diskpart.exe'"],
	[CURRENT_SID, `'${STAND_IN_SID}'`],
	["[System.IO.File]::GetAttributes(", "(Get-FakeAttributes "],
	// The open that tells a file no other program holds open.
	["[System.IO.File]::Open($img, 'Open', 'Read', 'None')", "(Open-FakeExclusive $img)"],
	// The stand-in defines the Storage commands itself.
	["Import-Module Storage", "$null = $null"],
];

/** Rewrites what the model answers in place of Windows (`SCRIPT_REWRITES`); the rest runs as written. */
export function standInScript(script: string): string {
	return SCRIPT_REWRITES.reduce((text, [from, to]) => text.replaceAll(from, to), script);
}

/** How long one PowerShell run of a script may take before the test fails, instead of waiting for its own deadline. */
const POWERSHELL_RUN_TIMEOUT_MS = 60_000;

/** A model on disk, the calls the stand-in logged against it, and how to run a script against it. */
export interface WindowsStorageStandIn {
	readonly dir: string;
	readonly stateFile: string;
	readonly logFile: string;
	readonly preludeFile: string;
	/** Environment variables a PowerShell process needs to use this model. */
	readonly env: Record<string, string>;
	read(): WindowsStorageModel;
	write(model: WindowsStorageModel): void;
	update(change: (model: WindowsStorageModel) => void): void;
	/** Each call as its command name followed by its arguments. */
	calls(): string[][];
	/** The calls to one command, as their arguments. */
	callsTo(name: string): string[][];
	/** Runs `script` (as the snapshot code builds it) against the model, with `input` as its standard input. */
	run(
		script: string,
		extraEnv?: Record<string, string>,
		input?: string,
	): { exitCode: number; stdout: string; stderr: string };
	dispose(): void;
}

export function createWindowsStorageStandIn(model: WindowsStorageModel = emptyModel()): WindowsStorageStandIn {
	const dir = mkdtempSync(join(tmpdir(), "atomic-win-storage-"));
	const stateFile = join(dir, "state.json");
	const logFile = join(dir, "calls.log");
	const preludeFile = join(dir, "prelude.ps1");
	writeFileSync(preludeFile, PRELUDE);
	writeFileSync(logFile, "");
	const env = {
		ATOMIC_TEST_WINSTORE: stateFile,
		ATOMIC_TEST_WINSTORE_LOG: logFile,
		ATOMIC_TEST_WINSTORE_PRELUDE: preludeFile,
		// PowerShell 7 colours its error messages unless the terminal is dumb.
		TERM: "dumb",
	};
	const standIn: WindowsStorageStandIn = {
		dir,
		stateFile,
		logFile,
		preludeFile,
		env,
		read: () => JSON.parse(readFileSync(stateFile, "utf8")) as WindowsStorageModel,
		// A whole new file renamed over the old one, as the stand-in's own saves do: a reader never sees half of it.
		write: (next) => {
			const temporary = `${stateFile}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify(next, null, 2));
			renameSync(temporary, stateFile);
		},
		update: (change) => {
			const next = standIn.read();
			change(next);
			standIn.write(next);
		},
		calls: () =>
			readFileSync(logFile, "utf8")
				.split(/\r?\n/u)
				.filter((line) => line.length > 0)
				.map((line) => line.split("\u001f")),
		callsTo: (name) =>
			standIn
				.calls()
				.filter(([command]) => command === name)
				.map(([, ...args]) => args),
		run: (script, extraEnv = {}, input = "") => {
			if (pwshExecutable === undefined) throw new Error("PowerShell 7 (pwsh) is not on PATH");
			const res = spawnSync(
				pwshExecutable,
				["-NoProfile", "-NonInteractive", "-Command", `. '${preludeFile}'; ${standInScript(script)}`],
				{
					encoding: "utf8",
					env: { ...process.env, ...env, ...extraEnv },
					input,
					timeout: POWERSHELL_RUN_TIMEOUT_MS,
				},
			);
			if (res.error !== undefined) {
				throw new Error(
					`PowerShell 7 didn't finish the script within ${POWERSHELL_RUN_TIMEOUT_MS / 1000} s or couldn't start: ${res.error.message}`,
				);
			}
			return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
		},
		dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
	};
	standIn.write(model);
	return standIn;
}

/**
 * Puts a `powershell.exe` on PATH (off Windows) that runs the script the code passes to `-Command` with PowerShell 7
 * against `standIn`'s model, and logs each run as a call to `powershell.exe`. Stopping it stops PowerShell with it, as
 * stopping `powershell.exe` does on Windows. Returns the function that takes it off PATH again.
 */
export function installPowerShellShim(standIn: WindowsStorageStandIn): () => void {
	if (pwshExecutable === undefined) throw new Error("PowerShell 7 (pwsh) is not on PATH");
	const shimDir = join(standIn.dir, "bin");
	const shim = join(shimDir, "powershell.exe");
	const shimScript = join(shimDir, "shim.mjs");
	spawnSync("mkdir", ["-p", shimDir]);
	writeFileSync(
		shimScript,
		[
			'import { spawn } from "node:child_process";',
			'import { appendFileSync } from "node:fs";',
			"let stopped = false;",
			"let spawned = false;",
			"let exited = false;",
			"let child;",
			"const stop = () => {",
			"  stopped = true;",
			"  if (child === undefined || exited) { process.exit(1); return; }",
			'  child.kill("SIGKILL");',
			"};",
			'for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(name, stop);',
			"const args = process.argv.slice(2);",
			`appendFileSync(${JSON.stringify(standIn.logFile)}, "powershell.exe\\n");`,
			'const script = args[args.indexOf("-Command") + 1];',
			`const rewrites = ${JSON.stringify(SCRIPT_REWRITES)};`,
			"const patched = rewrites.reduce((text, [from, to]) => text.replaceAll(from, to), script);",
			`child = spawn(${JSON.stringify(pwshExecutable)}, ["-NoProfile", "-NonInteractive", "-Command", \`. '${standIn.preludeFile}'; \${patched}\`], { stdio: "inherit", env: { ...process.env, ...${JSON.stringify(standIn.env)} } });`,
			`const timer = setTimeout(() => { process.stderr.write("PowerShell 7 didn't finish the script within ${POWERSHELL_RUN_TIMEOUT_MS / 1000} s\\n"); child.kill("SIGKILL"); }, ${POWERSHELL_RUN_TIMEOUT_MS});`,
			'child.once("spawn", () => { spawned = true; });',
			'child.on("error", (error) => { if (spawned || child.pid !== undefined || error?.syscall === "kill") { process.stderr.write("PowerShell 7 couldn\'t be stopped: " + error.message + "\\n"); return; } exited = true; clearTimeout(timer); if (!stopped) process.stderr.write("PowerShell 7 couldn\'t start: " + error.message + "\\n"); process.exit(1); });',
			'child.on("exit", (code) => { exited = true; clearTimeout(timer); process.exit(stopped ? 1 : (code ?? 1)); });',
		].join("\n"),
	);
	writeFileSync(shim, `#!/bin/sh\nexec node "${shimScript}" "$@"\n`);
	chmodSync(shim, 0o755);
	const savedPath = process.env.PATH;
	process.env.PATH = `${shimDir}${delimiter}${savedPath ?? ""}`;
	return () => {
		process.env.PATH = savedPath;
	};
}
