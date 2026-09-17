# FunLib — open / position / close the desktop player window from the server.
#
# Called by server.js (see /api/remote/screens, /api/remote/launch-player and
# /api/remote/close-player). Windows only. Always prints one JSON object on
# stdout; failures are reported as { ok: false, error } with exit code 0 so the
# server can relay the message to the phone.
#
#   -ListScreens                      -> { ok, screens[], browsers[], defaultBrowser }
#   -Url <url> [-Screen n] [-Width w] [-Height h] [-Mode window|maximized|fullscreen]
#        [-Browser default|brave|chrome|edge|<exe path>]      -> launch + position
#   -NoLaunch [-Screen n] ...         -> only reposition the existing player window
#   -Close                            -> close every window titled like the player
#
# Coordinates: SetProcessDPIAware() is called first so Screen bounds and
# SetWindowPos both use physical pixels (consistent on mixed-DPI setups).
param(
  [string]$Url = '',
  [int]$Screen = -1,
  [int]$Width = 1280,
  [int]$Height = 720,
  [ValidateSet('window', 'maximized', 'fullscreen')][string]$Mode = 'window',
  [string]$Browser = 'default',
  [string]$Title = 'FunLib Player',
  [switch]$ListScreens,
  [switch]$NoLaunch,
  [switch]$Close,
  [int]$WaitMs = 20000
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Emit($obj) { $obj | ConvertTo-Json -Compress -Depth 5; exit 0 }
function Fail($msg) { Emit @{ ok = $false; error = "$msg" } }

try {
  Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class EdWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int idx, int val);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  // Windows refuses SetForegroundWindow from a background process (this script
  // is a child of the server). Attaching to the foreground thread's input queue
  // and tapping ALT are the documented-by-folklore ways to lift that lock.
  public static bool ForceForeground(IntPtr h) {
    uint dummy;
    IntPtr fg = GetForegroundWindow();
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
    uint tgtThread = GetWindowThreadProcessId(h, out dummy);
    uint cur = GetCurrentThreadId();
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    if (fgThread != 0 && fgThread != cur) AttachThreadInput(cur, fgThread, true);
    if (tgtThread != 0 && tgtThread != cur) AttachThreadInput(cur, tgtThread, true);
    ShowWindow(h, 9);
    bool ok = SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    if (fgThread != 0 && fgThread != cur) AttachThreadInput(cur, fgThread, false);
    if (tgtThread != 0 && tgtThread != cur) AttachThreadInput(cur, tgtThread, false);
    return ok && GetForegroundWindow() == h;
  }
  // Fallback fullscreen without keystrokes: strip the frame styles and cover
  // the monitor. Works for Chromium app windows; harmless if F11 already did it.
  public static void Borderless(IntPtr h, int x, int y, int w, int hh) {
    int style = GetWindowLong(h, -16);
    style &= ~(0x00C00000 | 0x00040000 | 0x00020000 | 0x00010000 | 0x00080000);
    SetWindowLong(h, -16, style);
    SetWindowPos(h, IntPtr.Zero, x, y, w, hh, 0x0004 | 0x0040 | 0x0020);
  }
  public static List<IntPtr> Find(string needle) {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      int n = GetWindowTextLength(h);
      if (n <= 0) return true;
      var sb = new StringBuilder(n + 1);
      GetWindowText(h, sb, sb.Capacity);
      if (sb.ToString().IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static string TitleOf(IntPtr h) {
    int n = GetWindowTextLength(h);
    var sb = new StringBuilder(n + 1);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  public static int[] RectOf(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    return new int[] { r.L, r.T, r.R - r.L, r.B - r.T };
  }
  public static uint PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
}
"@
} catch { Fail("Add-Type failed: $($_.Exception.Message)") }

[void][EdWin]::SetProcessDPIAware()
Add-Type -AssemblyName System.Windows.Forms

# ---------------------------------------------------------------- screens
function Get-Screens {
  $out = @()
  $i = 0
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $out += @{
      index = $i; device = $s.DeviceName; primary = [bool]$s.Primary
      x = $s.Bounds.X; y = $s.Bounds.Y; width = $s.Bounds.Width; height = $s.Bounds.Height
      workX = $s.WorkingArea.X; workY = $s.WorkingArea.Y; workWidth = $s.WorkingArea.Width; workHeight = $s.WorkingArea.Height
    }
    $i++
  }
  return ,$out
}

# ---------------------------------------------------------------- browsers
$KnownBrowsers = @(
  @{ id = 'brave';  name = 'Brave';           exe = 'brave.exe';  paths = @("$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe", "${env:ProgramFiles(x86)}\BraveSoftware\Brave-Browser\Application\brave.exe", "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\Application\brave.exe") },
  @{ id = 'chrome'; name = 'Google Chrome';   exe = 'chrome.exe'; paths = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") },
  @{ id = 'edge';   name = 'Microsoft Edge';  exe = 'msedge.exe'; paths = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") }
)
$ChromiumExes = @('brave.exe', 'chrome.exe', 'msedge.exe', 'chromium.exe', 'vivaldi.exe', 'opera.exe')

function Get-DefaultBrowserExe {
  try {
    $progId = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction Stop).ProgId
    if (-not $progId) { return $null }
    $cmd = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\$progId\shell\open\command" -ErrorAction Stop).'(default)'
    if (-not $cmd) { return $null }
    if ($cmd -match '^"([^"]+\.exe)"') { return $Matches[1] }
    if ($cmd -match '^([^\s]+\.exe)') { return $Matches[1] }
  } catch {}
  return $null
}

function Get-InstalledBrowsers {
  $list = @()
  foreach ($b in $KnownBrowsers) {
    foreach ($p in $b.paths) { if ($p -and (Test-Path $p)) { $list += @{ id = $b.id; name = $b.name; path = $p }; break } }
  }
  return ,$list
}

function Resolve-Browser([string]$want) {
  $want = if ($want) { $want.Trim() } else { 'default' }
  if ($want -eq 'default' -or $want -eq 'auto' -or $want -eq '') {
    $exe = Get-DefaultBrowserExe
    if ($exe -and (Test-Path $exe)) { return @{ id = 'default'; path = $exe } }
    foreach ($b in Get-InstalledBrowsers) { return @{ id = $b.id; path = $b.path } }
    return $null
  }
  foreach ($b in $KnownBrowsers) {
    if ($b.id -eq $want) { foreach ($p in $b.paths) { if (Test-Path $p) { return @{ id = $b.id; path = $p } } } }
  }
  if ($want -match '\.exe$' -and (Test-Path $want)) { return @{ id = 'custom'; path = $want } }
  return $null
}

# ---------------------------------------------------------------- windows
$SWP_NOZORDER = 0x0004; $SWP_SHOWWINDOW = 0x0040; $SWP_NOACTIVATE = 0x0010
$SW_RESTORE = 9; $SW_MAXIMIZE = 3; $WM_CLOSE = 0x0010

function Pick-Screen([int]$idx) {
  $all = [System.Windows.Forms.Screen]::AllScreens
  if ($idx -ge 0 -and $idx -lt $all.Count) { return @{ index = $idx; s = $all[$idx] } }
  for ($i = 0; $i -lt $all.Count; $i++) { if ($all[$i].Primary) { return @{ index = $i; s = $all[$i] } } }
  return @{ index = 0; s = $all[0] }
}

function Place-Window([IntPtr]$h, $pick, [int]$w, [int]$hh, [string]$mode) {
  $s = $pick.s
  $wa = $s.WorkingArea
  $b = $s.Bounds
  [void][EdWin]::ShowWindow($h, $SW_RESTORE)
  Start-Sleep -Milliseconds 120
  $w = [Math]::Max(320, [Math]::Min($w, $wa.Width))
  $hh = [Math]::Max(240, [Math]::Min($hh, $wa.Height))
  $x = $wa.X + [int](($wa.Width - $w) / 2)
  $y = $wa.Y + [int](($wa.Height - $hh) / 2)
  [void][EdWin]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, $w, $hh, ($SWP_NOZORDER -bor $SWP_SHOWWINDOW))
  Start-Sleep -Milliseconds 150
  $fullscreen = $false
  if ($mode -eq 'maximized') {
    [void][EdWin]::ShowWindow($h, $SW_MAXIMIZE)
    Start-Sleep -Milliseconds 200
  } elseif ($mode -eq 'fullscreen') {
    $isFull = {
      $r = [EdWin]::RectOf($h)
      return ($r[0] -le $b.X + 2 -and $r[1] -le $b.Y + 2 -and $r[2] -ge $b.Width - 2 -and $r[3] -ge $b.Height - 2)
    }
    $fullscreen = (& $isFull)
    if (-not $fullscreen) {
      # 1) Chromium's own fullscreen (F11) — takes the monitor the window is on,
      #    but the keystroke only lands if we can make the window foreground.
      $fg = [EdWin]::ForceForeground($h)
      if ($fg) {
        try { [System.Windows.Forms.SendKeys]::SendWait('{F11}') } catch {}
        Start-Sleep -Milliseconds 900
        $fullscreen = (& $isFull)
        $fullscreenMethod = 'f11'
      }
    }
    if (-not $fullscreen) {
      # 2) Borderless window covering the monitor (no keystrokes needed).
      [EdWin]::Borderless($h, $b.X, $b.Y, $b.Width, $b.Height)
      Start-Sleep -Milliseconds 350
      $fullscreen = (& $isFull)
      $fullscreenMethod = 'borderless'
    }
    if (-not $fullscreen) {
      [void][EdWin]::ShowWindow($h, $SW_MAXIMIZE)
      Start-Sleep -Milliseconds 200
      $fullscreenMethod = 'maximized-fallback'
    }
  }
  $r = [EdWin]::RectOf($h)
  return @{
    hwnd = [string]$h; title = [EdWin]::TitleOf($h); pid = [EdWin]::PidOf($h)
    mode = $mode; fullscreen = $fullscreen; fullscreenMethod = "$fullscreenMethod"
    screen = @{ index = $pick.index; x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height; primary = [bool]$s.Primary }
    rect = @{ x = $r[0]; y = $r[1]; width = $r[2]; height = $r[3] }
  }
}

# ================================================================ main
try {
  if ($ListScreens) {
    $def = Get-DefaultBrowserExe
    $defId = 'default'
    if ($def) { foreach ($b in $KnownBrowsers) { if ([IO.Path]::GetFileName($def).ToLower() -eq $b.exe) { $defId = $b.id } } }
    Emit @{ ok = $true; screens = (Get-Screens); browsers = (Get-InstalledBrowsers); defaultBrowser = $defId; defaultBrowserPath = "$def" }
  }

  if ($Close) {
    $wins = [EdWin]::Find($Title)
    $n = 0
    foreach ($h in $wins) { if ([EdWin]::PostMessage($h, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)) { $n++ } }
    Emit @{ ok = $true; closed = $n }
  }

  $pick = Pick-Screen $Screen

  if ($NoLaunch) {
    $wins = [EdWin]::Find($Title)
    if ($wins.Count -eq 0) { Fail("No player window found (title containing '$Title')") }
    $res = Place-Window $wins[$wins.Count - 1] $pick $Width $Height $Mode
    $res.ok = $true; $res.launched = $false
    Emit $res
  }

  if (-not $Url) { Fail('Url is required') }
  # NB: PowerShell variables are case-insensitive, so this must not be named
  # $browser — that is the [string] parameter and would stringify the hashtable.
  $bw = Resolve-Browser $Browser
  $before = @{}
  foreach ($h in [EdWin]::Find($Title)) { $before[[string]$h] = $true }

  $launchedWith = 'shell'
  if ($bw) {
    $exeName = [IO.Path]::GetFileName($bw.path).ToLower()
    if ($ChromiumExes -contains $exeName) {
      # App window: no tab strip, window title == page title, easy to find/move.
      Start-Process -FilePath $bw.path -ArgumentList @('--new-window', "--app=$Url") | Out-Null
      $launchedWith = $bw.id + ' (app window)'
    } elseif ($exeName -eq 'firefox.exe') {
      Start-Process -FilePath $bw.path -ArgumentList @('-new-window', $Url) | Out-Null
      $launchedWith = 'firefox'
    } else {
      Start-Process -FilePath $bw.path -ArgumentList @($Url) | Out-Null
      $launchedWith = $bw.id
    }
  } else {
    Start-Process $Url | Out-Null
  }

  $deadline = (Get-Date).AddMilliseconds($WaitMs)
  $target = [IntPtr]::Zero
  while ((Get-Date) -lt $deadline) {
    foreach ($h in [EdWin]::Find($Title)) {
      if (-not $before.ContainsKey([string]$h)) { $target = $h; break }
    }
    if ($target -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($target -eq [IntPtr]::Zero) {
    Emit @{ ok = $true; launched = $true; positioned = $false; browser = $launchedWith; warning = "Player launched but its window was not found within $WaitMs ms; it was not repositioned." }
  }
  # Let the window finish its first layout before moving it.
  Start-Sleep -Milliseconds 400
  $res = Place-Window $target $pick $Width $Height $Mode
  $res.ok = $true; $res.launched = $true; $res.positioned = $true; $res.browser = $launchedWith
  Emit $res
} catch {
  Fail($_.Exception.Message)
}
