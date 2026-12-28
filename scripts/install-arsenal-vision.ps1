# Optional per-user Chinese-CLIP weights. No application launch or asset access.
[CmdletBinding()]
param(
  [string]$Destination = (Join-Path $env:APPDATA 'Panda Stage Arsenal\models\chinese-clip-vit-b-16'),
  [string]$FromDirectory,
  [string]$PackageManifest,
  [switch]$Replace,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$revision = '18ab3f78a52163f81ecdb700f2d26eb3a01b3b7b'
$origin = "https://huggingface.co/i-dj/chinese-clip-onnx/resolve/$revision/chinese-clip-vit-b-16"
$format = 'panda-stage-chinese-clip-onnx-v1'
$manifestName = 'arsenal-vision-package.json'
$files = [ordered]@{
  'vocab.txt' = [ordered]@{ bytes = 109540; sha256 = '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c' }
  'visual.onnx' = [ordered]@{ bytes = 344958414; sha256 = '411673a1bfcc3be93e88a1cff20efdbc00fbe4643151a49a9621dfc0d0fa3f5a' }
  'text.onnx' = [ordered]@{ bytes = 408498740; sha256 = '9374b34d74a1a78a1c94d965ad1406a69993099787703e18e98e278f1e52b272' }
}
if ($Uninstall -and ($FromDirectory -or $PackageManifest -or $Replace)) {
  throw 'Use -Uninstall without installation or replacement arguments.'
}
if ($PackageManifest -and !$FromDirectory) {
  throw 'A compatible package manifest requires an explicitly selected local -FromDirectory. No alternate model will be downloaded.'
}

function Assert-RegularFile([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer -or ([long]$item.Attributes -band (0x400000 -bor 0x40000 -bor 0x1000 -bor 0x400))) {
    throw "Expected a regular local file: $Path"
  }
  return $item
}

function Read-Package([string]$Path) {
  $item = Assert-RegularFile $Path
  if ($item.Length -le 0 -or $item.Length -gt 16KB) { throw 'Invalid package manifest size.' }
  $package = Get-Content -Raw -Encoding UTF8 -LiteralPath $Path | ConvertFrom-Json
  if ((($package.PSObject.Properties.Name | Sort-Object) -join ',') -cne 'files,format,revision' -or
      $package.format -cne $format -or $package.revision -isnot [string] -or
      $package.revision -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' -or
      (($package.files.PSObject.Properties.Name | Sort-Object) -join ',') -cne 'text.onnx,visual.onnx,vocab.txt') {
    throw 'Unsupported compatible package declaration.'
  }
  $normalized = [ordered]@{}
  foreach ($name in $files.Keys) {
    $entry = $package.files.PSObject.Properties[$name].Value
    $max = if ($name -eq 'vocab.txt') { 16MB } else { 2GB }
    if ((($entry.PSObject.Properties.Name | Sort-Object) -join ',') -cne 'bytes,sha256' -or
        ($entry.bytes -isnot [int] -and $entry.bytes -isnot [long]) -or $entry.bytes -le 0 -or $entry.bytes -gt $max -or
        $entry.sha256 -isnot [string] -or $entry.sha256 -cnotmatch '^[0-9a-f]{64}$') {
      throw "Invalid package declaration for $name."
    }
    $normalized[$name] = [ordered]@{ bytes = $entry.bytes; sha256 = $entry.sha256 }
  }
  return [ordered]@{ format = $format; revision = $package.revision; files = $normalized }
}

# Whole-directory renames may only touch the dedicated three-file model package.
# A confirmation to replace/uninstall a model is never authority to relocate
# arbitrary profile data or other user files, even inside a valid model folder.
function Assert-ModelDirectory([string]$Path) {
  if (!(Test-Path -LiteralPath $Path)) { return }
  $directory = Get-Item -LiteralPath $Path -Force
  if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The selected installation path is not a regular directory.'
  }
  $allowedFiles = @($files.Keys) + @($manifestName)
  foreach ($entry in (Get-ChildItem -LiteralPath $Path -Force)) {
    if ($allowedFiles -cnotcontains $entry.Name -or $entry.PSIsContainer -or
        ([long]$entry.Attributes -band (0x400000 -bor 0x40000 -bor 0x1000 -bor 0x400))) {
      throw 'Destination contains other files, not a dedicated model package. No directory will be moved.'
    }
  }
}

