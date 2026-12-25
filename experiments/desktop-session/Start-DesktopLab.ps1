#requires -Version 7.5
[CmdletBinding()]
param([ValidateSet('Check','Arm','Rehearse')][string] $Mode='Check')
$ErrorActionPreference='Stop'
if (!$IsWindows) { throw 'Windows only' }
$lab = $Mode -eq 'Rehearse'
$live = $Mode -eq 'Arm'
$knownProjects = @($env:SW_LAB_PROJECT_ID)
$cwd = $env:SW_LAB_WORKSPACE
$model = 'gpt-6-luna'
$effort = 'low'
$cli = if ($env:SW_CODEX_EXE) { $env:SW_CODEX_EXE } else { (Get-Command codex.exe -CommandType Application | Select-Object -First 1).Source }
$package = Get-AppxPackage OpenAI.Codex
$app = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) {throw 'CLI build changed. Recheck required.'}
if ($package.Version -ne '26.1218.6710.0' -or (& $cli --version) -ne 'codex-cli 0.180.0-alpha.5.1') { throw 'Version changed. Recheck before using the lab.' }
Add-Type -Path "$PSScriptRoot/LocalDesktopLink.cs"
function Write-LabStatus($message) {
    Write-Host $message
    if ($live -and $dirReady) { Add-Content -LiteralPath "$dir\result.log" -Value "$(Get-Date -Format HH:mm:ss.fff) $message" -Encoding utf8 }
}
function Wait-DesktopDrain([int]$deadlineMs=20000) {
    # Match the helper's process set. A stopped Electron parent can still have
    # children exiting. Wait on their handles without closing any user process.
    $clock=[Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $busy=@(Get-Process -Name ChatGPT,codex -ErrorAction SilentlyContinue)
        if (!$busy.Count) { return }
        $ids=$busy.Id -join ','
        Write-LabStatus "Waiting for remaining ChatGPT/codex PIDs $ids"
        if ($clock.ElapsedMilliseconds -ge $deadlineMs) {throw "Still running after shutdown: $ids"}
        foreach ($child in $busy) {
            try {
                $remaining=[Math]::Max(0L,($deadlineMs-$clock.ElapsedMilliseconds))
                if (!$child.WaitForExit([int]$remaining)) {throw "Still running after shutdown: $($child.Id)"}
            } catch [System.InvalidOperationException] {
                # Already exited between enumeration and opening its handle.
            } finally { $child.Dispose() }
        }
    }
}
function Get-DailyDesktop {
    Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object {
        $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId -and
        $_.CommandLine -notmatch '--type='
    }
}
function Get-DailyServer($desktop) {
    $parents = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($desktop.ProcessId) AND Name='ChatGPT.exe'" |
        Where-Object { $_.CommandLine -match '--type=utility' } | ForEach-Object ProcessId)
    $parents += $desktop.ProcessId
    Get-CimInstance Win32_Process -Filter "Name='codex.exe'" | Where-Object {
        $_.ParentProcessId -in $parents -and $_.CommandLine -match ' app-server( |$)'
    }
}
function New-ChildInfo($exe,$arguments) {
    $info=[Diagnostics.ProcessStartInfo]::new($exe)
    $info.UseShellExecute=$false
    $info.WorkingDirectory=$HOME
    foreach ($arg in $arguments) { $info.ArgumentList.Add($arg) }
    # Never inherit the calling thread's identity or its desktop tool bindings.
    foreach ($key in @($info.Environment.Keys)) {
        if ($key -match '^(CODEX_|SW_|SUPERWORKER_|OPENAI_|CHATGPT_|ELECTRON_|NODE_OPTIONS$)') {
            $null=$info.Environment.Remove($key)
        }
    }
    return $info
}
function Get-ShortcutLaunch {
    $file=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Codex.lnk'
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) {throw 'Missing desktop Codex.lnk'}
    $link=(New-Object -ComObject WScript.Shell).CreateShortcut($file)
    $helper=$env:SW_LAB_HELPER_DIR
    $vbs=Join-Path $helper 'launch-codex.vbs'
    $ps=Join-Path $helper 'launch-codex.ps1'
    # This local adapter mirrors the backend proxy settings only for this reviewed helper version.
    if ($link.TargetPath -ne "$env:WINDIR\System32\wscript.exe" -or
        $link.WorkingDirectory -ne $helper -or $link.Arguments -ne ('"'+$vbs+'"') -or
        (Get-FileHash -LiteralPath $vbs).Hash -ne $env:SW_LAB_VBS_SHA256 -or
        (Get-FileHash -LiteralPath $ps).Hash -ne $env:SW_LAB_PS_SHA256) {
        throw 'Shortcut or proxy helper changed. Review before launching.'
    }
    $start=New-ChildInfo $link.TargetPath @($vbs)
    $start.WorkingDirectory=$link.WorkingDirectory
    return $start
}
function Set-BackendProxy($info) {
    foreach ($name in 'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY') {
        $info.Environment[$name]="http://127.0.0.1:$($env:SW_LAB_PROXY_PORT)"
    }
    $info.Environment['NO_PROXY']='127.0.0.1,localhost,::1'
}
function Read-LinkMessage($ws,$ms) {
    $raw=[LocalDesktopLink]::Receive($ws,$ms)
    ConvertFrom-Json -InputObject $raw -AsHashtable -Depth 100 -DateKind String
}
function Invoke-LinkRpc($ws,$method,$params) {
    $allowed=@('initialize','server/diagnostics','account/read','project/read','project/list','model/list','thread/start',
        'thread/settings/update','thread/name/set','thread/read','thread/turns/list','thread/queue/list','thread/goal/get')
    if ($lab) { $allowed += 'project/create' }
    if ($method -notin $allowed) { throw "Forbidden method $method" }
    $id=[guid]::NewGuid().ToString()
    $body=@{id=$id;method=$method;params=$params} | ConvertTo-Json -Depth 14 -Compress
    [LocalDesktopLink]::Send($ws,$body)
    $timer=[Diagnostics.Stopwatch]::StartNew()
    while ($timer.ElapsedMilliseconds -lt 15000) {
        $r=Read-LinkMessage $ws (15000-$timer.ElapsedMilliseconds)
        if ($r.id -ne $id -or $r.method) { continue }
        if ($r.error) { throw "$method returned $($r.error.code)" }
        return $r.result
    }
    throw "Timeout $method"
}
function Open-LinkClient {
    $ws=[LocalDesktopLink]::Open($socket)
    $init=Invoke-LinkRpc $ws initialize @{clientInfo=@{name='superworker-visibility';version='0.1'};capabilities=@{experimentalApi=$true}}
    if ([IO.Path]::GetFullPath($init.codexHome) -ne $codexHome) { throw 'Home mismatch' }
    [LocalDesktopLink]::Send($ws,'{"method":"initialized"}')
    if ((Invoke-LinkRpc $ws server/diagnostics @{}).process.id -ne $server.Id) { throw 'Wrong service' }
    return $ws
}
function Start-OfflinePeer {
    if (!$lab) {throw 'Only allowed in rehearsal'}
    $wsModule=Join-Path $HOME 'dsh-superworker\node_modules\.pnpm\ws@8.22.0\node_modules\ws'
    $peerInfo=New-ChildInfo $expected @("$PSScriptRoot\desktop-surrogate.cjs",$wsModule,$codexHome)
    $peerInfo.Environment['CODEX_APP_SERVER_WS_URL']=$bridge.DesktopUrl
    $peerInfo.WorkingDirectory=$dir
    $peerInfo.RedirectStandardOutput=$peerInfo.RedirectStandardInput=$true
    $peerInfo.CreateNoWindow=$true
    return [Diagnostics.Process]::Start($peerInfo)
}
function Assert-PeerLine($line) {
    $read=$observer.StandardOutput.ReadLineAsync()
    if (!$read.Wait(7000) -or $read.Result -ne $line -or $bridge.PeerPid -ne $observer.Id) {
        throw 'Cross-process peer check failed'
    }
}
function Stop-OfflinePeer {
    if (!$lab -or !$observer) {return}
    if (!$observer.HasExited) {
        $observer.StandardInput.WriteLine('quit')
        if (!$observer.WaitForExit(2500)) { $observer.Kill(); $observer.WaitForExit() }
    }
}
function Resolve-Target($ws,$label,$ids) {
    $page=Invoke-LinkRpc $ws project/list @{limit=100}
    $found=@($page.data | Where-Object { $_.name -eq $label -and $cwd -in $_.roots.path })
    if ($page.nextCursor -or $found.Count -ne 1 -or $found[0].id -notin $ids) {throw 'Missing, changed or ambiguous project'}
    return $found[0].id
}
function Confirm-Target($ws) {
    $p=(Invoke-LinkRpc $ws project/read @{projectId=$projectId}).project
    if ($p.id -ne $projectId -or $cwd -notin $p.roots.path) { throw 'Project mismatch' }
    if (!$lab) {
        if ($p.name -ne 'dsh-superworker') {throw 'Project name mismatch'}
        if (!(Invoke-LinkRpc $ws account/read @{refreshToken=$false}).account) { throw 'Account unavailable' }
        $page=Invoke-LinkRpc $ws model/list @{limit=100}
        $match=@($page.data | Where-Object {$_.model -eq $model -and !$_.hidden -and $effort -in $_.supportedReasoningEfforts.reasoningEffort})
        if ($match.Count -ne 1) { throw 'Luna low unavailable' }
    }
}
function New-EmptyPreview($ws) {
    Confirm-Target $ws
    if (!$bridge.Connected -or (!$lab -and $desk.HasExited)) { throw 'No desktop link' }
    if ($script:attempted) { throw 'No retries allowed' }
    $script:attempted=$true
    $title="SuperWorker - Luna 08 · $($nonce.Substring(0,5))"
    $provider=if ($lab) {'mock'} else {'openai'}
    $argsStart=@{projectId=$projectId;cwd=$cwd;model=$model;modelProvider=$provider;allowProviderModelFallback=$false
        config=@{model_reasoning_effort=$effort};approvalPolicy='never';sandbox='read-only';ephemeral=$false}
    $start=Invoke-LinkRpc $ws thread/start $argsStart
    $id=$start.thread.id
    Write-LabStatus "Created $id"
    if (!$id -or $start.thread.projectId -ne $projectId -or $start.model -ne $model -or $start.modelProvider -ne $provider) {throw 'Unexpected start result'}
    $null=Invoke-LinkRpc $ws thread/name/set @{threadId=$id;name=$title}
    $null=Invoke-LinkRpc $ws thread/settings/update @{threadId=$id;model=$model;effort=$effort}
    $t=(Invoke-LinkRpc $ws thread/read @{threadId=$id}).thread
    if ($t.id -ne $id -or $t.name -ne $title -or $t.model -ne $model -or $t.reasoningEffort -ne $effort -or
        $t.modelProvider -ne $provider -or $t.projectId -ne $projectId -or $t.cwd -ne $cwd -or $t.status.type -ne 'idle') {throw 'Thread readback mismatch'}
    foreach ($method in 'thread/turns/list','thread/queue/list') {
        $items=Invoke-LinkRpc $ws $method @{threadId=$id}
        if (!$items.ContainsKey('data') -or $items.data.Count -ne 0) {throw "Nonempty $method"}
    }
    if ((Invoke-LinkRpc $ws thread/goal/get @{threadId=$id}).goal -or !$bridge.Connected) { throw 'Goal present or desktop disconnected' }
    Write-LabStatus "IDLE | $title | $model low | 0 turns, queue, goals. Verify sidebar manually."
    return $id
}

