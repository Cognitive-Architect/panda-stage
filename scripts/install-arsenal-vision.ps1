# Optional per-user Chinese-CLIP weights. No application launch or asset access.
[CmdletBinding()]
param(
  [string]$Destination = (Join-Path $env:APPDATA 'Panda Stage Arsenal\models\chinese-clip-vit-b-16'),
  [string]$FromDirectory
)
$ErrorActionPreference = 'Stop'
$revision = '18ab3f78a52163f81ecdb700f2d26eb3a01b3b7b'
$origin = "https://huggingface.co/i-dj/chinese-clip-onnx/resolve/$revision/chinese-clip-vit-b-16"
$checksums = [ordered]@{
  'vocab.txt' = '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c'
  'visual.onnx' = '411673a1bfcc3be93e88a1cff20efdbc00fbe4643151a49a9621dfc0d0fa3f5a'
  'text.onnx' = '9374b34d74a1a78a1c94d965ad1406a69993099787703e18e98e278f1e52b272'
}
New-Item -ItemType Directory -Force -Path $Destination | Out-Null
foreach ($name in $checksums.Keys) {
  $target = Join-Path $Destination $name
  if (Test-Path -LiteralPath $target) {
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash -eq $checksums[$name]) { continue }
    throw "Different file already present at $target. Move it aside before installing."
  }
  $part = Join-Path $Destination ([guid]::NewGuid().ToString() + '.part')
  try {
    if ($FromDirectory) {
      Copy-Item -LiteralPath (Join-Path $FromDirectory $name) -Destination $part
    } else {
      curl.exe --fail --location --proto '=https' --retry 2 --connect-timeout 30 --output $part "$origin/$name"
      if ($LASTEXITCODE) { throw "Could not download $name" }
    }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $part).Hash -ne $checksums[$name]) {
      throw "Incorrect model file for $name"
    }
    Move-Item -LiteralPath $part -Destination $target
  } finally {
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part }
  }
}
Write-Output "Chinese-CLIP is ready at $Destination"
