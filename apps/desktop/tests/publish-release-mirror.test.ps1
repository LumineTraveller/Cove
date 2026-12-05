# Pure fixture checks: parse the publisher and evaluate only its asset-selection,
# command-string construction and mocked HEAD blocks. Never run the publisher,
# HTTP helper, SSH, SCP, downloads, installation or cleanup commands.
$ErrorActionPreference = 'Stop'
$repository = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$publisher = Join-Path $repository 'scripts/publish-release-to-cloud.ps1'
$source = [IO.File]::ReadAllText($publisher)
$tokens = $null
$parseErrors = $null
$null = [Management.Automation.Language.Parser]::ParseFile($publisher, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw "Publisher PowerShell parse errors: $($parseErrors -join '; ')" }

function Assert-Fixture([bool]$condition, [string]$message) {
    if (-not $condition) { throw $message }
}
function Read-FixtureBlock([string]$start, [string]$end) {
    $startIndex = $source.IndexOf($start, [StringComparison]::Ordinal)
    Assert-Fixture ($startIndex -ge 0) "Fixture block start missing: $start"
    $endIndex = $source.IndexOf($end, $startIndex + $start.Length, [StringComparison]::Ordinal)
    Assert-Fixture ($endIndex -gt $startIndex) "Fixture block end missing: $end"
    return [scriptblock]::Create($source.Substring($startIndex, $endIndex - $startIndex))
}

$namesBlock = Read-FixtureBlock '$expectedNames = @(' 'function Invoke-Checked'
$selectionBlock = Read-FixtureBlock '$assetsByName = @{}' '$assetHashes = @{}'
$remoteBlock = Read-FixtureBlock '    $remoteCommands = @(' "    Invoke-Checked 'ssh'"
$headBlock = Read-FixtureBlock '    $downloadNames = @(' '    Write-Output '
$version = '9.8.7'
$ServerVersion = $version
$desktopRequired = @('latest.yml', "Cove-Setup-$version.exe", "Cove-Setup-$version.exe.blockmap")
$required = $desktopRequired + @("Cove-Server-Setup-$version.exe", "Cove-Server-Setup-$version.exe.blockmap")
$integrityName = "Cove-Integrity-$version-win32-x64.json"

function Select-Fixture([string[]]$names, [bool]$DesktopOnly = $false) {
    $release = [pscustomobject]@{ assets = @($names | ForEach-Object { [pscustomobject]@{ name = $_; size = 123 } }) }
    . $namesBlock
    . $selectionBlock
    return ,@($selectedAssets)
}

