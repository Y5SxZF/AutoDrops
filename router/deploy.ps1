param(
  [string]$RouterHost = "192.168.1.1",
  [int]$Port = 22,
  [string]$User = "root",
  [int]$WebPort = 0,
  [string]$BindHost = "",
  [string]$AllowedHosts = "",
  [string]$IdentityFile = "",
  [string]$HostKey = "",
  [switch]$UsePutty
)

$ErrorActionPreference = "Stop"

# Validate inputs to prevent SSH/UCI option injection
if ($RouterHost -notmatch '^[A-Za-z0-9._:\[\]-]+$' -or $RouterHost.StartsWith('-')) {
  throw "Invalid RouterHost: $RouterHost"
}
if ($User -notmatch '^[A-Za-z0-9._-]+$' -or $User.StartsWith('-')) {
  throw "Invalid User: $User"
}
if ($Port -lt 1 -or $Port -gt 65535) {
  throw "Invalid Port: $Port"
}
if ($WebPort -eq 0) {
  $rawWebPort = (Read-Host "Web dashboard port (1-65535, e.g. 9000)").Trim()
  $parsedWebPort = 0
  if (-not [int]::TryParse($rawWebPort, [ref]$parsedWebPort)) {
    throw "Invalid WebPort: '$rawWebPort' (expected 1-65535)"
  }
  $WebPort = $parsedWebPort
}
if ($WebPort -lt 1 -or $WebPort -gt 65535) {
  throw "Invalid WebPort: $WebPort (expected 1-65535)"
}
if ($BindHost -and ($BindHost -notmatch '^[A-Za-z0-9._:\[\]-]+$' -or $BindHost.StartsWith('-'))) {
  throw "Invalid BindHost: $BindHost"
}
if ($AllowedHosts -and $AllowedHosts -notmatch '^[A-Za-z0-9._:,\[\]-]+$') {
  throw "Invalid AllowedHosts: $AllowedHosts"
}
if ($IdentityFile -and -not (Test-Path -LiteralPath $IdentityFile)) {
  throw "IdentityFile not found: $IdentityFile"
}
if ($HostKey -and $HostKey -notmatch '^(SHA256:[A-Za-z0-9+/=]+|[0-9a-fA-F:]+)$') {
  throw "Invalid HostKey format: $HostKey"
}

$hasOpenSsh = $null -ne (Get-Command ssh -ErrorAction SilentlyContinue) -and $null -ne (Get-Command scp -ErrorAction SilentlyContinue)
$hasPutty = $null -ne (Get-Command plink -ErrorAction SilentlyContinue) -and $null -ne (Get-Command pscp -ErrorAction SilentlyContinue)

if ($UsePutty) {
  if (-not $hasPutty) { throw "PuTTY (plink/pscp) not found in PATH." }
  $mode = "putty"
} elseif ($hasOpenSsh) {
  $mode = "openssh"
} elseif ($hasPutty) {
  $mode = "putty"
} else {
  throw "Neither OpenSSH (ssh/scp) nor PuTTY (plink/pscp) was found in PATH."
}

$remote = "$User@$RouterHost"
$urlHost = if ($RouterHost -match ':' -and -not $RouterHost.StartsWith('[')) { "[$RouterHost]" } else { $RouterHost }

