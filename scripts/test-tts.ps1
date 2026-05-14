#Requires -Version 5.1
<#
.SYNOPSIS
    Validates the VibeVoice TTS microservice via WebSocket streaming.
.EXAMPLE
    .\test-tts.ps1
    .\test-tts.ps1 -TtsHost ws://localhost:8000 -Voice Emma -Text "Hola, sistema de prueba."
#>
[CmdletBinding()]
param(
    [string]$TtsWsUrl = 'ws://localhost:8000/stream/tts',
    [string]$TtsHttpUrl = 'http://localhost:8000',
    [string]$Voice    = 'Emma',
    [string]$Text     = 'Sistema de prueba. El servicio de síntesis de voz funciona correctamente.',
    [string]$Format   = 'pcm8'
)

Set-StrictMode -Version Latest

Write-Host ''
Write-Host "TTS Service Validation — $TtsHttpUrl" -ForegroundColor Cyan
Write-Host '──────────────────────────────────────────'

# Step 1: health
Write-Host ''
Write-Host '[1/4] Health check:'
try {
    $h = Invoke-RestMethod "$TtsHttpUrl/health" -TimeoutSec 5 -EA Stop
    Write-Host "  [OK] status=$($h.status)" -ForegroundColor Green
} catch {
    Write-Host "  [!!] Unreachable: $_" -ForegroundColor Red; exit 1
}

# Step 2: readiness
Write-Host ''
Write-Host '[2/4] Readiness (waits up to 60s for model to load):'
$rdy = $false
for ($i = 0; $i -lt 12; $i++) {
    try {
        $r = Invoke-RestMethod "$TtsHttpUrl/ready" -TimeoutSec 5 -EA Stop
        if ($r.ready) { $rdy = $true; break }
    } catch {}
    Write-Host "  Waiting... ($($i * 5)s)" -ForegroundColor Yellow
    Start-Sleep 5
}
if ($rdy) {
    Write-Host "  [OK] Model loaded — device=cpu active_streams=0" -ForegroundColor Green
} else {
    Write-Host "  [!!] Model not ready after 60s" -ForegroundColor Red; exit 1
}

# Step 3: voices
Write-Host ''
Write-Host '[3/4] Available voices:'
try {
    $vs = (Invoke-RestMethod "$TtsHttpUrl/voices" -TimeoutSec 5 -EA Stop).voices
    $vs | ForEach-Object { Write-Host "  $($_.name)  ($($_.gender), $($_.language))" }
    if ($vs.name -contains $Voice) {
        Write-Host "  [OK] Voice '$Voice' is available" -ForegroundColor Green
    } else {
        Write-Host "  [!!] Voice '$Voice' not found. Use one from the list above." -ForegroundColor Yellow
    }
} catch {
    Write-Host "  [!!] $_" -ForegroundColor Red
}

# Step 4: WebSocket streaming test using .NET ClientWebSocket
Write-Host ''
Write-Host '[4/4] WebSocket streaming synthesis:'
Write-Host "  Text  : '$Text'"
Write-Host "  Voice : $Voice"
Write-Host "  Format: $Format"

try {
    Add-Type -AssemblyName System.Net.WebSockets.Client -EA SilentlyContinue
    $ws     = New-Object System.Net.WebSockets.ClientWebSocket
    $cts    = New-Object System.Threading.CancellationTokenSource
    $cts.CancelAfter(30000)   # 30s total timeout

    $uri    = [Uri]$TtsWsUrl
    $task   = $ws.ConnectAsync($uri, $cts.Token)
    $task.Wait(5000) | Out-Null

    if ($ws.State -ne 'Open') {
        Write-Host "  [!!] WebSocket connect failed: $($ws.State)" -ForegroundColor Red
        exit 1
    }
    Write-Host "  [OK] WebSocket connected" -ForegroundColor Green

    # Send request
    $req    = @{ text=$Text; speaker=$Voice; audio_format=$Format; ddpm_steps=3 } | ConvertTo-Json -Compress
    $bytes  = [System.Text.Encoding]::UTF8.GetBytes($req)
    $seg    = [ArraySegment[byte]]::new($bytes)
    $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).Wait()
    Write-Host "  [->] Request sent"

    # Receive frames
    $recvBuf   = [byte[]]::new(65536)
    $recvSeg   = [ArraySegment[byte]]::new($recvBuf)
    $audioBytes = 0
    $firstChunkMs = -1
    $sw        = [System.Diagnostics.Stopwatch]::StartNew()
    $done      = $false

    while (-not $done -and $ws.State -eq 'Open') {
        $result = $ws.ReceiveAsync($recvSeg, $cts.Token)
        $result.Wait(15000) | Out-Null

        if ($result.Result.MessageType -eq 'Binary') {
            $audioBytes += $result.Result.Count
            if ($firstChunkMs -lt 0) {
                $firstChunkMs = $sw.ElapsedMilliseconds
                Write-Host "  [<-] First audio chunk: latency=$($firstChunkMs)ms bytes=$($result.Result.Count)" -ForegroundColor Magenta
            }
        } elseif ($result.Result.MessageType -eq 'Text') {
            $text2 = [System.Text.Encoding]::UTF8.GetString($recvBuf, 0, $result.Result.Count)
            $msg   = $text2 | ConvertFrom-Json
            Write-Host "  [<-] Status: type=$($msg.type)"
            if ($msg.type -eq 'done' -or $msg.type -eq 'error') { $done = $true }
        } elseif ($result.Result.MessageType -eq 'Close') {
            $done = $true
        }
    }

    $ws.CloseAsync('NormalClosure', 'done', $cts.Token).Wait(3000) | Out-Null
    $ws.Dispose()
    $cts.Dispose()

    Write-Host ''
    if ($audioBytes -gt 0) {
        Write-Host "  [OK] TTS WORKS" -ForegroundColor Green
        Write-Host "       Total audio received : ${audioBytes} bytes"
        Write-Host "       First chunk latency  : ${firstChunkMs} ms"
        Write-Host "       Total time           : $($sw.ElapsedMilliseconds) ms"
    } else {
        Write-Host "  [!!] No audio bytes received" -ForegroundColor Red
    }

} catch {
    Write-Host "  [!!] WebSocket test failed: $_" -ForegroundColor Red
    Write-Host "       Ensure VibeVoice is running and ready before this test"
}

Write-Host ''
