# Reports or changes the state of a process's main window. Prints one line of JSON.
# -Action state: only report; -Action minimize: minimize first, then report.
# foregroundOwner is the process name of the foreground window, LockApp while the workstation is locked.
param([int]$ProcessId, [ValidateSet('state', 'minimize')][string]$Action = 'state')
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SW {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
$p = Get-Process -Id $ProcessId
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "no main window" }
if ($Action -eq 'minimize') {
  [SW]::ShowWindow($h, 6) | Out-Null # SW_MINIMIZE
  Start-Sleep -Milliseconds 500
}
$fg = [SW]::GetForegroundWindow()
$fgPid = [uint32]0
[SW]::GetWindowThreadProcessId($fg, [ref]$fgPid) | Out-Null
$fgOwner = if ($fgPid) { (Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName } else { '' }
[pscustomobject]@{
  title = $p.MainWindowTitle
  visible = [SW]::IsWindowVisible($h)
  minimized = [SW]::IsIconic($h)
  foreground = ($fg -eq $h)
  foregroundOwner = $fgOwner
} | ConvertTo-Json -Compress
