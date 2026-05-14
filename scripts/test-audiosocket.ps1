#Requires -Version 5.1
<#
.SYNOPSIS
    Simulates an Asterisk AudioSocket connection to test the orchestration service.
.DESCRIPTION
    Connects via TCP, sends AudioSocket UUID handshake, streams PCM16 frames at 50fps,
    then sends a hangup. Use -SimulateSpeech to trigger the full VAD->STT->LLM->TTS pipeline.
.EXAMPLE
    .\test-audiosocket.ps1                          # silence only — tests session lifecycle
    .\test-audiosocket.ps1 -SimulateSpeech          # triggers full pipeline
    .\test-audiosocket.ps1 -SimulateSpeech -DurationSeconds 15
#>
[CmdletBinding()]
param(
    [string]$ServerHost    = '127.0.0.1',
    [int]   $ServerPort    = 9092,
    [switch]$SimulateSpeech,
    [int]   $DurationSeconds = 8
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$FRAME_BYTES    = 320
$FRAMES_PER_SEC = 50
$UUID_LENGTH    = 16
$CALL_UUID      = '1776111294.99'

function New-AsSHeader([byte]$T, [int]$L) {
    $h = [byte[]]::new(3)
    $h[0] = $T
    $h[1] = [byte](($L -shr 8) -band 0xFF)
    $h[2] = [byte]($L -band 0xFF)
    return $h
}

function New-UuidFrame([string]$Uuid) {
    $payload  = [byte[]]::new($UUID_LENGTH)
    $ub       = [System.Text.Encoding]::UTF8.GetBytes($Uuid)
    $copyLen  = [Math]::Min($ub.Length, $UUID_LENGTH)
    [Array]::Copy($ub, $payload, $copyLen)
    return (New-AsSHeader 0x00 $UUID_LENGTH) + $payload
}

function New-AudioFrame([byte[]]$Pcm) {
    return (New-AsSHeader 0x10 $Pcm.Length) + $Pcm
}

function New-HangupFrame { return New-AsSHeader 0x01 0 }

function New-SpeechPayload {
    $rng = [System.Random]::new()
    $p   = [byte[]]::new($FRAME_BYTES)
    for ($b = 0; $b -lt $FRAME_BYTES; $b += 2) {
        $s       = $rng.Next(-8000, 8001)
        $p[$b]   = [byte]($s -band 0xFF)
        $p[$b+1] = [byte](($s -shr 8) -band 0xFF)
    }
    return $p
}

Write-Host ''
Write-Host 'AudioSocket Simulation' -ForegroundColor Cyan
Write-Host '----------------------'
Write-Host "  Target  : ${ServerHost}:${ServerPort}"
Write-Host "  UUID    : $CALL_UUID"
Write-Host "  Mode    : $(if ($SimulateSpeech) { 'SPEECH -> triggers STT/LLM/TTS' } else { 'SILENCE -> tests session lifecycle only' })"
Write-Host "  Duration: ${DurationSeconds}s ($($DurationSeconds * $FRAMES_PER_SEC) frames)"
Write-Host ''

$client = $null; $stream = $null

try {
    $client           = New-Object System.Net.Sockets.TcpClient
    $client.Connect($ServerHost, $ServerPort)
    $client.NoDelay   = $true
    $stream           = $client.GetStream()
    $stream.WriteTimeout = 5000
    Write-Host '[+] Connected' -ForegroundColor Green

    $uuidFrame = New-UuidFrame $CALL_UUID
    $stream.Write($uuidFrame, 0, $uuidFrame.Length)
    Write-Host "[+] UUID frame sent ($($uuidFrame.Length) bytes)" -ForegroundColor Green

    $total       = $DurationSeconds * $FRAMES_PER_SEC
    $speechStart = [int]($total * 0.35)
    $speechEnd   = [int]($total * 0.70)
    $rxBytes     = 0
    $rxFirst     = $false
    $readBuf     = [byte[]]::new(8192)

    for ($i = 0; $i -lt $total; $i++) {
        if ($SimulateSpeech) {
            if ($i -eq $speechStart) { Write-Host '  --> SPEECH START (VAD detecting...)' -ForegroundColor Yellow }
            if ($i -eq $speechEnd)   { Write-Host '  --> SPEECH END (silence -> STT trigger)' -ForegroundColor Yellow }
        }

        $pcm   = if ($SimulateSpeech -and $i -ge $speechStart -and $i -lt $speechEnd) { New-SpeechPayload } else { [byte[]]::new($FRAME_BYTES) }
        $frame = New-AudioFrame $pcm
        try   { $stream.Write($frame, 0, $frame.Length) }
        catch { Write-Host "[-] Write error frame $i`: $_" -ForegroundColor Red; break }

        try {
            if ($stream.DataAvailable) {
                $n = $stream.Read($readBuf, 0, $readBuf.Length)
                if ($n -gt 0) {
                    $rxBytes += $n
                    if (-not $rxFirst) { Write-Host '[<] Receiving TTS audio from orchestrator!' -ForegroundColor Magenta; $rxFirst = $true }
                }
            }
        } catch {}

        Start-Sleep -Milliseconds 20
    }

    # drain
    $end = [DateTime]::Now.AddMilliseconds(600)
    while ([DateTime]::Now -lt $end) {
        try { if ($stream.DataAvailable) { $rxBytes += $stream.Read($readBuf, 0, $readBuf.Length) } } catch { break }
        Start-Sleep -Milliseconds 20
    }

    $hangup = New-HangupFrame
    $stream.Write($hangup, 0, $hangup.Length)
    Write-Host '[+] Hangup sent' -ForegroundColor Green
    Write-Host ''
    Write-Host "Results: sent=${total} frames | received=${rxBytes} bytes" -ForegroundColor Cyan

    if ($rxFirst)              { Write-Host '[OK] PIPELINE WORKS — TTS audio received back!' -ForegroundColor Green }
    elseif (-not $SimulateSpeech) { Write-Host '[OK] SESSION LIFECYCLE OK — add -SimulateSpeech to test full pipeline' -ForegroundColor Green }
    else                       { Write-Host '[!]  No audio back — check orchestrator dev logs' -ForegroundColor Yellow }

} catch {
    Write-Host "[-] FAILED: $_" -ForegroundColor Red
    Write-Host "    Ensure orchestrator is running: pnpm dev" -ForegroundColor Yellow
    exit 1
} finally {
    if ($stream) { try { $stream.Close() } catch {} }
    if ($client) { try { $client.Close() } catch {} }
}
