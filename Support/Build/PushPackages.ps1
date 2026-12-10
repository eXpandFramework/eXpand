# The publish gate: which packages may be pushed, and what a refused push does.
#
# nuget.org capped API keys at 30 days, and its replacement, Trusted Publishing,
# accepts an identity from GitHub Actions or GitLab only. Azure DevOps therefore
# cannot push to nuget.org with a key that keeps working, and the release has to
# be published by a GitHub workflow that holds NO stored key: it asks nuget.org
# for a one-hour credential, presenting GitHub's own identity.
#
# These rules live here, in one file, and the workflow calls them instead of
# restating them in shell. A second copy drifts the first time either side
# changes, and the two then disagree about what a refusal means.
#
# THIS FILE IS ASCII ONLY, and the driver suite next to it fails over any byte
# outside ASCII. The publish task may run Windows PowerShell, which reads a
# BOM-less UTF-8 script as ANSI: a typographic dash's trailing byte decodes into
# a curly quote, PowerShell treats that as a string delimiter, and the script
# dies at parse before it reaches a single nuget call. Plain words only.

# <id>.<version>, the shape every package file is named. The version allows three
# or four numbers, because a lab build publishes a revision and a release does not.
$script:NupkgNamePattern = '^(?<id>.+)\.(?<version>\d+\.\d+\.\d+(?:\.\d+)?)$'

<#
Reads one package file's id and version off its NAME, the folder being the only
place a publish has that cannot be misread. A file whose name carries neither is
a refusal: pushing it would mean guessing what it is.
#>
function Get-FolderPackage {
    param([Parameter(Mandatory)][System.IO.FileInfo]$File)
    $match = [regex]::Match($File.BaseName, $script:NupkgNamePattern)
    if (-not $match.Success) {
        throw "Publish refused: $($File.Name) is not named <id>.<version>.nupkg, so its id and version cannot be read. Nothing was pushed."
    }
    [pscustomobject]@{
        Id       = $match.Groups['id'].Value
        Version  = $match.Groups['version'].Value
        FullName = $File.FullName
    }
}

<#
The packages this publish may push. The folder is the only authority: an empty
folder is a refusal, because a publish that pushes nothing must not report
success. That is the failure this gate exists for - a run that went green while
nothing landed, and a release page for a version no feed carried.

The folder is read recursively because the packages arrive inside a zip whose
layout this script does not own.
#>
function Get-PublishPackage {
    param([Parameter(Mandatory)][string]$Folder)
    $files = @(Get-ChildItem -LiteralPath $Folder -Filter *.nupkg -File -Recurse -ErrorAction SilentlyContinue)
    if ($files.Count -eq 0) {
        throw "Publish refused: no *.nupkg is under $Folder. A publish that pushes nothing must not report success."
    }
    return @(foreach ($file in $files) { Get-FolderPackage -File $file })
}

<#
The nuget client this run pushes with. A machine with the XpandPwsh module has a
nuget executable; a GitHub runner has only the dotnet SDK. Same client, same exit
code, so the gate below is written once and both callers use it.
#>
function Get-NugetClient {
    if (Get-Command Get-NugetPath -ErrorAction SilentlyContinue) {
        return [pscustomobject]@{
            File   = (Get-NugetPath)
            Prefix = @()
            Key    = '-ApiKey'
            Source = '-source'
            Dup    = '-SkipDuplicate'
        }
    }
    if (Get-Command dotnet -ErrorAction SilentlyContinue) {
        return [pscustomobject]@{
            File   = 'dotnet'
            Prefix = @('nuget')
            Key    = '--api-key'
            Source = '--source'
            Dup    = '--skip-duplicate'
        }
    }
    throw "Publish refused: no nuget client is on this machine. Install the XpandPwsh module, or the dotnet SDK, and run the publish again."
}

<#
The one nuget call. Answers nuget's OWN exit code, which is the only thing that
says whether the feed took the package.

Nuget's output goes where the CALLER's output goes, so the log a pipeline reader
expects stays in the log. Without that, `&` hands nuget's stdout and stderr back
to the assignment above, the returned code joins that array, and the refusal
message prints nuget's whole log where the exit code should be.

A run that leaves NO exit code is a refusal, not a zero: reading silence as
success is how a publish that never ran reports itself green.

-SkipDuplicate makes a re-run idempotent: a second run finds the versions already
on the feed and moves on instead of failing on a duplicate.
#>
function Invoke-NugetPush {
    param(
        [Parameter(Mandatory)][string]$Path,
        [string]$Source,
        [string]$ApiKey,
        [switch]$SkipDuplicate
    )
    $client = Get-NugetClient
    $pushArgs = @($client.Prefix) + @('push', $Path, $client.Source, $Source, $client.Key, $ApiKey)
    if ($SkipDuplicate) { $pushArgs += $client.Dup }
    & $client.File @pushArgs | Out-Host
    $code = $LASTEXITCODE
    if ($null -eq $code) {
        throw "Publish failed: nuget reported no exit code at all while pushing $Path, so whether the feed took it is unknown. Nothing after it was pushed."
    }
    return [int]$code
}

<#
Pushes the packages in order and STOPS at the first refusal, naming the package
nuget refused and the version the feed therefore does not carry. Answers how many
were pushed, so a caller can tell a real publish from one that had nothing to do.
#>
function Push-PublishPackage {
    param(
        [object[]]$Packages,
        [string]$Source,
        [string]$ApiKey,
        [switch]$SkipDuplicate
    )
    $pushed = 0
    foreach ($package in @($Packages)) {
        if ($null -eq $package) { continue }
        $code = Invoke-NugetPush -Path $package.FullName -Source $Source -ApiKey $ApiKey -SkipDuplicate:$SkipDuplicate
        if ($code -ne 0) {
            throw "Publish failed: nuget exited with code $code while pushing $($package.FullName). Nothing after it was pushed, and the feed does not carry $($package.Id) $($package.Version)."
        }
        $pushed++
    }
    return $pushed
}

<#
The entry point a workflow calls: a folder of packages, one line, no local copy
of the rules. A folder with no package is a refusal, not a zero, for the same
reason Get-PublishPackage says so.
#>
function Push-PackageFolder {
    param(
        [Parameter(Mandatory)][string]$Folder,
        [Parameter(Mandatory)][string]$Source,
        [string]$ApiKey,
        [switch]$SkipDuplicate
    )
    $packages = Get-PublishPackage -Folder $Folder
    return Push-PublishPackage -Packages $packages -Source $Source -ApiKey $ApiKey -SkipDuplicate:$SkipDuplicate
}
