#Requires -Version 5.1
<#
.SYNOPSIS
    Discovers the correct transcription endpoint of the faster-whisper STT service.
.DESCRIPTION
    Tries every known endpoint path, identifies which one accepts audio/wav POST
    requests, and prints the correct STT_TRANSCRIBE_PATH value for your .env file.
.EXAMPLE
    .\discover-stt-endpoint.ps1
    .\discover-stt-endpoint.ps1 -SttHost http://localhost:8001
#>
[CmdletBinding()]
param([string]$SttHost = 'http://localhost:8001')

Set-StrictMode -Version Latest

# Minimal valid WAV: 44-byte header + 3200 bytes PCM16 @ 16kHz = 100ms of silence
function New-MinimalWav {
    $pcmSize = 3200
    $hdr = [byte[]](
        0x52,0x49,0x46,0x46,               # "RIFF"
        [byte](($pcmSize+36) -band 0xFF),  # file size - 8 (LE)
        [byte]((($pcmSize+36) -shr 8) -band 0xFF),
        0x00, 0x00,
        0x57,0x41,0x56,0x45,               # "WAVE"
        0x66,0x6D,0x74,0x20,               # "fmt "
        0x10,0x00,0x00,0x00,               # subchunk1 size = 16
        0x01,0x00,                          # PCM
        0x01,0x00,                          # mono
        0x80,0x3E,0x00,0x00,               # 16000 Hz
        0x00,0x7D,0x00,0x00,               # byte rate
        0x02,0x00,                          # block align
        0x10,0x00,                          # 16 bits/sample
        0x64,0x61,0x74,0x61,               # "data"
        [byte]($pcmSize -band 0xFF),
        [byte](($pcmSize -shr 8) -band 0xFF),
        0x00, 0x00
    )
    return $hdr + [byte[]]::new($pcmSize)
}

# Candidate paths — covers every common faster-whisper / Whisper API pattern
$candidates = @(
    '/transcribe',
    '/v1/transcribe',
    '/api/transcribe',
    '/asr',
    '/stt',
    '/speech-to-text',
    '/transcription',
    '/transcriptions',
    '/v1/audio/transcriptions',
    '/api/v1/transcribe',
    '/recognize'
)

Write-Host ''
Write-Host "STT Endpoint Discovery — $SttHost" -ForegroundColor Cyan
Write-Host '─────────────────────────────────────────'

# Sanity check: is the service up?
try {
    $health = Invoke-RestMethod "$SttHost/health" -TimeoutSec 4 -EA Stop
    Write-Host "[OK] Service is UP: status=$($health.status) model_ready=$($health.model_ready)" -ForegroundColor Green
} catch {
    Write-Host "[!!] Service unreachable at $SttHost — start faster-whisper first" -ForegroundColor Red
    exit 1
}

Write-Host ''
Write-Host 'Trying endpoint paths...'

$wavBytes = New-MinimalWav
$tmpFile  = [System.IO.Path]::GetTempFileName() + '.wav'
[System.IO.File]::WriteAllBytes($tmpFile, $wavBytes)
$found = $null

foreach ($path in $candidates) {
    $url = "$SttHost$path"
    try {
        $resp = Invoke-RestMethod -Uri $url -Method POST `
            -InFile $tmpFile -ContentType 'audio/wav' `
            -TimeoutSec 15 -EA Stop
        Write-Host "  [FOUND] $path" -ForegroundColor Green
        Write-Host "          Response keys: $(($resp.PSObject.Properties.Name) -join ', ')"
        $found = $path
        break
    } catch {
        $code = $_.Exception.Response.StatusCode.value__
        if ($code -eq 422) {
            # 422 Unprocessable Entity = endpoint exists but wrong body format
            Write-Host "  [422 - CANDIDATE] $path  (exists but needs different format)" -ForegroundColor Yellow
            if (-not $found) { $found = $path }
        } elseif ($code -eq 405) {
            Write-Host "  [405 - WRONG METHOD] $path" -ForegroundColor DarkYellow
        } elseif ($code -eq 404) {
            Write-Host "  [404] $path" -ForegroundColor DarkGray
        } else {
            Write-Host "  [$code] $path" -ForegroundColor DarkGray
        }
    }
}

Remove-Item $tmpFile -EA SilentlyContinue

Write-Host ''
if ($found) {
    Write-Host "RESULT: Add this to your .env file:" -ForegroundColor Cyan
    Write-Host "  STT_TRANSCRIBE_PATH=$found" -ForegroundColor White
    Write-Host ''
    Write-Host "Then restart the orchestration service (Ctrl+C, then pnpm dev)"
} else {
    Write-Host "No matching endpoint found." -ForegroundColor Red
    Write-Host ''
    Write-Host 'Manual check — list all routes your STT service exposes:'
    Write-Host "  Invoke-RestMethod $SttHost/openapi.json | Select-Object -ExpandProperty paths | Get-Member -Type NoteProperty | Select Name"
    Write-Host '  Or check the STT service startup logs for "Uvicorn running on" and route list'
}
