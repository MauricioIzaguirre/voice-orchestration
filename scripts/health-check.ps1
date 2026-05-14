#Requires -Version 5.1
<#
.SYNOPSIS
    Verifies all voice AI services are healthy before starting the orchestration service.
.EXAMPLE
    .\health-check.ps1
    .\health-check.ps1 -OrchestratorHost 192.168.1.20 -OrchestratorPort 8090
#>
[CmdletBinding()]
param(
    [string]$OrchestratorHost = 'localhost',
    [int]   $OrchestratorPort = 8090
)

Set-StrictMode -Version Latest

function Test-JsonEndpoint([string]$Url, [string]$Label) {
    try {
        $r = Invoke-RestMethod -Uri $Url -TimeoutSec 4 -ErrorAction Stop
        Write-Host ("  [OK] {0}" -f $Label) -ForegroundColor Green
        return $r
    } catch {
        $msg = $_.Exception.Message -replace "`n",' '
        Write-Host ("  [!!] {0} -- {1}" -f $Label, $msg) -ForegroundColor Red
        return $null
    }
}

Write-Host ''
Write-Host 'Voice AI — Service Health Check' -ForegroundColor Cyan
Write-Host '================================'

Write-Host ''
Write-Host 'STT (faster-whisper @ :8001):'
$stt = Test-JsonEndpoint 'http://localhost:8001/health' 'STT /health'
if ($stt) { Write-Host ("      model_ready={0}  device={1}" -f $stt.model_ready, $stt.device) }

Write-Host ''
Write-Host 'LLM (Ollama @ :11434):'
$llm = Test-JsonEndpoint 'http://localhost:11434/api/tags' 'Ollama /api/tags'
if ($llm -and $llm.models) {
    foreach ($m in $llm.models) { Write-Host ("      model: {0}  size: {1:N0} MB" -f $m.name, ($m.size/1MB)) }
}

Write-Host ''
Write-Host 'TTS (VibeVoice @ :8000):'
$tts = Test-JsonEndpoint 'http://localhost:8000/health' 'TTS /health'
$ttsReady = Test-JsonEndpoint 'http://localhost:8000/ready' 'TTS /ready'
if ($ttsReady) { Write-Host ("      ready={0}" -f $ttsReady.ready) }

Write-Host ''
Write-Host 'Asterisk ARI (@ 192.168.1.10:8088):'
$creds = [Convert]::ToBase64String([System.Text.Encoding]::ASCII.GetBytes('vapi_ai:VAPI_ARI_2024_Cambia'))
try {
    $ari = Invoke-RestMethod 'http://192.168.1.10:8088/asterisk/ari/asterisk/ping' `
        -Headers @{ Authorization = "Basic $creds" } -TimeoutSec 4 -ErrorAction Stop
    Write-Host ("  [OK] ARI ping -- response={0}" -f $ari.ping) -ForegroundColor Green
} catch {
    Write-Host ("  [!!] ARI unreachable -- {0}" -f $_.Exception.Message) -ForegroundColor Red
}

Write-Host ''
Write-Host "Orchestration service (@ ${OrchestratorHost}:${OrchestratorPort}):"
$health  = Test-JsonEndpoint "http://${OrchestratorHost}:${OrchestratorPort}/health"  'Orchestrator /health'
$ready   = Test-JsonEndpoint "http://${OrchestratorHost}:${OrchestratorPort}/ready"   'Orchestrator /ready'
$metrics = Test-JsonEndpoint "http://${OrchestratorHost}:${OrchestratorPort}/metrics" 'Orchestrator /metrics'

if ($ready) {
    Write-Host ''
    if ($ready.ready) {
        Write-Host '  [==] ALL SYSTEMS GO -- ready for calls!' -ForegroundColor Green
    } else {
        Write-Host '  [!!] Not ready:' -ForegroundColor Yellow
        $ready.services.PSObject.Properties | ForEach-Object {
            $color = if ($_.Value -eq 'up') { 'Green' } else { 'Red' }
            Write-Host ("      {0}: {1}" -f $_.Name, $_.Value) -ForegroundColor $color
        }
    }
}

if ($metrics) {
    Write-Host ''
    Write-Host '  Metrics snapshot:'
    Write-Host ("      activeSessions={0}  completedSessions={1}" -f $metrics.activeSessions, $metrics.completedSessions)
    Write-Host ("      avgSttMs={0}  avgLlmMs={1}  avgTtsMs={2}  avgTotalMs={3}" -f `
        $metrics.avgSttMs, $metrics.avgLmMs, $metrics.avgTtsMs, $metrics.avgTotalTurnMs)
}

Write-Host ''
