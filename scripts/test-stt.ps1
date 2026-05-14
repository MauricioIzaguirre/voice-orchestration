#Requires -Version 5.1
<#
.SYNOPSIS
    Validates the faster-whisper STT microservice end-to-end.
    Discovers the correct endpoint and tests transcription with real WAV audio.
.EXAMPLE
    .\test-stt.ps1
    .\test-stt.ps1 -SttHost http://localhost:8001 -Language es
#>
[CmdletBinding()]
param(
    [string]$SttHost  = 'http://localhost:8001',
    [string]$Language = 'es'
)

Set-StrictMode -Version Latest

function New-SilenceWav([int]$DurationMs = 500) {
    $sampleRate = 16000
    $pcmSize    = [int]($sampleRate * $DurationMs / 1000) * 2   # 16-bit = 2 bytes/sample
    $dataSize   = [byte[]]@(
        [byte]($pcmSize -band 0xFF), [byte](($pcmSize -shr 8) -band 0xFF),
        [byte](($pcmSize -shr 16) -band 0xFF), [byte](($pcmSize -shr 24) -band 0xFF)
    )
    $byteRate   = $sampleRate * 2
    $fileSize   = $pcmSize + 36
    $hdr = [byte[]](
        0x52,0x49,0x46,0x46,
        [byte]($fileSize -band 0xFF), [byte](($fileSize -shr 8) -band 0xFF), [byte](($fileSize -shr 16) -band 0xFF), [byte](($fileSize -shr 24) -band 0xFF),
        0x57,0x41,0x56,0x45,
        0x66,0x6D,0x74,0x20,
        0x10,0x00,0x00,0x00,
        0x01,0x00, 0x01,0x00,
        [byte]($sampleRate -band 0xFF), [byte](($sampleRate -shr 8) -band 0xFF), 0x00, 0x00,
        [byte]($byteRate -band 0xFF), [byte](($byteRate -shr 8) -band 0xFF), 0x00, 0x00,
        0x02,0x00, 0x10,0x00,
        0x64,0x61,0x74,0x61
    ) + $dataSize
    return $hdr + [byte[]]::new($pcmSize)
}

function Test-Endpoint([string]$Url, [string]$WavFile, [string]$Lang) {
    try {
        $resp = Invoke-RestMethod -Uri $Url -Method POST `
            -InFile $WavFile -ContentType 'audio/wav' `
            -Headers @{ 'X-Language'=$Lang } `
            -TimeoutSec 20 -EA Stop
        return @{ ok=$true; response=$resp; error='' }
    } catch {
        $code = $_.Exception.Response.StatusCode.value__
        return @{ ok=$false; response=$null; error="HTTP $code" }
    }
}

Write-Host ''
Write-Host "STT Service Validation — $SttHost" -ForegroundColor Cyan
Write-Host '──────────────────────────────────────────'

# Step 1: health
Write-Host ''
Write-Host '[1/4] Health check:'
try {
    $h = Invoke-RestMethod "$SttHost/health" -TimeoutSec 5 -EA Stop
    Write-Host "  [OK] status=$($h.status) model_ready=$($h.model_ready) device=$($h.device)" -ForegroundColor Green
} catch {
    Write-Host "  [!!] Unreachable: $_" -ForegroundColor Red; exit 1
}

# Step 2: ready
Write-Host ''
Write-Host '[2/4] Readiness check:'
try {
    $r = Invoke-RestMethod "$SttHost/ready" -TimeoutSec 5 -EA Stop
    if ($r.ready) {
        Write-Host "  [OK] ready=True" -ForegroundColor Green
    } else {
        Write-Host "  [!!] ready=False — model not loaded yet, wait and retry" -ForegroundColor Yellow
        exit 1
    }
} catch {
    Write-Host "  [!!] $_ " -ForegroundColor Red
}

# Step 3: discover endpoint
Write-Host ''
Write-Host '[3/4] Discovering transcribe endpoint:'

$tmpWav = [System.IO.Path]::GetTempFileName() + '.wav'
[System.IO.File]::WriteAllBytes($tmpWav, (New-SilenceWav -DurationMs 500))

$paths = @(
    '/transcribe',
    '/v1/transcribe',
    '/api/transcribe',
    '/asr',
    '/stt',
    '/transcription',
    '/v1/audio/transcriptions',
    '/speech-to-text',
    '/recognize',
    '/api/v1/transcribe'
)

$correctPath = $null
foreach ($p in $paths) {
    $res = Test-Endpoint -Url "$SttHost$p" -WavFile $tmpWav -Lang $Language
    if ($res.ok) {
        Write-Host "  [FOUND] $p" -ForegroundColor Green
        $correctPath = $p
        $sttResp = $res.response
        break
    } else {
        $c = $res.error
        if ($c -eq 'HTTP 422') {
            Write-Host "  [422]   $p  (endpoint exists, body format issue)" -ForegroundColor Yellow
            if (-not $correctPath) { $correctPath = $p }  # candidate
        } else {
            Write-Host "  [skip]  $p  ($c)" -ForegroundColor DarkGray
        }
    }
}

# Step 4: transcription result
Write-Host ''
Write-Host '[4/4] Transcription result:'
if ($correctPath -and $sttResp) {
    Write-Host "  Endpoint  : $correctPath" -ForegroundColor Green
    Write-Host "  text      : '$($sttResp.text)'"
    Write-Host "  confidence: $($sttResp.confidence)"
    $keys = ($sttResp.PSObject.Properties.Name) -join ', '
    Write-Host "  All fields: $keys"
    Write-Host ''
    Write-Host "  [OK] STT WORKS" -ForegroundColor Green
    Write-Host ''
    Write-Host '  Add this to your .env:' -ForegroundColor Cyan
    Write-Host "    STT_TRANSCRIBE_PATH=$correctPath"
} elseif ($correctPath) {
    Write-Host "  Candidate path: $correctPath" -ForegroundColor Yellow
    Write-Host "  Got 422 — the endpoint exists but may need form-data instead of raw body"
    Write-Host "  Check your STT service docs for the expected Content-Type"
    Write-Host ''
    Write-Host '  Try checking OpenAPI docs:'
    Write-Host "  Invoke-RestMethod $SttHost/openapi.json | ConvertTo-Json -Depth 5"
    Write-Host "  Invoke-RestMethod $SttHost/docs"
} else {
    Write-Host "  No endpoint found via WAV upload." -ForegroundColor Red
    Write-Host ''
    Write-Host '  Check your STT service for the correct endpoint:'
    Write-Host "  Invoke-RestMethod $SttHost/openapi.json | ConvertTo-Json -Depth 5 | Select-String 'path'"
}

Remove-Item $tmpWav -EA SilentlyContinue
Write-Host ''
