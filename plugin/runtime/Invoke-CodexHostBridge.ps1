param([string]$RequestBase64)
$ErrorActionPreference = 'Stop'
function Fail-Bridge([string]$Code, [string]$Message) {
    [Console]::Error.WriteLine((@{error=@{code=$Code;message=$Message}} | ConvertTo-Json -Compress))
    exit 1
}
$rawJson = if ($RequestBase64) {
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RequestBase64))
} else {
    [Console]::In.ReadToEnd()
}
$request = $rawJson | ConvertFrom-Json
$parent = [string]$request.parentThread
if (!$parent) { Fail-Bridge 'PARENT_THREAD_REQUIRED' '当前请求缺少会话绑定；请重新打开会话或显式指定 --parent-thread。不会使用全局最近会话。' }
$context = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'session.json') -Raw | ConvertFrom-Json
$launcher = Get-Process -Id $context.LauncherPid -ErrorAction SilentlyContinue
if (!$launcher -or $launcher.StartTime.ToUniversalTime().Ticks -ne ([datetime]$context.LauncherStartedUtc).ToUniversalTime().Ticks) {
    Fail-Bridge 'STALE_RUNTIME' 'CodexHost restarted. Refresh the Windows bridge context from a managed local chat.'
}
$endpoint = [Uri]$context.Endpoint
if (!$endpoint.IsLoopback -or $endpoint.Scheme -ne 'http') { throw 'Expected local HTTP Runtime endpoint.' }
$env:CODEXHOST_RUNTIME_ENDPOINT = $context.Endpoint
$env:CODEXHOST_RUNTIME_TOKEN = [Net.NetworkCredential]::new('', (ConvertTo-SecureString $context.ProtectedToken)).Password
$env:CODEXHOST_CLI_PATH = $context.Cli
$env:CODEX_THREAD_ID = $parent
$env:CODEXHOST_THREAD_ID = $parent
$tempPayloadFiles = [System.Collections.Generic.List[string]]::new()
try {
    if ($request.action -eq 'native-read') {
        if (!$request.harness -or !$request.nativeSessionId) { Fail-Bridge 'INVALID_ARGUMENT' 'Native history requires an explicit agent and native session ID.' }
        if ($request.harness -cne 'zcode') { Fail-Bridge 'NATIVE_HISTORY_UNSUPPORTED' 'No native-store reader is registered for this agent. Resolve an existing CodexHost mapping, or use that agent''s supported Windows native tools/import. The existing explicit native reader supports zcode only.' }
        $nativeRequest = @{action='read';thread=[string]$request.nativeSessionId;cwd=(Get-Location).Path}
        foreach ($key in @('view','cursor','limit')) {
            if ($null -ne $request.$key) { $nativeRequest[$key] = $request.$key }
        }
        $encodedRequest = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($nativeRequest | ConvertTo-Json -Compress)))
        & $context.Node --disable-warning=ExperimentalWarning (Join-Path $PSScriptRoot 'Read-ZcodeSession.mjs') $encodedRequest
        exit $LASTEXITCODE
    }
    if ($request.action -eq 'resolve') {
        Fail-Bridge 'NATIVE_SESSION_RESOLUTION_UNAVAILABLE' '当前宿主公开 CLI 不提供按原生会话 ID 查找聊天的接口。请使用 CodexHost 聊天链接；插件不读取宿主内部 mapping-store。'
    }
    if ($request.action -ne 'cli') { Fail-Bridge 'INVALID_ARGUMENT' 'Use the harness, delegate or thread CLI commands, or resolve an explicit agent/native-session pair.' }
    if ($request.argv -isnot [array] -or @($request.argv | Where-Object { $_ -isnot [string] }).Count -ne 0) { Fail-Bridge 'INVALID_ARGUMENT' 'Expected an argument array of strings.' }
    $cliArguments = @($request.argv)
    if ($cliArguments.Count -eq 0) { Fail-Bridge 'INVALID_ARGUMENT' 'agent requires a non-empty argv array. Use explicit --help for help.' }
    if ($cliArguments[0] -in @('--help','-h')) { $cliArguments = @('delegate','--help') }
    if ($cliArguments[0] -notin @('harness','delegate','thread','group','host','project')) { Fail-Bridge 'UNSUPPORTED_COMMAND_GROUP' 'This bridge forwards the local CodexHost harness, delegate, thread, group, host and project interfaces. Other Windows terminal operations use windows-run.' }
    $freeText = @('--task','--task-name','--message','--content','--note')
    $boolSwitch = @('--interrupt','--notice','--clear')
    $positionals = [System.Collections.Generic.List[string]]::new()
    $hasHelp = $false
    $hasCwd = $false
    for ($i = 0; $i -lt $cliArguments.Count; $i++) {
        $arg = $cliArguments[$i]
        if ($arg -in @('--help','-h')) { $hasHelp = $true; continue }
        if (-not $arg.StartsWith('--')) { $positionals.Add($arg); continue }
        $eq = $arg.IndexOf('=')
        $name = if ($eq -ge 0) { $arg.Substring(0, $eq) } else { $arg }
        if ($name -eq '--cwd') { $hasCwd = $true }
        if ($eq -ge 0 -or $name -in $boolSwitch) { continue }
        if ($name -in $freeText) { $i++; continue }
        if (($i + 1) -lt $cliArguments.Count -and -not $cliArguments[$i + 1].StartsWith('--')) { $i++ }
    }
    # Thread subcommands except 'list' take the Thread as their first positional argument
    # (read, send, answer, file, unwatch, ...); new upstream subcommands need no list update.
    if ($positionals.Count -ge 3 -and $positionals[0] -eq 'thread' -and $positionals[1] -ne 'list') {
        $reference = $positionals[2]
        $parsedId = [guid]::Empty
        if ($reference -notmatch '^(codex|thread)://' -and ![guid]::TryParse($reference,[ref]$parsedId)) {
            Fail-Bridge 'NATIVE_SESSION_REQUIRES_HARNESS' 'This is not a CodexHost chat ID. Use an explicit CodexHost chat link, or use that agent''s native tools on Windows. No agent is inferred from an ID prefix.'
        }
    }
    if ($positionals.Count -ge 2 -and $positionals[0] -eq 'delegate' -and $positionals[1] -eq 'start' -and -not $hasHelp) {
        if (-not $hasCwd) { $cliArguments += @('--cwd',(Get-Location).Path) }
    }
    if (-not $hasHelp) {
        $spilled = [System.Collections.Generic.List[string]]::new()
        for ($i = 0; $i -lt $cliArguments.Count; $i++) {
            $arg = $cliArguments[$i]
            $spillFlag = $null
            $spillText = $null
            $advance = $false
            if ($arg -in @('--task','--message','--content') -and ($i + 1) -lt $cliArguments.Count -and $cliArguments[$i + 1].Length -gt 8192) {
                $spillFlag = $arg
                $spillText = $cliArguments[$i + 1]
                $advance = $true
            } elseif ($arg -match '^(--task|--message|--content)=(.+)$' -and $Matches[2].Length -gt 8192) {
                $spillFlag = $Matches[1]
                $spillText = $Matches[2]
            }
            if ($spillFlag) {
                $tmpFile = Join-Path $PSScriptRoot ('payload-' + [guid]::NewGuid().ToString('N') + '.txt')
                [IO.File]::WriteAllText($tmpFile, $spillText, [Text.UTF8Encoding]::new($false))
                $tempPayloadFiles.Add($tmpFile)
                $spilled.Add($spillFlag + '-file')
                $spilled.Add($tmpFile)
                if ($advance) { $i++ }
                continue
            }
            $spilled.Add($arg)
        }
        $cliArguments = @($spilled)
    }
    & $context.Cli @cliArguments
    $resultCode = $LASTEXITCODE
} finally {
    foreach ($tmp in $tempPayloadFiles) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    Remove-Item Env:CODEXHOST_RUNTIME_TOKEN -ErrorAction SilentlyContinue
}
exit $resultCode
