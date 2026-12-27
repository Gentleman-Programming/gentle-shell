#requires -Version 7.0
<#
.SYNOPSIS
Report local Windows product executables as JSON without launching them.
.PARAMETER LiteralPath
Inspect only these absolute local files or immediate directory contents instead of defaults.
.EXAMPLE
.\scripts\windows-inventory.ps1 -LiteralPath 'C:\Review', 'D:\Stage\engram.exe'
#>
[CmdletBinding()]
param([ValidateNotNullOrEmpty()][string[]]$LiteralPath)

$ErrorActionPreference = 'Stop'
$files = [Collections.Generic.List[object]]::new()
$errors = [Collections.Generic.List[object]]::new()
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$names = 'engram.exe','gentle-ai.exe','gentle-shell-gpui.exe','gentle-shell-server.exe'
$setup = '^gentle-shell-gpui-[0-9]+\.[0-9]+\.[0-9]+-windows-x86_64-setup\.exe\z'

function Add-Failure($path, $reason) {
    $errors.Add(@{ path = $path; reason = $reason })
}

function Read-Executable($path) {
    if (!$seen.Add($path)) { return }
    $row = [ordered]@{
        path = $path; fileVersion = $null; productVersion = $null; sha256 = $null
        signature = 'Unavailable'; publisher = $null
    }
    $files.Add($row)
    try {
        $row.sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
        if ($info.FileVersion) { $row.fileVersion = $info.FileVersion }
        if ($info.ProductVersion) { $row.productVersion = $info.ProductVersion }
    } catch { Add-Failure $path 'File read failed' }
    # Signatures are only checked on Windows; elsewhere 'Unavailable' is expected, not an error.
    if (!$IsWindows) { return }
    try {
        $sig = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $path
        if ($null -eq $sig.Status) { throw 'No status' }
        $row.signature = $sig.Status.ToString()
        $cert = $sig.SignerCertificate
        if ($cert) {
            $row.publisher = @{ subject = $cert.Subject; issuer = $cert.Issuer; thumbprint = $cert.Thumbprint }
        }
    } catch [System.Management.Automation.CommandNotFoundException] {
        $row.signature = 'Unavailable'
        Add-Failure $path 'Signature check unavailable'
    } catch {
        $row.signature = 'Error'
        Add-Failure $path 'Signature check failed'
    }
}

# Check ancestors before reading a child. Do not follow junctions or cloud placeholders.
function Get-LocalAttributes($path) {
    if (![IO.Path]::IsPathFullyQualified($path) -or $path -match '^[\\/]{2}' -or
        ($IsWindows -and $path -notmatch '^[a-z]:[\\/][^:]*\z')) { throw 'Local path required' }
    $root = [IO.Path]::GetPathRoot($path)
    if ($IsWindows -and [IO.DriveInfo]::new($root).DriveType -ne 'Fixed') { throw 'Fixed disk required' }
    $current = $root
    $attrs = [IO.FileAttributes]::Directory
    foreach ($part in $path.Substring($root.Length).Split([IO.Path]::DirectorySeparatorChar)) {
        if (!$part) { continue }
        $current = [IO.Path]::Combine($current, $part)
        $attrs = [IO.File]::GetAttributes($current)
        if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Link excluded' }
    }
    return $attrs
}

$reasons = 'Local path required','Fixed disk required','Link excluded','Unsupported file','Expected a file'

# Only internal layout segments may expand; user paths are always literal.
# Only explicit paths (user input or files found in a directory) report rejections;
# default locations that cannot be used are skipped silently.
function Visit-Path([string]$path, [string[]]$layout, [switch]$explicit, [switch]$fileOnly) {
    try {
        if (![IO.Path]::IsPathFullyQualified($path) -or $path -match '^[\\/]{2}') { throw 'Local path required' }
        $path = [IO.Path]::GetFullPath($path)
        $attrs = Get-LocalAttributes $path
        if (!($attrs -band [IO.FileAttributes]::Directory)) {
            $name = [IO.Path]::GetFileName($path)
            if ($layout.Count -or ($name -notin $names -and $name -notmatch $setup)) { throw 'Unsupported file' }
            Read-Executable $path
        } elseif ($fileOnly) {
            throw 'Expected a file'
        } elseif ($layout.Count) {
            $head, $tail = $layout
            if ($head.Contains('*')) {
                foreach ($dir in [IO.Directory]::EnumerateDirectories($path, $head)) {
                    Visit-Path $dir $tail
                }
            } else {
                Visit-Path ([IO.Path]::Combine($path, $head)) $tail -fileOnly:($head -in $names)
            }
        } else {
            foreach ($item in [IO.Directory]::EnumerateFiles($path, '*.exe')) {
                $name = [IO.Path]::GetFileName($item)
                if ($name -in $names -or $name -match $setup) { Visit-Path $item -explicit -fileOnly }
            }
        }
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
        if ($explicit) { Add-Failure $path 'Missing path' }
    } catch {
        if (!$explicit) { return }
        $reason = if ($_.Exception.Message -in $reasons) { $_.Exception.Message }
            elseif ($_.Exception -is [UnauthorizedAccessException] -or
                $_.Exception.InnerException -is [UnauthorizedAccessException]) { 'Access denied' }
            else { 'Unsupported or inaccessible path' }
        Add-Failure $path $reason
    }
}

function Visit-Bundle($base, $prefix) {
    if (!$base) { return }
    Visit-Path $base @($prefix,'runtime','engram-*','engram.exe')
    Visit-Path $base @($prefix,'versions','*','node_modules','gentle-pi','.gentle-ai','*','gentle-ai.exe')
}

if ($PSBoundParameters.ContainsKey('LiteralPath')) {
    foreach ($item in $LiteralPath) { Visit-Path $item -explicit }
} else {
    foreach ($entry in $env:PATH -split [IO.Path]::PathSeparator) {
        if ($entry) { Visit-Path $entry.Trim('"') }
    }
    if ($env:LOCALAPPDATA) { Visit-Path $env:LOCALAPPDATA @('Programs','Gentle Shell') }
    Visit-Bundle $env:LOCALAPPDATA 'gentle-shell'
    Visit-Bundle $env:USERPROFILE '.gentle-shell-bundle'
}
ConvertTo-Json -InputObject @{ files = $files; errors = $errors } -Depth 6
if ($errors.Count) { exit 1 }
exit 0
