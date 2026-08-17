# Ad-hoc post-deploy verification: render (Vercel code) + outbound IP (SCF relay).
$ErrorActionPreference = "Stop"
$envLine = Get-Content (Join-Path $PSScriptRoot "..\.env") | Where-Object { $_ -match "^MCP_BEARER_TOKEN=" } | Select-Object -First 1
$token = $envLine -replace "^MCP_BEARER_TOKEN=", ""
$base = "https://weixin.koocuu.com/api/mcp"
$headers = @{ Authorization = "Bearer $token"; Accept = "application/json, text/event-stream" }

function Invoke-Mcp($session, $body) {
  $h = $headers.Clone()
  if ($session) { $h["mcp-session-id"] = $session }
  return Invoke-WebRequest -Uri $base -Method Post -Headers $h -ContentType "application/json" -Body ($body | ConvertTo-Json -Depth 10 -Compress) -UseBasicParsing
}

$init = Invoke-Mcp $null @{ jsonrpc = "2.0"; id = 1; method = "initialize"; params = @{ protocolVersion = "2025-03-26"; capabilities = @{}; clientInfo = @{ name = "verify"; version = "0" } } }
$session = $init.Headers["mcp-session-id"]
Write-Output "initialize HTTP $($init.StatusCode), session=$($session -ne $null)"

$render = Invoke-Mcp $session @{ jsonrpc = "2.0"; id = 2; method = "tools/call"; params = @{ name = "wechat_render_article_html"; arguments = @{ title = "verify"; markdown = "1. one`n2. two`n`n| A | B |`n| --- | --- |`n| 1 | 2 |`n`n---`n`n[link](https://example.com)" } } }
$renderText = $render.Content
Write-Output "render: ol=$($renderText.Contains("<ol")) table=$($renderText.Contains("<table")) hr=$($renderText.Contains("<hr")) linkWarn=$($renderText.Contains("external domains"))"

$ip = Invoke-Mcp $session @{ jsonrpc = "2.0"; id = 3; method = "tools/call"; params = @{ name = "wechat_get_outbound_ip"; arguments = @{} } }
Write-Output "outbound_ip response: $($ip.Content -replace "\s+", " " | Out-String)"
