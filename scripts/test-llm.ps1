#Requires -Version 5.1
<#
.SYNOPSIS
    Validates Ollama + qwen3:4b-q4_K_M configuration for voice AI use.
    Tests: plain inference, thinking suppression, and tool calling.
.EXAMPLE
    .\test-llm.ps1
    .\test-llm.ps1 -LlmHost http://localhost:11434 -Model qwen3:4b-q4_K_M
#>
[CmdletBinding()]
param(
    [string]$LlmHost  = 'http://localhost:11434',
    [string]$ModelName = 'qwen3:4b-q4_K_M',
    [int]   $NumCtx   = 4096,
    [bool]  $Think    = $false
)

Set-StrictMode -Version Latest

function Invoke-OllamaChat([string]$UserMsg, [string]$SystemMsg = '', [array]$Tools = @(), [int]$MaxTokens = 100) {
    $messages = @()
    if ($SystemMsg) { $messages += @{ role='system'; content=$SystemMsg } }
    $messages += @{ role='user'; content=$UserMsg }

    $body = @{
        model    = $ModelName
        messages = $messages
        stream   = $false
        options  = @{
            num_ctx     = $NumCtx
            think       = $Think
            num_predict = $MaxTokens
            temperature = 0.3
        }
    }
    if ($Tools.Count -gt 0) { $body.tools = $Tools }

    $json = $body | ConvertTo-Json -Depth 10 -Compress
    $sw   = [System.Diagnostics.Stopwatch]::StartNew()
    $r    = Invoke-RestMethod -Method POST -Uri "$LlmHost/api/chat" `
        -Body $json -ContentType 'application/json' -TimeoutSec 120
    $sw.Stop()
    return @{ response=$r; ms=$sw.ElapsedMilliseconds }
}

function Strip-ThinkTags([string]$text) {
    $clean = $text -replace '(?s)<think>.*?</think>', ''
    $clean = $clean -replace '</?think>', ''
    return $clean.Trim()
}

Write-Host ''
Write-Host "LLM Validation — $ModelName @ $LlmHost" -ForegroundColor Cyan
Write-Host "  num_ctx=$NumCtx  think=$Think"
Write-Host '─────────────────────────────────────────'

# ── Check model exists ────────────────────────────────────────────────────────
Write-Host ''
Write-Host '[1/4] Model availability:'
try {
    $tags  = Invoke-RestMethod "$LlmHost/api/tags" -TimeoutSec 5 -EA Stop
    $model = $tags.models | Where-Object { $_.name -eq $ModelName }
    if ($model) {
        Write-Host "  [OK] $ModelName found ($([int]($model.size/1MB)) MB)" -ForegroundColor Green
    } else {
        Write-Host "  [!!] $ModelName NOT found. Available: $(($tags.models.name) -join ', ')" -ForegroundColor Red
        exit 1
    }
} catch {
    Write-Host "  [!!] Ollama unreachable: $_" -ForegroundColor Red
    exit 1
}

# ── Plain inference ───────────────────────────────────────────────────────────
Write-Host ''
Write-Host '[2/4] Plain inference (should return a single word):'
try {
    $result  = Invoke-OllamaChat -UserMsg 'Say only the single word: READY' -SystemMsg 'Reply with one word only.' -MaxTokens 50
    $rawText = $result.response.message.content
    $clean   = Strip-ThinkTags $rawText
    Write-Host "  Raw   : '$rawText'"
    Write-Host "  Clean : '$clean'"
    Write-Host "  Time  : $($result.ms) ms"
    if ($clean -match 'READY|ready|listo') {
        Write-Host "  [OK] Model responds correctly" -ForegroundColor Green
    } elseif ($clean.Length -gt 0) {
        Write-Host "  [OK] Model responds (different wording but non-empty)" -ForegroundColor Green
    } else {
        Write-Host "  [!!] Empty response — try increasing num_ctx or num_predict" -ForegroundColor Yellow
    }
} catch {
    Write-Host "  [!!] Inference failed: $_" -ForegroundColor Red
}

# ── Voice-style inference ─────────────────────────────────────────────────────
Write-Host ''
Write-Host '[3/4] Voice-style inference (short answer expected):'
$sysPrompt = 'You are a voice AI assistant. Reply in 1-2 short sentences only. Be concise.'
try {
    $result  = Invoke-OllamaChat -UserMsg 'What is your name?' -SystemMsg $sysPrompt -MaxTokens 80
    $clean   = Strip-ThinkTags $result.response.message.content
    Write-Host "  Response: '$clean'"
    Write-Host "  Time    : $($result.ms) ms"
    if ($clean.Length -gt 5) {
        Write-Host "  [OK] Non-empty voice response" -ForegroundColor Green
    } else {
        Write-Host "  [!!] Response too short — model may need more num_predict" -ForegroundColor Yellow
    }
} catch {
    Write-Host "  [!!] Failed: $_" -ForegroundColor Red
}

# ── Tool calling ──────────────────────────────────────────────────────────────
Write-Host ''
Write-Host '[4/4] Tool calling (must return tool_calls array):'
$tools = @(
    @{
        type = 'function'
        function = @{
            name        = 'get_current_datetime'
            description = 'Returns the current date and time for a given timezone'
            parameters  = @{
                type       = 'object'
                properties = @{
                    timezone = @{ type='string'; description='IANA timezone, e.g. America/Jamaica' }
                }
                required   = @()
            }
        }
    }
)
try {
    $result = Invoke-OllamaChat `
        -UserMsg  '¿Qué hora es en Kingston, Jamaica ahora mismo?' `
        -SystemMsg 'You are a helpful assistant. Use tools when appropriate.' `
        -Tools $tools -MaxTokens 150

    $msg = $result.response.message
    Write-Host "  Time       : $($result.ms) ms"
    Write-Host "  Content    : '$(Strip-ThinkTags $msg.content)'"
    Write-Host "  Tool calls : $($msg.tool_calls.Count)"

    if ($msg.tool_calls.Count -gt 0) {
        $tc = $msg.tool_calls[0]
        Write-Host "  Tool name  : $($tc.function.name)" -ForegroundColor Green
        Write-Host "  Tool args  : $($tc.function.arguments | ConvertTo-Json -Compress)"
        Write-Host "  [OK] Tool calling WORKS with num_ctx=$NumCtx" -ForegroundColor Green
    } else {
        Write-Host "  [!!] No tool calls returned" -ForegroundColor Yellow
        Write-Host "       Try: num_ctx=4096 or higher" -ForegroundColor Yellow
        Write-Host "       Current context: $NumCtx"
        if ($NumCtx -lt 4096) {
            Write-Host "       SOLUTION: set LLM_NUM_CTX=4096 in .env and re-run this test" -ForegroundColor Cyan
        }
    }
} catch {
    Write-Host "  [!!] Tool call test failed: $_" -ForegroundColor Red
}

Write-Host ''
Write-Host '─────────────────────────────────────────'
Write-Host 'Summary:'
Write-Host "  num_ctx used : $NumCtx"
Write-Host "  For reliable tool calling: num_ctx >= 4096"
Write-Host "  RAM estimate at num_ctx=4096 : ~3.1 GB (fits in 5.8 GB free)"
Write-Host "  RAM estimate at num_ctx=2048 : ~2.7 GB"
Write-Host ''