$scpUseLegacy = $false
if ($mode -eq "openssh") {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $sshVer = (& ssh -V 2>&1 | Out-String)
    if ($sshVer -match 'OpenSSH[^0-9]*([0-9]+)\.') {
      if ([int]$Matches[1] -ge 9) { $scpUseLegacy = $true }
    } else {
      $scpHelp = (& scp 2>&1 | Out-String)
      if ($scpHelp -match '\[[^\]]*O[^\]]*\]' -or $scpHelp -match '(^|\s)-O(\s|$)') {
        $scpUseLegacy = $true
      }
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Invoke-RemoteCmd {
  param([Parameter(Mandatory = $true)][string]$Command)
  if ($mode -eq "openssh") {
    $sshArgs = @("-p", "$Port", "-o", "StrictHostKeyChecking=ask")
    if ($IdentityFile) { $sshArgs += @("-i", $IdentityFile) }
    $sshArgs += @($remote, $Command)
    & ssh @sshArgs
  } else {
    $plinkArgs = @("-P", "$Port")
    if ($HostKey) { $plinkArgs += @("-hostkey", $HostKey) }
    if ($IdentityFile) { $plinkArgs += @("-i", $IdentityFile) }
    $plinkArgs += @($remote, $Command)
    & plink @plinkArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "Remote command failed (exit $LASTEXITCODE): $Command"
  }
}

function Invoke-RemoteCmdCapture {
  param([Parameter(Mandatory = $true)][string]$Command)
  if ($mode -eq "openssh") {
    $sshArgs = @("-p", "$Port", "-o", "StrictHostKeyChecking=ask")
    if ($IdentityFile) { $sshArgs += @("-i", $IdentityFile) }
    $sshArgs += @($remote, $Command)
    # Capture stdout only so SSH host-key/password prompts remain visible on stderr
    $out = & ssh @sshArgs
  } else {
    $plinkArgs = @("-P", "$Port")
    if ($HostKey) { $plinkArgs += @("-hostkey", $HostKey) }
    if ($IdentityFile) { $plinkArgs += @("-i", $IdentityFile) }
    $plinkArgs += @($remote, $Command)
    $out = & plink @plinkArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "Remote command failed (exit $LASTEXITCODE): $Command"
  }
  return ($out | Out-String)
}

function Copy-ToRemote {
  param(
    [Parameter(Mandatory = $true)][string]$LocalPath,
    [Parameter(Mandatory = $true)][string]$RemotePath
  )
  if ($mode -eq "openssh") {
    $scpArgs = @()
    if ($scpUseLegacy) { $scpArgs += "-O" }
    $scpArgs += @("-P", "$Port", "-o", "StrictHostKeyChecking=ask")
    if ($IdentityFile) { $scpArgs += @("-i", $IdentityFile) }
    $scpArgs += @($LocalPath, "${remote}:$RemotePath")
    & scp @scpArgs
  } else {
    $pscpArgs = @("-scp", "-P", "$Port")
    if ($HostKey) { $pscpArgs += @("-hostkey", $HostKey) }
    if ($IdentityFile) { $pscpArgs += @("-i", $IdentityFile) }
    $pscpArgs += @($LocalPath, "${remote}:$RemotePath")
    & pscp @pscpArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "File upload failed (exit $LASTEXITCODE): $LocalPath -> $RemotePath"
  }
}

function Write-LfTempCopy {
  param([Parameter(Mandatory = $true)][string]$SourcePath)
  $tmp = [IO.Path]::GetTempFileName()
  $content = [IO.File]::ReadAllText($SourcePath) -replace "`r`n", "`n" -replace "`r", "`n"
  [IO.File]::WriteAllText($tmp, $content, (New-Object Text.UTF8Encoding($false)))
  return $tmp
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$tmpFiles = @()

Write-Host "Deploying AutoDrops Router using $mode to ${remote}:$Port..."
if ($mode -eq "putty" -and -not $HostKey) {
  Write-Host "Tip: Use cached PuTTY host key or pass -HostKey SHA256:... (no blind TOFU)."
}

try {
  $pyLf = Write-LfTempCopy (Join-Path $scriptDir "autodrops_router.py")
  $tmpFiles += $pyLf
  $uiLf = Write-LfTempCopy (Join-Path $scriptDir "ui.html")
  $tmpFiles += $uiLf
  $initLf = Write-LfTempCopy (Join-Path $scriptDir "autodrops.init")
  $tmpFiles += $initLf

  Write-Host "[1/4] Checking Python 3 and CA certificates on router..."
  $checkCmd = 'if command -v python3 >/dev/null 2>&1 && python3 -c ''import urllib.request,ssl,http.server,json,base64,threading,ipaddress'' 2>/dev/null && [ -f /etc/ssl/certs/ca-certificates.crt ]; then echo PY_OK; else echo NEED_PY; fi'
  $pyCheck = Invoke-RemoteCmdCapture $checkCmd
  if ($pyCheck -notmatch "PY_OK") {
    Write-Host "Installing Python 3 stdlib packages and ca-bundle (supports apk and opkg)..."
    $installCmd = 'if command -v apk >/dev/null 2>&1; then apk update && apk add python3 ca-bundle; elif command -v opkg >/dev/null 2>&1; then opkg update && opkg install python3-light python3-urllib python3-openssl python3-email python3-codecs ca-bundle; else echo NO_PKG_MGR >&2; exit 1; fi'
    Invoke-RemoteCmd $installCmd
    $pyVerify = Invoke-RemoteCmdCapture $checkCmd
    if ($pyVerify -notmatch "PY_OK") {
      throw "Python 3 or CA certificate bundle verification failed after install."
    }
  }

  Write-Host "[2/4] Preparing directories..."
  Invoke-RemoteCmd "mkdir -p /opt/autodrops /etc/autodrops && chmod 700 /etc/autodrops"

  $uciLines = @(
    "config autodrops 'main'"
    "`toption port '$WebPort'"
    "`toption data_dir '/etc/autodrops'"
  )
  if ($BindHost) { $uciLines += "`toption host '$BindHost'" }
  if ($AllowedHosts) { $uciLines += "`toption allowed_hosts '$AllowedHosts'" }
  $uciCfgTmp = [IO.Path]::GetTempFileName()
  [IO.File]::WriteAllText($uciCfgTmp, (($uciLines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))
  $tmpFiles += $uciCfgTmp

  Write-Host "[3/4] Uploading daemon, UI, init script, and UCI config (LF normalized)..."
  Copy-ToRemote $pyLf "/opt/autodrops/autodrops_router.py"
  Copy-ToRemote $uiLf "/opt/autodrops/ui.html"
  Copy-ToRemote $initLf "/etc/init.d/autodrops"
  Copy-ToRemote $uciCfgTmp "/etc/config/autodrops"

  Write-Host "[4/4] Enabling and starting service on port $WebPort..."
  Invoke-RemoteCmd "chmod 600 /etc/config/autodrops && chmod +x /opt/autodrops/autodrops_router.py /etc/init.d/autodrops && /etc/init.d/autodrops enable && /etc/init.d/autodrops restart"
  Start-Sleep -Seconds 3

  $health = Invoke-RestMethod -Uri "http://${urlHost}:${WebPort}/api/health" -TimeoutSec 5
  Write-Host "DEPLOY_OK -> http://${urlHost}:${WebPort} ($($health | ConvertTo-Json -Compress))"
} finally {
  foreach ($f in $tmpFiles) {
    Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
  }
}