function Get-FileWitness([string]$Path) {
  $item = Assert-RegularFile $Path
  return "$($item.Length):$($item.CreationTimeUtc.Ticks):$($item.LastWriteTimeUtc.Ticks):$([long]$item.Attributes)"
}

function Confirm-StagedPackage([string]$Path, $Witness) {
  Assert-ModelDirectory $Path
  foreach ($name in $Witness.Keys) {
    if ((Get-FileWitness (Join-Path $Path $name)) -cne $Witness[$name]) {
      throw "Staged model package changed before activation: $name"
    }
  }
}

# Windows PowerShell's Get-FileHash cmdlet can be unavailable in restricted
# module environments. Hash the exact open stream with the framework primitive.
function Get-StreamSha256([IO.Stream]$Stream) {
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try {
    return [BitConverter]::ToString($sha256.ComputeHash($Stream)).Replace('-', '').ToLowerInvariant()
  } finally { $sha256.Dispose() }
}

function Test-Weight([string]$Path, $Entry) {
  if (!(Test-Path -LiteralPath $Path)) { return $false }
  $null = Assert-RegularFile $Path
  $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    return $stream.Length -eq $Entry.bytes -and (Get-StreamSha256 $stream) -ceq $Entry.sha256
  } finally { $stream.Dispose() }
}

