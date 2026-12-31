#Requires -Version 5.1
<#
.SYNOPSIS
    启动「真正会进安装包」的那份后端二进制，验证 /api/app-info 200，然后用 Windows 原生进程句柄收尾。

.DESCRIPTION
    Git Bash 的 $! 不是 Windows PID：把 bash PID 交给 taskkill 会被吞掉（错误被重定向 + || true），
    末尾无时限的 wait 会一直挂着 —— 第 78 次 Windows 构建就卡在这里（该结论来自日志与流程推断）。
    这里改用 Start-Process -PassThru 拿真实 Windows PID，按 Win32_Process 的 ParentProcessId 反查进程树，
    Stop-Process -Force 清理。

    收尾整体时限：-StopTimeoutSeconds（默认 30s）覆盖「进程树枚举 + Stop-Process + taskkill 兜底 + 确认」
    全部步骤，每一段都从同一个 deadline 扣时间；进程枚举与 taskkill 都用 Start-Job + Wait-Job 包一层，
    外部命令不会有界外等待。枚举最多占整体时限的一半，剩下的留给「停止 / 兜底 / 确认」；
    确认等待只走到「总时限 - 预留」，保证 taskkill 兜底还有预算。

    进程树枚举失败（Win32_Process 查询异常 / 超时 / 结果读不出）一律算收尾失败：仍会尽力停掉根进程，
    但退出码非零、打印 PID / 名称 / 路径 / 后端日志；不允许「当成没有子进程，只停根进程就算成功」。
    失效诊断只用 PID 与本地立即可得的信息（Get-Process），不再同步查 CIM —— 否则枚举因 CIM 卡住超时后，
    诊断会再卡一次。

    taskkill 兜底的目标是「仍存活的相关进程 PID」，不是可能已经退出的根 PID；每个 PID 用 /T /F 处理，
    整批只有一份剩余时限预算。

    非 Windows 上（只用于本机语法 / 通用逻辑验证）改用 ps 枚举，Windows 上只走 Win32_Process。

.PARAMETER Binary
    后端二进制路径（例如 desktop\resources\backend\Shotpad.exe）。

.PARAMETER Port
    探测端口，默认 3099。

.PARAMETER ReadyTimeoutSeconds
    等接口返回 200 的时限，默认 180 秒。

.PARAMETER StopTimeoutSeconds
    收尾整体时限（枚举 + 停止 + taskkill + 确认），默认 30 秒。

.EXAMPLE
    pwsh -NoProfile -File .github/scripts/smoke-backend.ps1 -Binary "desktop\resources\backend\Shotpad.exe"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Binary,
    [int]$Port = 3099,
    [int]$ReadyTimeoutSeconds = 180,
    [int]$StopTimeoutSeconds = 30
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$isWindowsHost = ($env:OS -eq 'Windows_NT')
$treeQueryMode = if ($isWindowsHost) { 'wmi' } else { 'ps' }

# 第 77 次 Windows 的控制台编码：中文日志按 UTF-8 输出，避免花屏/被误判。
# 设置编码本身失败不该让 smoke 挂掉（无控制台的宿主会抛），所以这几行都吞异常。
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
    Write-Host ('::warning::控制台编码设置失败（继续执行）：' + $_.Exception.Message)
}
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'

function Write-Log([string]$Message) {
    Write-Host $Message
}

