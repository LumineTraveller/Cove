<#
.SYNOPSIS
    把 GitHub Release 的 Windows 更新文件发布到 Cove 云服务器下载源。

.EXAMPLE
    .\scripts\publish-release-to-cloud.ps1 -Tag v1.4.1

    默认使用本机已配置的 ssh 别名 Cove_server，发布到
    /var/www/cove-download，再核验 https://cove.luxe 的公开下载地址。

.EXAMPLE
    .\scripts\publish-release-to-cloud.ps1 -Tag v2.1.11 -DesktopOnly

    发布 Windows 客户端及更新清单。

.EXAMPLE
    .\scripts\publish-release-to-cloud.ps1 -Tag v2.1.13 -ServerVersion 2.1.11

    同步桌面客户端和独立版本号的服务端安装包。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^v\d+\.\d+\.\d+$')]
    [string]$Tag,
    [switch]$DesktopOnly,
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$ServerVersion,
    [string]$GitHubRepo = 'LumineTraveller/Cove',
    [ValidatePattern('^[A-Za-z0-9._@:-]+$')]
    [string]$SshTarget = 'Cove_server',
    [ValidatePattern('^/[A-Za-z0-9._/-]+$')]
    [string]$RemoteRoot = '/var/www/cove-download',
    [uri]$PublicBaseUrl = 'https://cove.luxe'
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if ($RemoteRoot -eq '/') { throw '拒绝使用根目录作为服务器下载目录。' }
if ($PublicBaseUrl.Scheme -ne 'https' -or -not $PublicBaseUrl.Host -or $PublicBaseUrl.UserInfo) {
    throw 'PublicBaseUrl 必须是没有账号信息的 HTTPS 服务器地址。'
}
$publicBase = $PublicBaseUrl.AbsoluteUri.TrimEnd('/')
$version = $Tag.Substring(1)
if (-not $ServerVersion) { $ServerVersion = $version }
$httpHelper = Join-Path $PSScriptRoot 'release-http.cjs'
$expectedNames = @(
    'latest.yml',
    "Cove-Setup-$version.exe",
    "Cove-Setup-$version.exe.blockmap"
)
if (-not $DesktopOnly) {
    $expectedNames += @("Cove-Server-Setup-$ServerVersion.exe", "Cove-Server-Setup-$ServerVersion.exe.blockmap")
}
# Historical joint releases may predate the integrity manifest.
$integrityManifestName = "Cove-Integrity-$version-win32-x64.json"

function Invoke-Checked([string]$command, [string[]]$arguments) {
    & $command @arguments
    if ($LASTEXITCODE -ne 0) { throw "$command 执行失败（退出码 $LASTEXITCODE）。" }
}

function Invoke-ReleaseHttp([string]$mode, [string]$url, [string]$userAgent, [string]$outputPath = '', [string]$expectedSize = '') {
    $arguments = @($httpHelper, $mode, $url, $userAgent)
    if ($mode -eq 'download') { $arguments += $outputPath }
    if ($expectedSize) { $arguments += $expectedSize }
    $previousEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $output = & node @arguments
        $httpExitCode = $LASTEXITCODE
    } finally {
        [Console]::OutputEncoding = $previousEncoding
    }
    if ($httpExitCode -ne 0) { throw "HTTP 请求失败：$url" }
    if ($mode -eq 'json') { return (($output -join [Environment]::NewLine) | ConvertFrom-Json) }
    if ($output) { Write-Output $output }
}

function Assert-PublicHead([string]$url, [string]$expectedSize = '') {
    Invoke-ReleaseHttp 'head' $url 'cove-cloud-publisher' '' $expectedSize | Out-Null
}

function Get-GithubRelease([string]$repo, [string]$tag) {
    $uri = "https://api.github.com/repos/$repo/releases/tags/$tag"
    try {
        return Invoke-ReleaseHttp 'json' $uri 'cove-cloud-publisher'
    } catch {
        throw "GitHub 上找不到 $repo 的 $tag Release（$($_.Exception.Message)）"
    }
}

$release = Get-GithubRelease $GitHubRepo $Tag
if ($release.draft -or $release.prerelease) {
    throw "GitHub Release $Tag 仍是草稿或预发布版本，不能发布到正式下载源。"
}

$assetsByName = @{}
foreach ($asset in @($release.assets)) {
    if ($assetsByName.ContainsKey($asset.name)) { throw "Duplicate GitHub release asset: $($asset.name)" }
    $assetsByName[$asset.name] = $asset
}
$hasIntegrityManifest = @($release.assets | Where-Object name -ceq $integrityManifestName).Count -eq 1
if ($DesktopOnly -or $hasIntegrityManifest) { $expectedNames += $integrityManifestName }
$selectedAssets = @()
foreach ($name in $expectedNames) {
    if (-not $assetsByName.ContainsKey($name)) { throw "GitHub Release 缺少附件：$name" }
    if ($assetsByName[$name].name -cne $name) { throw "Release asset has an unexpected filename: $name" }
    $selectedAssets += $assetsByName[$name]
}
$assetHashes = @{}
foreach ($asset in $selectedAssets) {
    if ([string]$asset.digest -notmatch '^sha256:([a-fA-F0-9]{64})$') {
        throw "GitHub Release 缺少附件 SHA-256：$($asset.name)"
    }
    $assetHashes[$asset.name] = $Matches[1].ToLowerInvariant()
}

Write-Output "GitHub Release：$($release.name)（$Tag）"
$selectedAssets | ForEach-Object { "  {0}  {1:N1} MB" -f $_.name, ($_.size / 1MB) }