$cases = @(
    @{ name = 'historical five assets'; names = $required; count = 5; integrity = $false },
    @{ name = 'new six assets'; names = ($required + $integrityName); count = 6; integrity = $true },
    @{ name = 'another architecture ignored'; names = ($required + "Cove-Integrity-$version-win32-arm64.json"); count = 5; integrity = $false },
    @{ name = 'wrong manifest case ignored'; names = ($required + $integrityName.ToLowerInvariant()); count = 5; integrity = $false },
    @{ name = 'desktop-only release'; names = ($desktopRequired + $integrityName); count = 4; integrity = $true; desktopOnly = $true },
    @{ name = 'independent server version'; names = ($desktopRequired + $integrityName + 'Cove-Server-Setup-9.8.6.exe' + 'Cove-Server-Setup-9.8.6.exe.blockmap'); count = 6; integrity = $true; serverVersion = '9.8.6' }
)
foreach ($case in $cases) {
    $desktopOnly = [bool]$case.desktopOnly
    $ServerVersion = if ($case.serverVersion) { $case.serverVersion } else { $version }
    $selected = Select-Fixture $case.names $desktopOnly
    Assert-Fixture ($selected.Count -eq $case.count) "$($case.name): wrong selected asset count"
    Assert-Fixture ((@($selected.name | Where-Object { $_ -ceq $integrityName }).Count -eq 1) -eq $case.integrity) "$($case.name): wrong optional manifest selection"
    $mandatoryNames = if ($desktopOnly) { $desktopRequired } else {
        $desktopRequired + @("Cove-Server-Setup-$ServerVersion.exe", "Cove-Server-Setup-$ServerVersion.exe.blockmap")
    }
    foreach ($mandatory in $mandatoryNames) {
        Assert-Fixture (@($selected.name | Where-Object { $_ -ceq $mandatory }).Count -eq 1) "$($case.name): missing mandatory asset $mandatory"
    }

    $commands = & {
        param($selectedAssets, $DesktopOnly)
        $staging = '/tmp/cove-fixture'
        $RemoteRoot = '/fixture'
        $releaseDir = '/fixture/releases/v9.8.7'
        . $remoteBlock
        return $remoteCommands -join "`n"
    } $selected $desktopOnly
    foreach ($asset in $selected) {
        Assert-Fixture ($commands.Contains("sudo install -m 0644 '/tmp/cove-fixture/$($asset.name)' '/fixture/releases/v9.8.7/$($asset.name)'")) "$($case.name): selected asset has no remote install command"
    }
    Assert-Fixture ($commands.Contains($integrityName) -eq $case.integrity) "$($case.name): wrong optional manifest in remote command strings"
    Assert-Fixture ($commands.Contains('/fixture/downloads/Cove-Setup.exe')) "$($case.name): fixed desktop download was omitted"
    Assert-Fixture ($commands.Contains('/fixture/downloads/Cove-Server-Setup.exe') -eq (-not $desktopOnly)) "$($case.name): incorrect fixed server download update"
    if (-not $desktopOnly) {
        Assert-Fixture ($commands.Contains("'/fixture/releases/v9.8.7/Cove-Server-Setup-$ServerVersion.exe' '/fixture/downloads/Cove-Server-Setup.exe'")) "$($case.name): wrong fixed server package"
    }

    $heads = @(& {
        param($selectedAssets, $DesktopOnly)
        $publicBase = 'https://fixture.invalid'
        $Tag = 'v9.8.7'
        function Assert-PublicHead([string]$url, [string]$expectedSize = '') {
            [pscustomobject]@{ url = $url; size = $expectedSize }
        }
        . $headBlock
    } $selected $desktopOnly)
    $fixedDownloads = if ($desktopOnly) { 1 } else { 2 }
    Assert-Fixture ($heads.Count -eq ($case.count + $fixedDownloads)) "$($case.name): selected assets do not all get HEAD verification"
    Assert-Fixture (@($heads | Where-Object url -ceq 'https://fixture.invalid/downloads/Cove-Setup.exe?check=v9.8.7').Count -eq 1) "$($case.name): fixed desktop download not checked"
    Assert-Fixture ((@($heads | Where-Object url -ceq 'https://fixture.invalid/downloads/Cove-Server-Setup.exe?check=v9.8.7').Count -eq 1) -eq (-not $desktopOnly)) "$($case.name): unexpected server download check"
    foreach ($asset in $selected) {
        $url = "https://fixture.invalid/releases/v9.8.7/$($asset.name)?check=v9.8.7"
        Assert-Fixture (@($heads | Where-Object { $_.url -ceq $url -and $_.size -eq '123' }).Count -eq 1) "$($case.name): wrong asset HEAD URL or size"
    }
    Write-Output "PASS: $($case.name)"
}

$ServerVersion = $version
$rejectedMissing = $false
try { $null = Select-Fixture @($required | Where-Object { $_ -ne 'latest.yml' }) } catch { $rejectedMissing = $true }
Assert-Fixture $rejectedMissing 'Missing mandatory historical asset was accepted'
$rejectedDuplicate = $false
try { $null = Select-Fixture ($required + $integrityName + $integrityName) } catch { $rejectedDuplicate = $true }
Assert-Fixture $rejectedDuplicate 'Duplicate manifest asset was accepted'
$rejectedDesktopWithoutManifest = $false
try { $null = Select-Fixture $desktopRequired $true } catch { $rejectedDesktopWithoutManifest = $true }
Assert-Fixture $rejectedDesktopWithoutManifest 'Desktop-only release without the integrity manifest was accepted'
$rejectedPartialJointRelease = $false
try { $null = Select-Fixture ($desktopRequired + $integrityName) } catch { $rejectedPartialJointRelease = $true }
Assert-Fixture $rejectedPartialJointRelease 'Joint release without the server assets was accepted'
Write-Output 'PASS: missing mandatory and duplicate assets rejected'
Write-Output 'PASS: PowerShell AST parses; no publisher/network/SSH/SCP commands executed'