$package = [ordered]@{ format = $format; revision = $revision; files = $files }
if ($PackageManifest) { $package = Read-Package $PackageManifest }
$destinationFull = [IO.Path]::GetFullPath($Destination)
$parent = [IO.Path]::GetDirectoryName($destinationFull)
$leaf = [IO.Path]::GetFileName($destinationFull)
if (!$parent -or !$leaf -or $destinationFull -eq $parent) { throw 'Choose a dedicated model directory, not a drive root.' }
Assert-ModelDirectory $destinationFull
New-Item -ItemType Directory -Force -Path $parent | Out-Null
$lockPath = Join-Path $parent ('.' + $leaf + '.install.lock')
# A process crash releases the exclusive handle. Keep the lock file itself;
# removing it between processes can allow two installers to hold different locks.
$lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$stage = $null
$backup = $null
try {
  $exists = Test-Path -LiteralPath $destinationFull
  Assert-ModelDirectory $destinationFull
  if ($Uninstall) {
    if (!$exists) { Write-Output 'No active model package.'; return }
    if (!(Test-Path -LiteralPath (Join-Path $destinationFull $manifestName)) -and
        !($files.Keys | Where-Object { Test-Path -LiteralPath (Join-Path $destinationFull $_) })) {
      throw 'No recognized model files in this directory; refusing to move it.'
    }
    Assert-ModelDirectory $destinationFull
    $backup = $destinationFull + '.backup-' + [guid]::NewGuid().ToString('N')
    [IO.Directory]::Move($destinationFull, $backup)
    Write-Output "Model disabled. Prior files preserved at $backup. Basic search remains available."
    return
  }

  $installedManifestPath = Join-Path $destinationFull $manifestName
  $sameDeclaration = !$PackageManifest
  if (Test-Path -LiteralPath $installedManifestPath) {
    $sameDeclaration = $false
    try {
      $installed = Read-Package $installedManifestPath
      $sameDeclaration = ($installed | ConvertTo-Json -Depth 5 -Compress) -ceq ($package | ConvertTo-Json -Depth 5 -Compress)
    } catch { if (!$Replace) { throw }; $sameDeclaration = $false }
  }
  $matching = @{}
  $hasModel = (Test-Path -LiteralPath $installedManifestPath) -or
    [bool]($files.Keys | Where-Object { Test-Path -LiteralPath (Join-Path $destinationFull $_) })
  $hasDifferent = !$sameDeclaration -and $hasModel
  foreach ($name in $package.files.Keys) {
    $target = Join-Path $destinationFull $name
    $matching[$name] = Test-Weight $target $package.files[$name]
    if ((Test-Path -LiteralPath $target) -and !$matching[$name]) { $hasDifferent = $true }
  }
  if ($hasDifferent -and !$Replace) {
    throw 'Different active package. Close Panda Stage, then explicitly use -Replace to keep the old package as a backup.'
  }
  if ($sameDeclaration -and !($matching.Values -contains $false)) {
    Write-Output "Chinese-CLIP package $($package.revision) is already present at $destinationFull."
    return
  }

  # Build the complete package beside the destination. The active directory
  # remains untouched until every staged file has the declared size and digest.
  $stage = $destinationFull + '.stage-' + [guid]::NewGuid().ToString('N')
  New-Item -ItemType Directory -Path $stage | Out-Null
  foreach ($name in $package.files.Keys) {
    $target = Join-Path $stage $name
    if ($matching[$name]) {
      Copy-Item -LiteralPath (Join-Path $destinationFull $name) -Destination $target
    } elseif ($FromDirectory) {
      $source = Join-Path $FromDirectory $name
      $null = Assert-RegularFile $source
      Copy-Item -LiteralPath $source -Destination $target
    } else {
      curl.exe --fail --location --proto '=https' --retry 2 --connect-timeout 30 --output $target "$origin/$name"
      if ($LASTEXITCODE) { throw "Could not download $name" }
    }
  }
  [IO.File]::WriteAllText((Join-Path $stage $manifestName), ($package | ConvertTo-Json -Depth 5))

  # Verify the complete staged set after all copying/downloading, keeping each
  # checked stream open read-only (no sharing for writes or deletes) through
  # the remaining checks. Close before Windows directory rename, then re-pin
  # the same metadata immediately before publishing; no second full hash.
  $stageWitness = [ordered]@{}
  $streams = @()
  try {
    foreach ($name in $package.files.Keys) {
      $target = Join-Path $stage $name
      $before = Get-FileWitness $target
      $stream = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
      $streams += $stream
      if ($stream.Length -ne $package.files[$name].bytes -or
          (Get-StreamSha256 $stream) -cne $package.files[$name].sha256 -or
          (Get-FileWitness $target) -cne $before) { throw "Incorrect model file for $name" }
      $stageWitness[$name] = $before
    }
    $manifestPath = Join-Path $stage $manifestName
    $before = Get-FileWitness $manifestPath
    $manifestStream = [IO.File]::Open($manifestPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $streams += $manifestStream
    $stagedManifest = Read-Package $manifestPath
    if (($stagedManifest | ConvertTo-Json -Depth 5 -Compress) -cne ($package | ConvertTo-Json -Depth 5 -Compress) -or
        (Get-FileWitness $manifestPath) -cne $before) { throw 'Staged package manifest changed.' }
    $stageWitness[$manifestName] = $before
    Confirm-StagedPackage $stage $stageWitness
  } finally {
    foreach ($stream in $streams) { $stream.Dispose() }
  }
  Confirm-StagedPackage $stage $stageWitness

  # Both moves are same-volume directory renames. If activation fails, restore
  # the old name; if interrupted after the first rename, the old bytes remain
  # in a named backup and runtime falls back to basic search.
  if ($exists) {
    Assert-ModelDirectory $destinationFull
    $backup = $destinationFull + '.backup-' + [guid]::NewGuid().ToString('N')
    [IO.Directory]::Move($destinationFull, $backup)
  }
  try {
    Confirm-StagedPackage $stage $stageWitness
    [IO.Directory]::Move($stage, $destinationFull)
    $stage = $null
  } catch {
    if ($backup -and !(Test-Path -LiteralPath $destinationFull)) {
      try { [IO.Directory]::Move($backup, $destinationFull); $backup = $null }
      catch { Write-Warning "Restore the previous package manually from $backup." }
    }
    throw
  }
  if ($backup) { Write-Output "Previous package preserved at $backup" }
  Write-Output "Chinese-CLIP package $($package.revision) installed at $destinationFull. Runtime compatibility is checked by the application."
} finally {
  # Remove only this installer-created staging directory; never delete an old
  # package or user-selected source. Interrupted stages can be removed manually.
  try {
    if ($stage -and (Test-Path -LiteralPath $stage)) {
      $stagedDirectory = Get-Item -LiteralPath $stage -Force
      if ($stagedDirectory.PSIsContainer -and !($stagedDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        try {
          Assert-ModelDirectory $stage
          Remove-Item -LiteralPath $stage -Recurse -Force
        } catch { Write-Warning "Staging directory could not be safely cleaned; review $stage manually." }
      }
    }
  } finally { $lock.Dispose() }
}