$codexHome=Join-Path $HOME '.codex'
$nonce=[guid]::NewGuid().ToString('N')
$dir=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "sw-$nonce"
$socket=Join-Path $dir 'rpc.sock'
if ([Text.Encoding]::UTF8.GetByteCount($socket) -ge 104) {throw 'Socket path too long'}
$null=Get-ShortcutLaunch
if (!$lab) {
    if ($env:CODEX_HOME -and $env:CODEX_HOME -ne $codexHome) {throw 'Nonstandard CODEX_HOME'}
    if ($env:CODEX_APP_SERVER_WS_URL -or $env:CODEX_ELECTRON_USER_DATA_PATH -or $env:CODEX_CLI_PATH) {throw 'Custom startup environment detected'}
    $current=@(Get-DailyDesktop)
    if ($current.Count -ne 1 -or $current[0].ExecutablePath -ne $app -or $current[0].CommandLine -match '--user-data-dir') {throw 'Expected one running daily desktop'}
    $previous=@(Get-DailyServer $current[0])
    if ($previous.Count -ne 1 -or $previous[0].ExecutablePath -ne $cli -or $previous[0].CommandLine -match '--listen') {throw 'Expected one matching default server'}
    if (!(Test-Path -LiteralPath $app -PathType Leaf)) { throw 'Desktop moved' }
    $old=Get-Process -Id $current[0].ProcessId
    $oldServer=Get-Process -Id $previous[0].ProcessId
    $null=$old.Handle
    $null=$oldServer.Handle
    $proxy=@([regex]::Matches($current[0].CommandLine,'(?<!\S)--proxy-(?:server|bypass-list)=[^\s"]+') | ForEach-Object Value)
    if ($proxy.Count -ne 2 -or $proxy[0] -ne "--proxy-server=127.0.0.1:$($env:SW_LAB_PROXY_PORT)" -or $proxy[1] -ne '--proxy-bypass-list=<local>;127.0.0.1;localhost;[::1]') {throw 'Unexpected proxy configuration'}
    if (!(Test-Path -LiteralPath $cwd -PathType Container)) {throw 'Missing project'}
    Write-Host "Preflight OK. Desktop $($old.Id), server $($oldServer.Id), Codex.lnk / VBS / PowerShell chain verified."
    if (!$live) { return }
    $created=$false
    $lock=[Threading.Mutex]::new($true,'Local\SuperWorker-Desktop-Experiment',[ref]$created)
    if (!$created) {throw 'Another experiment is armed'}
}
$server=$desk=$bridge=$observer=$client=$null
try {
    $acl=[Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner([Security.Principal.WindowsIdentity]::GetCurrent().User)
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($dir),$acl)
    $dirReady=$true
    Write-LabStatus "Experiment $nonce, console $PID"
    if ($live) {
        Write-LabStatus "Armed for desktop $($old.Id) and service $($oldServer.Id). Quit Codex completely within 5 minutes."
        if (!$old.WaitForExit(300000)) {throw 'Desktop quit timed out'}
        Write-LabStatus 'Original desktop exited.'
        if (!$oldServer.WaitForExit(30000)) {throw 'Previous service did not exit'}
        $old.Dispose()
        $oldServer.Dispose()
        Wait-DesktopDrain
        Write-LabStatus 'Previous processes cleared.'
        if ((Get-AppxPackage OpenAI.Codex).InstallLocation -ne $package.InstallLocation) {throw 'Desktop updated while quitting'}
    }
    $info=New-ChildInfo $cli @('app-server','--listen',"unix://$socket")
    $info.CreateNoWindow=$true
    $info.RedirectStandardError=$true
    if ($lab) {
        $codexHome=Join-Path $dir home
        $cwd=Join-Path $dir project
        foreach ($folder in $codexHome,$cwd,"$dir\user") { $null=[IO.Directory]::CreateDirectory($folder) }
        foreach ($key in 'HOME','USERPROFILE','APPDATA','LOCALAPPDATA') { $info.Environment[$key]="$dir\user" }
        $info.WorkingDirectory=$cwd
        $info.Environment['CODEX_HOME']=$codexHome
        $info.Environment['HTTPS_PROXY']=$info.Environment['HTTP_PROXY']='http://127.0.0.1:1'
        @"
model = "gpt-6-luna"
model_provider = "mock"
[analytics]
enabled = false
[model_providers.mock]
name = "Offline"
base_url = "http://127.0.0.1:1/v1"
wire_api = "responses"
requires_openai_auth = false
"@ | Set-Content -LiteralPath "$codexHome\config.toml" -Encoding utf8
    }
    $guard=[ServerLifetime]::new()
    $expected=if ($lab) { (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source } else { $app }
    $bridge=[LocalDesktopLink]::new($socket,$expected)
    if ($bridge.Listener.IsFaulted) {throw 'Unable to bind private pipe'}
    if ($lab) {
        $observer=Start-OfflinePeer
        if (!$bridge.PeerArrived.Wait(4000) -or $bridge.PeerPid -ne $observer.Id -or $server) {throw 'Desktop-first handshake failed'}
        Write-Host 'PASS simulated desktop arrived before server launch.'
    } else {
        $startup=Get-ShortcutLaunch
        $startup.Environment['CODEX_APP_SERVER_WS_URL']=$bridge.DesktopUrl
        if (Get-Process -Name ChatGPT,codex -ErrorAction SilentlyContinue) {throw 'Helper requires all previous Codex processes to be closed'}
        Write-LabStatus 'Waiting for the original Codex shortcut helper and desktop. Keep this terminal open.'
        $helperProcess=[Diagnostics.Process]::Start($startup)
        if (!$bridge.PeerArrived.Wait(75000)) {throw 'No desktop connection after helper. No service or chat started; check helper messages.'}
        $launched=@(Get-DailyDesktop)
        if ($launched.Count -ne 1 -or $launched[0].ExecutablePath -ne $app -or
            !$launched[0].CommandLine.Contains($proxy[0]) -or !$launched[0].CommandLine.Contains($proxy[1])) {throw 'Unexpected desktop launch'}
        $desk=Get-Process -Id $launched[0].ProcessId
        Set-BackendProxy $info
        Write-LabStatus "Desktop $($desk.Id) connected via original helper."
    }
    $server=[Diagnostics.Process]::Start($info)
    $guard.Watch($server)
    $server.BeginErrorReadLine()
    $limit=[Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $socket)) {
        if ($server.HasExited -or $limit.ElapsedMilliseconds -gt 12000) { throw 'Private socket unavailable' }
        Start-Sleep -Milliseconds 60
    }
    Write-LabStatus "Server $($server.Id)"
    $bridge.EnableBackend()
    $client=Open-LinkClient
    if ($lab) { $null=Invoke-LinkRpc $client account/read @{refreshToken=$false}; $null=Invoke-LinkRpc $client model/list @{limit=100} }
    if ($lab) {
        Assert-PeerLine "READY $($server.Id)"
        Write-Host 'PASS external Node WS peer, client PID and service PID.'
        $projectId=(Invoke-LinkRpc $client project/create @{name='Offline Lab';roots=@(@{path=$cwd});idempotencyKey=$nonce}).project.id
        $projectId=Resolve-Target $client 'Offline Lab' @($projectId)
    } else {
        $projectId=Resolve-Target $client 'dsh-superworker' $knownProjects
        Confirm-Target $client
    }
    if (!$bridge.Ready.Wait(45000)) {throw 'Desktop WebSocket handshake missing'}
    if (!$lab) {
        if ($desk.WaitForExit(6000)) {throw 'Launched desktop exited'}
        $now=@(Get-DailyDesktop)
        if ($now.Count -ne 1 -or $now[0].ProcessId -ne $desk.Id -or @(Get-DailyServer $now[0]).Count) {throw 'Unexpected desktop topology'}
    }
    if ($lab) {
        $saved=$projectId
        $projectId=[guid]::NewGuid().ToString()
        $blocked=$false
        try { $null=New-EmptyPreview $client } catch { $blocked=$_.Exception.Message -match 'project/read returned|Project mismatch' }
        if (!$blocked -or $script:attempted) { throw 'Project rejection failed' }
        $projectId=$saved
        Write-Host 'PASS mismatched project blocked before creation.'
    }
    $thread=New-EmptyPreview $client
    if ($lab) {
        Assert-PeerLine "THREAD $thread"
        $blocked=$false
        try { $null=New-EmptyPreview $client } catch { $blocked=$_.Exception.Message -eq 'No retries allowed' }
        if (!$blocked) {throw 'Duplicate guard failed'}
        Write-Host 'PASS duplicate refused.'
        Write-Host 'PASS observer received thread/started. No desktop was launched.'
        Stop-OfflinePeer
        if (![Threading.SpinWait]::SpinUntil([Func[bool]]{!$bridge.Connected},1500)) {throw 'Stale connection'}
        $observer=Start-OfflinePeer
        Assert-PeerLine "READY $($server.Id)"
        if (!$bridge.Connected) {throw 'Reconnect failed'}
        Write-Host 'PASS disconnect and reconnect.'
        Stop-OfflinePeer
        $client.Dispose()
        $guard.Dispose()
        if (!$server.WaitForExit(5000)) {throw 'Server outlived the guard'}
        Write-Host 'PASS lifetime guard cleaned up test server.'
    }
} catch {
    if ($bridge) { Write-LabStatus "Transport $($bridge.Stage), peer PID $($bridge.PeerPid)." }
    $reason=if ($_.Exception -is [Management.Automation.RuntimeException]) { $_.Exception.Message } else { $_.Exception.GetType().Name }
    Write-LabStatus "Blocked at line $($_.InvocationInfo.ScriptLineNumber). $reason. No retry."
    Write-Host "Stopped at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)" -ForegroundColor Yellow
    if ($live) {
        $notice="本次启动实验已停止，不会重试。$reason"
        if (!(Get-Process ChatGPT -ErrorAction SilentlyContinue)) { $notice+="`n请通过原桌面 Codex 快捷方式恢复。" }
        $null=(New-Object -ComObject WScript.Shell).Popup($notice,30,'SuperWorker',48)
    }
    throw
} finally {
    if ($client) {$client.Dispose()}
    Stop-OfflinePeer
    if ($desk -and !$desk.HasExited -and $server -and !$server.HasExited) {
        Write-Host 'To restore: quit Codex completely, wait for this terminal to finish, then use the original desktop Codex.lnk.'
        $null=[Threading.Tasks.Task]::WhenAny($desk.WaitForExitAsync(),$server.WaitForExitAsync()).GetAwaiter().GetResult()
    }
    if ($bridge) {$bridge.Dispose()}
    if ($server -and !$server.HasExited) { $server.Kill();$server.WaitForExit() }
    if ($guard) { $guard.Dispose() }
    if ($live) { $lock.Dispose(); Write-LabStatus 'Experiment ended.' }
    if ($live) { Write-Host 'Lab stopped. If Codex is closed, use the original desktop Codex.lnk to restore. No persistent startup settings were changed.' }
}