$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "cove-cloud-publish-$version"
$staging = "/tmp/cove-cloud-publish-$version-$([guid]::NewGuid().ToString('N'))"
$completed = $false
try {
    if (-not (Test-Path -LiteralPath $tempDir)) {
        New-Item -ItemType Directory -Path $tempDir | Out-Null
    }

    foreach ($asset in $selectedAssets) {
        $destination = Join-Path $tempDir $asset.name
        if ((Test-Path -LiteralPath $destination) -and
            ((Get-Item -LiteralPath $destination).Length -eq $asset.size) -and
            ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -eq $assetHashes[$asset.name])) {
            Write-Output "已存在，跳过下载：$($asset.name)"
            continue
        }
        Write-Output "下载 $($asset.name) ..."
        Invoke-ReleaseHttp 'download' $asset.browser_download_url 'cove-cloud-publisher' $destination | Out-Null
        $actualSize = (Get-Item -LiteralPath $destination).Length
        if ($actualSize -ne $asset.size) { throw "$($asset.name) 下载不完整（$actualSize / $($asset.size) 字节）。" }
        if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $assetHashes[$asset.name]) {
            throw "$($asset.name) 下载的 SHA-256 与 GitHub Release 不一致。"
        }
    }

    if ($hasIntegrityManifest) {
        $integrity = Get-Content -LiteralPath (Join-Path $tempDir $integrityManifestName) -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($integrity.schemaVersion -ne 1 -or $integrity.version -cne $version -or
            $integrity.platform -cne 'win32' -or $integrity.arch -cne 'x64' -or -not $integrity.files.Count) {
            throw "Integrity manifest identity does not match this Windows x64 release"
        }
    }

    $checksums = Join-Path $tempDir 'SHA256SUMS'
    $checksumLines = @($selectedAssets | ForEach-Object { "$($assetHashes[$_.name])  $($_.name)" })
    [System.IO.File]::WriteAllText($checksums, ($checksumLines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))

    $latestJson = Join-Path $tempDir 'latest.json'
    $metadata = @{ tag_name = $Tag; draft = $false; prerelease = $false } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($latestJson, $metadata, [System.Text.UTF8Encoding]::new($false))

    Write-Output "准备云服务器临时目录：$staging"
    Invoke-Checked 'ssh' @($SshTarget, "mkdir -p '$staging'")
    $localFiles = @($selectedAssets | ForEach-Object { Join-Path $tempDir $_.name }) + $latestJson + $checksums
    Invoke-Checked 'scp' ($localFiles + "${SshTarget}:$staging/")

    $releaseDir = "$RemoteRoot/releases/$Tag"
    $remoteCommands = @(
        'set -eu',
        "cd '$staging' && sha256sum -c SHA256SUMS",
        "sudo install -d -m 0755 '$releaseDir' '$RemoteRoot/downloads'"
    )
    $remoteCommands += @($selectedAssets | ForEach-Object {
        "sudo install -m 0644 '$staging/$($_.name)' '$releaseDir/$($_.name)'"
    })
    $stagedAssetPaths = ($selectedAssets | ForEach-Object { "'$staging/$($_.name)'" }) -join ' '
    $remoteCommands += "sudo install -m 0644 '$releaseDir/Cove-Setup-$version.exe' '$RemoteRoot/downloads/Cove-Setup.exe'"
    if (-not $DesktopOnly) {
        $remoteCommands += "sudo install -m 0644 '$releaseDir/Cove-Server-Setup-$ServerVersion.exe' '$RemoteRoot/downloads/Cove-Server-Setup.exe'"
    }
    $remoteCommands += @(
        "cd '$releaseDir' && sha256sum -c '$staging/SHA256SUMS'",
        "sudo install -m 0644 '$staging/latest.json' '$RemoteRoot/releases/latest.json'",
        "rm -f -- '$staging/SHA256SUMS' '$staging/latest.json' $stagedAssetPaths",
        "rmdir -- '$staging'"
    )
    Invoke-Checked 'ssh' @($SshTarget, ($remoteCommands -join '; '))

    $publicMetadata = Invoke-ReleaseHttp 'json' "$publicBase/releases/latest.json?check=$Tag" 'cove-cloud-publisher'
    if ($publicMetadata.tag_name -ne $Tag -or $publicMetadata.draft -or $publicMetadata.prerelease) {
        throw "公开 latest.json 未确认 $Tag。"
    }
    $downloadNames = @('downloads/Cove-Setup.exe')
    if (-not $DesktopOnly) { $downloadNames += 'downloads/Cove-Server-Setup.exe' }
    foreach ($name in $downloadNames) {
        Assert-PublicHead "$publicBase/$name`?check=$Tag"
    }
    foreach ($asset in $selectedAssets) {
        Assert-PublicHead "$publicBase/releases/$Tag/$($asset.name)?check=$Tag" ([string]$asset.size)
    }
    Write-Output "完成：$Tag 已发布到 $publicBase。"
    $completed = $true
} finally {
    $resolvedTemp = [System.IO.Path]::GetFullPath($tempDir)
    $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
    if ($completed -and $resolvedTemp.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
        (Test-Path -LiteralPath $resolvedTemp)) {
        Remove-Item -LiteralPath $resolvedTemp -Recurse -Force
        Write-Output '已清理本地下载临时目录。'
    } elseif (-not $completed) {
        Write-Output "发布未完成；本地临时文件保留在 $tempDir，远端暂存目录为 $staging（如已创建）。"
    }
}