function Test-ProcessAlive([int]$ProcessId) {
    return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Get-RemainingSeconds([datetime]$Deadline) {
    return [int][math]::Floor(($Deadline.ToUniversalTime() - [DateTime]::UtcNow).TotalSeconds)
}

# 有界执行一段脚本：Start-Job + Wait-Job，超时就 Stop/Remove。外部命令与 WMI 查询都走这里。
function Invoke-BoundedJob([string]$Label, [scriptblock]$Body, [object[]]$Arguments, [int]$TimeoutSeconds) {
    $jobName = 'novai-smoke-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $job = $null
    try {
        $job = Start-Job -Name $jobName -ScriptBlock $Body -ArgumentList $Arguments
    } catch {
        return [pscustomobject]@{ ok = $false; timeout = $false; error = ('启动后台任务失败：' + $_.Exception.Message); result = $null }
    }
    try {
        if (-not (Wait-Job -Job $job -Timeout ([math]::Max(1, $TimeoutSeconds)))) {
            return [pscustomobject]@{ ok = $false; timeout = $true; error = ($Label + ' 超时（' + $TimeoutSeconds + 's）'); result = $null }
        }
        $state = $null
        if ($job.ChildJobs.Count -gt 0) { $state = $job.ChildJobs[0].JobStateInfo }
        $result = Receive-Job -Job $job -ErrorAction SilentlyContinue
        if ($null -ne $state -and $state.State -eq 'Failed') {
            return [pscustomobject]@{ ok = $false; timeout = $false; error = ($Label + ' 失败：' + $state.Reason); result = $null }
        }
        return [pscustomobject]@{ ok = $true; timeout = $false; error = ''; result = $result }
    } catch {
        return [pscustomobject]@{ ok = $false; timeout = $false; error = ($Label + ' 读取结果失败：' + $_.Exception.Message); result = $null }
    } finally {
        if ($null -ne $job) {
            try { Stop-Job -Job $job -ErrorAction SilentlyContinue } catch { }
            try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
}

# 进程树枚举（在后台 job 里跑，受等待时限约束）。失败返回 ok=$false —— 调用方必须当成收尾失败。
$treeQueryBody = {
    param([int]$Root, [string]$Mode)
    try {
        $parentOf = @{}
        if ($Mode -eq 'wmi') {
            foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction Stop)) {
                $childId = [int]$p.ProcessId
                if (-not $parentOf.ContainsKey($childId)) { $parentOf[$childId] = [int]$p.ParentProcessId }
            }
        } else {
            $raw = @(& ps -axo pid=,ppid= 2>&1)
            if ($LASTEXITCODE -ne 0 -or $raw.Count -eq 0) {
                throw ('ps 读取进程表失败（exit=' + $LASTEXITCODE + '）')
            }
            foreach ($line in $raw) {
                $text = ([string]$line).Trim()
                if (-not $text) { continue }
                $parts = $text -split '\s+'
                if ($parts.Count -lt 2) { continue }
                $parentOf[[int]$parts[0]] = [int]$parts[1]
            }
        }
        $ids = New-Object 'System.Collections.Generic.List[int]'
        $queue = New-Object 'System.Collections.Generic.Queue[int]'
        $queue.Enqueue($Root)
        while ($queue.Count -gt 0) {
            $current = $queue.Dequeue()
            if ($ids.Contains($current)) { continue }
            $ids.Add($current)
            foreach ($childId in @($parentOf.Keys)) {
                if ($parentOf[$childId] -eq $current) { $queue.Enqueue([int]$childId) }
            }
        }
        return [pscustomobject]@{ ok = $true; error = ''; ids = @($ids.ToArray()) }
    } catch {
        return [pscustomobject]@{ ok = $false; error = $_.Exception.Message; ids = @() }
    }
}

# taskkill 兜底：对「仍存活的相关 PID」逐个 /T /F，整批共用调用方给的一份时限（有界 job）。
$taskkillBody = {
    param([int[]]$Targets)
    $results = @()
    foreach ($target in $Targets) {
        try {
            $output = (& taskkill.exe /T /F /PID $target 2>&1 | Out-String).Trim()
            $results += [pscustomobject]@{ pid = $target; ok = $true; code = [int]$LASTEXITCODE; error = ''; output = $output }
        } catch {
            $results += [pscustomobject]@{ pid = $target; ok = $false; code = -1; error = $_.Exception.Message; output = '' }
            break
        }
    }
    return $results
}

# 失效诊断：只用 PID 与本地立即可得的信息（Get-Process），不再碰 CIM —— 枚举可能正是因 CIM 卡住才失败。
function Get-ProcessDetail([int]$ProcessId) {
    $parts = New-Object 'System.Collections.Generic.List[string]'
    try {
        $proc = Get-Process -Id $ProcessId -ErrorAction Stop
        $parts.Add('名称=' + $proc.ProcessName)
        try { if ($proc.Path) { $parts.Add('路径=' + $proc.Path) } } catch { }
    } catch {
        $parts.Add('Get-Process 读不到（可能已退出）')
    }
    return ($parts -join '，')
}

function Write-ProcessDetails([int[]]$Ids, [string]$LaunchCommand) {
    if ($LaunchCommand) { Write-Log ('  启动命令：' + $LaunchCommand) }
    foreach ($procId in $Ids) {
        Write-Log ('  存活进程 PID ' + $procId + '：' + (Get-ProcessDetail -ProcessId $procId))
    }
}

# 返回 $true = 进程树已确认清理干净；$false = 枚举失败 / 仍有存活 / 时限内无法确认（调用方据此非零退出）。
function Stop-BackendTree($Process, [int]$TimeoutSeconds, [string]$LaunchCommand) {
    if ($null -eq $Process) { return $true }
    $rootId = $Process.Id
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    Write-Log ('收尾开始：根 PID ' + $rootId + '，整体时限 ' + $TimeoutSeconds + 's（含枚举 / 停止 / taskkill / 确认）')

    # 1) 枚举进程树：最多占整体时限的一半，失败 = 收尾失败（不能当成"没有子进程"）。
    $enumBudget = [math]::Max(3, [int][math]::Floor($TimeoutSeconds / 2))
    $left = Get-RemainingSeconds $deadline
    if ($left -lt $enumBudget) { $enumBudget = [math]::Max(1, $left) }
    $enum = Invoke-BoundedJob -Label '进程树枚举' -Body $treeQueryBody -Arguments @($rootId, $treeQueryMode) -TimeoutSeconds $enumBudget
    $enumResult = $null
    if ($enum.ok) {
        $items = @($enum.result)
        if ($items.Count -ge 1) { $enumResult = $items[0] }
    }
    if (-not $enum.ok -or $null -eq $enumResult -or -not $enumResult.ok) {
        $reason = if ($enum.ok) { [string]$enumResult.error } else { [string]$enum.error }
        Write-Log ('::error::进程树枚举失败，无法确认子进程，收尾失败（根 PID ' + $rootId + '，mode=' + $treeQueryMode + '）：' + $reason)
        # 根进程仍尽力停掉，别把后端留在机器上；但这不改变"收尾失败"的结论。
        try {
            if (Test-ProcessAlive -ProcessId $rootId) { Stop-Process -Id $rootId -Force -ErrorAction Stop }
        } catch {
            Write-Log ('::warning::枚举失败后停止根进程也失败：' + $_.Exception.Message)
        }
        Write-ProcessDetails -Ids @($rootId) -LaunchCommand $LaunchCommand
        return $false
    }

    $ids = @($enumResult.ids | ForEach-Object { [int]$_ })
    if (-not ($ids -contains $rootId)) { $ids = @($ids) + [int]$rootId }
    Write-Log ('收尾：进程树 ' + ($ids -join ', ') + '（根 PID ' + $rootId + '，mode=' + $treeQueryMode + '）')

    # 2) 子进程先停、根进程最后停；单个失败只告警，最后统一确认。
    $ordered = @($ids)
    [array]::Reverse($ordered)
    foreach ($procId in $ordered) {
        if (-not (Test-ProcessAlive -ProcessId $procId)) { continue }
        try {
            Stop-Process -Id $procId -Force -ErrorAction Stop
        } catch {
            Write-Log ('::warning::Stop-Process -Id ' + $procId + ' -Force 失败：' + $_.Exception.Message)
        }
    }

    # 3) 确认等待只走到「总时限 - 预留」，给 taskkill 留出预算（之前会几乎耗尽时限才轮到兜底）。
    $reserve = [math]::Max(3, [int][math]::Ceiling($TimeoutSeconds / 3.0))
    $confirmDeadline = $deadline.AddSeconds(-1 * $reserve)
    $remaining = @($ids | Where-Object { Test-ProcessAlive -ProcessId $_ })
    while ($remaining.Count -gt 0 -and ([DateTime]::UtcNow -lt $confirmDeadline)) {
        Start-Sleep -Milliseconds 300
        $remaining = @($ids | Where-Object { Test-ProcessAlive -ProcessId $_ })
    }

    # 4) 仍存活：taskkill 打到「活着的那些 PID」上（不是可能已退出的根 PID），仍有界。
    if ($remaining.Count -gt 0) {
        $budget = Get-RemainingSeconds $deadline
        if ($budget -lt 1) {
            Write-Log ('::error::收尾整体时限 ' + $TimeoutSeconds + 's 已到，没有 taskkill 预算，仍存活：' + ($remaining -join ', '))
        } elseif (-not $isWindowsHost) {
            Write-Log ('::warning::非 Windows 环境没有 taskkill，跳过兜底，仍存活：' + ($remaining -join ', '))
        } else {
            Write-Log ('taskkill /T /F 兜底目标：' + ($remaining -join ', ') + '（预算 ' + $budget + 's）')
            $tk = Invoke-BoundedJob -Label 'taskkill /T /F' -Body $taskkillBody -Arguments (,([int[]]($remaining | ForEach-Object { [int]$_ }))) -TimeoutSeconds $budget
            if (-not $tk.ok) {
                Write-Log ('::error::taskkill 兜底失败/超时（预算 ' + $budget + 's）：' + $tk.error)
            } else {
                $tkResults = @($tk.result)
                if ($tkResults.Count -eq 0) { Write-Log '::warning::taskkill 没有返回结果' }
                foreach ($item in $tkResults) {
                    Write-Log ('taskkill PID ' + $item.pid + ' 输出：' + ([string]$item.output))
                    Write-Log ('taskkill PID ' + $item.pid + ' 退出码：' + ([string]$item.code))
                    if (-not $item.ok) { Write-Log ('::warning::taskkill 调用异常：' + [string]$item.error) }
                }
            }
            # 兜底之后继续确认，仍受整体时限约束
            $remaining = @($ids | Where-Object { Test-ProcessAlive -ProcessId $_ })
            while ($remaining.Count -gt 0 -and (Get-RemainingSeconds $deadline) -gt 1) {
                Start-Sleep -Milliseconds 300
                $remaining = @($ids | Where-Object { Test-ProcessAlive -ProcessId $_ })
            }
        }
    }

    if ($remaining.Count -gt 0) {
        Write-Log ('::error::收尾失败，无法确认进程已结束，仍有 PID 存活：' + ($remaining -join ', '))
        Write-ProcessDetails -Ids $remaining -LaunchCommand $LaunchCommand
        return $false
    }
    Write-Log ('收尾完成：进程树已确认清理（根 PID ' + $rootId + '，共 ' + $ids.Count + ' 个）')
    return $true
}

$binaryPath = (Resolve-Path -LiteralPath $Binary -ErrorAction Stop).ProviderPath
if (-not (Test-Path -LiteralPath $binaryPath -PathType Leaf)) {
    Write-Log ('::error::后端二进制不存在：' + $binaryPath)
    exit 1
}
$backendDir = Split-Path -Parent $binaryPath
$launchCommand = $binaryPath + ' --port ' + $Port
$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$runRoot = Join-Path $tempRoot ('novai-smoke-' + [guid]::NewGuid().ToString('N').Substring(0, 10))
$dataDir = Join-Path $runRoot 'data'
$logDir = Join-Path $runRoot 'logs'
$logPath = Join-Path $logDir 'backend_smoke.log'
$errPath = Join-Path $logDir 'backend_smoke.err.log'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

$env:NOVAI_DATA_DIR = $dataDir
$env:NOVAI_PORT = [string]$Port

function Remove-RunRoot {
    try { if (Test-Path -LiteralPath $runRoot) { Remove-Item -LiteralPath $runRoot -Recurse -Force -ErrorAction Stop } } catch { }
}

$process = $null
$exitCode = 0
try {
    Write-Log ('启动后端：' + $launchCommand + '（数据目录 ' + $dataDir + '）')
    $process = Start-Process -FilePath $binaryPath -ArgumentList @('--port', [string]$Port) `
        -WorkingDirectory $backendDir -PassThru -NoNewWindow `
        -RedirectStandardOutput $logPath -RedirectStandardError $errPath
    if ($null -eq $process) {
        throw '后端没有启动起来（Start-Process 没有返回进程句柄）'
    }
    Write-Log ('后端已启动：PID ' + $process.Id + '（Windows 原生 PID）')

    $ready = $false
    $deadline = [DateTime]::UtcNow.AddSeconds($ReadyTimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) {
            Write-Log ('::error::后端进程提前退出（PID ' + $process.Id + '，退出码 ' + $process.ExitCode + '）')
            break
        }
        try {
            $response = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $Port + '/api/app-info') `
                -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
            if ($response.StatusCode -eq 200) {
                $body = [string]$response.Content
                Write-Log 'backend smoke test OK（/api/app-info 200）'
                Write-Log $body.Substring(0, [Math]::Min(300, $body.Length))
                $ready = $true
                break
            }
        } catch {
            # 还没起来 / 连接被拒是正常过程，继续等
        }
        Start-Sleep -Seconds 3
    }

    if (-not $ready) {
        Write-Log ('::error::后端二进制启动失败（smoke test：' + $ReadyTimeoutSeconds + 's 内 /api/app-info 没有 200）')
        $exitCode = 1
    }
} catch {
    Write-Log ('::error::smoke test 异常：' + $_.Exception.Message)
    $exitCode = 1
} finally {
    $cleanupOk = $false
    try {
        $cleanupOk = Stop-BackendTree -Process $process -TimeoutSeconds $StopTimeoutSeconds -LaunchCommand $launchCommand
    } catch {
        Write-Log ('::error::收尾异常：' + $_.Exception.Message)
    }
    if (-not $cleanupOk) { $exitCode = 1 }
    if ($exitCode -ne 0) {
        Write-Log '--- backend_smoke.log（末尾 60 行）---'
        if (Test-Path -LiteralPath $logPath) {
            Get-Content -LiteralPath $logPath -Tail 60 -Encoding utf8 | ForEach-Object { Write-Log $_ }
        }
        Write-Log '--- backend_smoke.err.log（末尾 20 行）---'
        if (Test-Path -LiteralPath $errPath) {
            Get-Content -LiteralPath $errPath -Tail 20 -Encoding utf8 | ForEach-Object { Write-Log $_ }
        }
        Write-Log ('（日志目录 ' + $logDir + ' 随本次运行临时目录一起清理，以上为留存内容）')
    }
    Remove-RunRoot
}

if ($exitCode -eq 0) {
    Write-Log 'smoke test 通过：接口 200，后端进程树已清理'
}
exit $exitCode
