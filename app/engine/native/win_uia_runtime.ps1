# win_uia_runtime.ps1 - Windows UI Automation runtime for the desktop toolset.
#
# One process, one operation: read a JSON request, act, write a JSON reply.
# The caller (native_desktop.ts) owns the process lifetime, the timeout and the
# kill, so this script must never block on anything except the UI it is asked to
# drive.
#
# Request shape (any subset may be present):
#   { "op": "handshake" | "list_apps" | "list_windows" | "snapshot" |
#            "element_action" | "set_value" | "click" | "move" | "drag" |
#            "scroll" | "type" | "press_key" | "screenshot" |
#            "launch" | "close" | "focus",
#     "app": "<process name or exe stem>", "window": { id | index },
#     "element": "<path like 0/2/1>", "x":..., "y":..., ... }
#
# Reply shape: { "ok": bool, "op": ..., "error": {code,message}, ...payload }
# Exit codes: 0 answered, 1 malformed request, 2 unexpected runtime failure.

param(
    [Parameter(Mandatory = $true)][string]$OperationPath,
    [Parameter(Mandatory = $true)][string]$ResultPath
)

$ErrorActionPreference = "Stop"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class OvolveDesktopWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x1000;

    public static void Click(int x, int y, string button, int clicks) {
        SetCursorPos(x, y);
        uint down = MOUSEEVENTF_LEFTDOWN, up = MOUSEEVENTF_LEFTUP;
        if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
        for (int i = 0; i < clicks; i++) {
            mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            if (i + 1 < clicks) System.Threading.Thread.Sleep(40);
        }
    }

    public static void Wheel(int x, int y, int delta) {
        SetCursorPos(x, y);
        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, UIntPtr.Zero);
    }

    public static void Drag(int sx, int sy, int ex, int ey, int millis) {
        SetCursorPos(sx, sy);
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        int steps = Math.Max(8, millis / 16);
        for (int i = 1; i <= steps; i++) {
            int x = sx + (ex - sx) * i / steps;
            int y = sy + (ey - sy) * i / steps;
            SetCursorPos(x, y);
            System.Threading.Thread.Sleep(Math.Max(1, millis / steps));
        }
        SetCursorPos(ex, ey);
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }
}
"@

try { [OvolveDesktopWin32]::SetProcessDPIAware() | Out-Null } catch { }

# -- constants ----------------------------------------------------------------

$script:MAX_NODES = 1500
$script:MAX_TEXT_CHARS = 16000
$script:MAX_SCREENSHOT_SIDE = 2400
$script:MAX_APPS = 400
$script:MAX_WINDOWS = 200
$script:ACTION_PATTERN_NAMES = @(
    "Invoke", "Toggle", "Select", "ExpandCollapse", "Value", "Scroll", "SelectionItem",
    "RangeValue", "Text", "Window", "Transform", "GridItem"
)
# Tools that can destroy data outside the UI tree: never drive them blindly.
$script:SENSITIVE_CONTROL_NAMES = @("passwordbox", "passwordedit")

# -- helpers ------------------------------------------------------------------

function Write-Result($Payload) {
    $json = $Payload | ConvertTo-Json -Depth 12 -Compress
    [System.IO.File]::WriteAllText($ResultPath, $json, $utf8NoBom)
}

function Fail([string]$Code, [string]$Message) {
    return [pscustomobject]@{ ok = $false; error = [pscustomobject]@{ code = $Code; message = $Message } }
}

function Get-OpValue($Operation, [string]$Name, $Default = $null) {
    $p = $Operation.PSObject.Properties[$Name]
    if ($null -eq $p) { return $Default }
    if ($null -eq $p.Value) { return $Default }
    return $p.Value
}

function Get-RequiredNumber($Operation, [string]$Name) {
    $v = Get-OpValue $Operation $Name
    if ($null -eq $v) { throw "$Name is required" }
    return [int]$v
}

function Get-ProcessName([int]$ProcessId) {
    try { return [System.Diagnostics.Process]::GetProcessById($ProcessId).ProcessName } catch { return "" }
}

function Get-AppEntry([int]$ProcessId) {
    $name = Get-ProcessName $ProcessId
    $title = ""
    try { $title = [System.Diagnostics.Process]::GetProcessById($ProcessId).MainWindowTitle } catch { }
    return [pscustomobject]@{ pid = $ProcessId; process = $name; title = $title }
}

function Find-AppProcess([string]$App) {
    if ([string]::IsNullOrWhiteSpace($App)) { throw "app is required" }
    $needle = $App.Trim().ToLowerInvariant()
    if ($needle -match '^\d+$') {
        try { return [System.Diagnostics.Process]::GetProcessById([int]$needle) } catch { throw "no process with id $needle" }
    }
    $candidates = @()
    foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
        if ($p.MainWindowHandle -eq [IntPtr]::Zero) { continue }
        $pn = ""
        try { $pn = $p.ProcessName } catch { continue }
        if ($pn.ToLowerInvariant() -eq $needle -or $pn.ToLowerInvariant().StartsWith($needle)) {
            $candidates += $p
        }
    }
    if ($candidates.Count -eq 0) { throw "no window-owning process matches '$App'" }
    if ($candidates.Count -eq 1) { return $candidates[0] }
    # Prefer the one the user is looking at.
    $fg = [OvolveDesktopWin32]::GetForegroundWindow()
    foreach ($c in $candidates) {
        if ($c.MainWindowHandle -eq $fg) { return $c }
    }
    return $candidates[0]
}

function Get-RootElement([System.Diagnostics.Process]$Process) {
    $h = $Process.MainWindowHandle
    if ($h -eq [IntPtr]::Zero) { throw "process has no main window" }
    return [System.Windows.Automation.AutomationElement]::FromHandle($h)
}

function Get-ElementPath($Element) {
    $parts = New-Object System.Collections.ArrayList
    $cur = $Element
    while ($null -ne $cur) {
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $parent = $walker.GetParent($cur)
        if ($null -eq $parent) { break }
        $idx = 0
        $child = $walker.GetFirstChild($parent)
        while ($null -ne $child) {
            if ($child.Equals($cur)) { break }
            $idx += 1
            $child = $walker.GetNextSibling($child)
        }
        [void]$parts.Insert(0, $idx)
        $cur = $parent
        if ($parts.Count -gt 40) { break }
    }
    return ($parts -join "/")
}

function Resolve-Element($Root, [string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { throw "element path is required" }
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $cur = $Root
    foreach ($seg in $Path.Split("/")) {
        if ([string]::IsNullOrWhiteSpace($seg)) { continue }
        $want = [int]$seg
        $child = $walker.GetFirstChild($cur)
        $i = 0
        while ($null -ne $child -and $i -lt $want) {
            $child = $walker.GetNextSibling($child)
            $i += 1
        }
        if ($null -eq $child) { throw "element path '$Path' no longer resolves" }
        $cur = $child
    }
    return $cur
}

function Get-ElementName($Element) {
    try {
        $n = $Element.Current.Name
        if ($null -eq $n) { return "" }
        return [string]$n
    } catch { return "" }
}

function Get-ElementTypeName($Element) {
    try { return [string]$Element.Current.ControlType.ProgrammaticName.Replace("ControlType.", "") } catch { return "Unknown" }
}

function Test-PasswordElement($Element) {
    try { if ($Element.Current.IsPassword) { return $true } } catch { }
    try {
        $type = Get-ElementTypeName $Element
        if ($script:SENSITIVE_CONTROL_NAMES -contains $type.ToLowerInvariant()) { return $true }
        $name = (Get-ElementName $Element).ToLowerInvariant()
        if ($name -match 'password|passwd|pin') { return $true }
    } catch { }
    return $false
}

function Get-ElementValue($Element) {
    if (Test-PasswordElement $Element) { return "[redacted]" }
    try {
        $vp = $Element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        return [string]$vp.Current.Value
    } catch { }
    try {
        $tp = $Element.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
        $txt = $tp.DocumentRange.GetText(400)
        if ($null -ne $txt) { return [string]$txt }
    } catch { }
    return $null
}

function Get-ElementActions($Element) {
    $actions = New-Object System.Collections.ArrayList
    foreach ($p in $Element.GetSupportedPatterns()) {
        $pn = [string]$p.ProgrammaticName.Replace("PatternIdentifiers.Pattern", "")
        if ($script:ACTION_PATTERN_NAMES -notcontains $pn) { continue }
        # Value/Text are readable state, not actions the model should "invoke".
        if ($pn -eq "Value" -or $pn -eq "Text") { continue }
        [void]$actions.Add($pn.ToLowerInvariant())
    }
    return @($actions)
}

function Get-ElementFrame($Element) {
    try {
        $r = $Element.Current.BoundingRectangle
        if ($r.IsEmpty) { return $null }
        return [pscustomobject]@{ x = [int]$r.Left; y = [int]$r.Top; w = [int]$r.Width; h = [int]$r.Height }
    } catch { return $null }
}

function Test-Meaningful($Element) {
    try {
        if (-not $Element.Current.IsControlElement) { return $false }
        if (-not $Element.Current.IsEnabled) { return $true }  # disabled but visible still tells the model something
        $name = Get-ElementName $Element
        $value = Get-ElementValue $Element
        $actions = Get-ElementActions $Element
        if ($name) { return $true }
        if ($value) { return $true }
        if ($actions.Count -gt 0) { return $true }
        return $false
    } catch { return $false }
}

function New-Snapshot($Root, $WindowFrame) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $records = New-Object System.Collections.ArrayList

    function Walk($el, [string]$path, [int]$depth) {
        # The cap is read off $records (a method call sees the parent's object);
        # a plain counter would be shadowed by Walk's own scope and never fire.
        if ($records.Count -ge $script:MAX_NODES) { $script:snapshotTruncated = $true; return }
        if ($depth -gt 18) { return }
        $type = Get-ElementTypeName $el
        $name = Get-ElementName $el
        $value = Get-ElementValue $el
        $actions = Get-ElementActions $el
        $frame = Get-ElementFrame $el
        $meaningful = $false
        try { $meaningful = $el.Current.IsControlElement -and ($name -or $value -or $actions.Count -gt 0) } catch { }
        if ($meaningful) {
            [void]$records.Add([pscustomobject]@{
                path    = $path
                type    = $type
                name    = $name
                value   = $value
                actions = $actions
                frame   = $frame
                password = (Test-PasswordElement $el)
            })
        }
        $child = $walker.GetFirstChild($el)
        $i = 0
        while ($null -ne $child) {
            $childPath = if ($path) { "$path/$i" } else { "$i" }
            Walk $child $childPath ($depth + 1)
            $child = $walker.GetNextSibling($child)
            $i += 1
        }
    }

    $script:snapshotTruncated = $false
    Walk $Root "" 0

    # Render to the text the model reads. Indent by depth, one line per node.
    $lines = New-Object System.Collections.ArrayList
    $textLen = 0
    foreach ($r in $records) {
        $depth = if ($r.path -eq "") { 0 } else { $r.path.Split("/").Count }
        $indent = "  " * [Math]::Min($depth, 12)
        $bits = @("[$($r.path)]", $r.type)
        if ($r.name) { $bits += ('"' + $r.name + '"') }
        if ($null -ne $r.value -and $r.value -ne "") {
            $v = [string]$r.value
            if ($v.Length -gt 120) { $v = $v.Substring(0, 120) + "..." }
            $bits += ("=" + $v)
        }
        if ($r.actions.Count -gt 0) { $bits += ("{" + ($r.actions -join ",") + "}") }
        if ($r.frame) { $bits += ("@" + $r.frame.x + "," + $r.frame.y + "," + $r.frame.w + "x" + $r.frame.h) }
        $line = $indent + ($bits -join " ")
        $textLen += $line.Length + 1
        if ($textLen -gt $script:MAX_TEXT_CHARS) { $script:snapshotTruncated = $true; break }
        [void]$lines.Add($line)
    }

    return [pscustomobject]@{
        window   = $WindowFrame
        nodes    = $records.Count
        truncated = $script:snapshotTruncated
        text     = ($lines -join "`n")
    }
}

function Get-WindowFrame($Root) {
    $frame = Get-ElementFrame $Root
    if ($null -eq $frame) { return $null }
    return $frame
}

function Get-ScreenshotBytes([int]$X, [int]$Y, [int]$W, [int]$H) {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    if ($W -le 0 -or $H -le 0) { $X = 0; $Y = 0; $W = $bounds.Width; $H = $bounds.Height }
    $scale = 1.0
    if ($W -gt $script:MAX_SCREENSHOT_SIDE -or $H -gt $script:MAX_SCREENSHOT_SIDE) {
        $scale = [Math]::Min($script:MAX_SCREENSHOT_SIDE / $W, $script:MAX_SCREENSHOT_SIDE / $H)
    }
    $bmp = New-Object System.Drawing.Bitmap $W, $H
    try {
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try {
            $g.CopyFromScreen($X, $Y, 0, 0, (New-Object System.Drawing.Size $W, $H))
        } finally { $g.Dispose() }
        if ($scale -lt 1.0) {
            $nw = [int][Math]::Max(1, [Math]::Round($W * $scale))
            $nh = [int][Math]::Max(1, [Math]::Round($H * $scale))
            $small = New-Object System.Drawing.Bitmap $nw, $nh
            $g2 = [System.Drawing.Graphics]::FromImage($small)
            try {
                $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g2.DrawImage($bmp, 0, 0, $nw, $nh)
            } finally { $g2.Dispose() }
            $bmp.Dispose()
            $bmp = $small
            $W = $nw; $H = $nh
        }
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        return [pscustomobject]@{ bytes = $ms.ToArray(); width = $W; height = $H; scale = $scale }
    } finally {
        $bmp.Dispose()
    }
}

function Get-DpiScale() {
    try {
        $g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
        $s = $g.DpiX / 96.0
        $g.Dispose()
        return [Math]::Round($s, 2)
    } catch { return 1.0 }
}

function Focus-Handle($Handle) {
    # Windows refuses SetForegroundWindow from a background process unless it
    # just received input; a bare ALT keystroke is the documented nudge.
    try { if ([OvolveDesktopWin32]::IsIconic($Handle)) { [OvolveDesktopWin32]::ShowWindow($Handle, 9) | Out-Null } } catch { }
    [System.Windows.Forms.SendKeys]::SendWait("%")
    [OvolveDesktopWin32]::SetForegroundWindow($Handle) | Out-Null
    Start-Sleep -Milliseconds 150
    return ([OvolveDesktopWin32]::GetForegroundWindow() -eq $Handle)
}

function Send-KeyCombo([string]$Spec) {
    # "ctrl+shift+p", "enter", "alt+f4" - modifiers are pressed around the key.
    $parts = $Spec.Split("+") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    if ($parts.Count -eq 0) { throw "key is required" }
    $mods = @()
    $key = $parts[$parts.Count - 1]
    for ($i = 0; $i -lt $parts.Count - 1; $i++) {
        $m = $parts[$i].ToLowerInvariant()
        switch ($m) {
            "ctrl" { $mods += "^" }
            "control" { $mods += "^" }
            "alt" { $mods += "%" }
            "shift" { $mods += "+" }
            "win" { $mods += "#" }
            default { throw "unknown modifier '$m'" }
        }
    }
    $map = @{
        "enter" = "{ENTER}"; "return" = "{ENTER}"; "tab" = "{TAB}"; "escape" = "{ESC}"; "esc" = "{ESC}"
        "space" = " "; "backspace" = "{BACKSPACE}"; "delete" = "{DELETE}"; "del" = "{DELETE}"
        "home" = "{HOME}"; "end" = "{END}"; "pageup" = "{PGUP}"; "pagedown" = "{PGDN}"
        "up" = "{UP}"; "down" = "{DOWN}"; "left" = "{LEFT}"; "right" = "{RIGHT}"
        "insert" = "{INSERT}"; "ins" = "{INSERT}"
    }
    $low = $key.ToLowerInvariant()
    $send = $map[$low]
    if ($null -eq $send) {
        if ($low -match '^f([1-9]|1[0-9]|2[0-4])$') { $send = "{" + $low.ToUpperInvariant() + "}" }
        elseif ($key.Length -eq 1) { $send = $key }
        else { $send = "{" + $key.ToUpperInvariant() + "}" }
    }
    [System.Windows.Forms.SendKeys]::SendWait((($mods -join "") + $send))
}

# -- operations ---------------------------------------------------------------

function Invoke-Handshake($Operation) {
    $screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    return [pscustomobject]@{
        ok = $true
        runtime = "win-uia"
        platform = "windows"
        version = 1
        ops = @("handshake","list_apps","list_windows","snapshot","element_action","set_value","click","move","drag","scroll","type","press_key","screenshot","launch","close","focus","wait")
        limits = [pscustomobject]@{
            nodes = $script:MAX_NODES
            text_chars = $script:MAX_TEXT_CHARS
            screenshot_side = $script:MAX_SCREENSHOT_SIDE
        }
        bounds = [pscustomobject]@{ x = $screen.X; y = $screen.Y; width = $screen.Width; height = $screen.Height }
        dpi_scale = (Get-DpiScale)
    }
}

function Invoke-ListApps($Operation) {
    $seen = @{}
    $apps = New-Object System.Collections.ArrayList
    foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
        if ($p.MainWindowHandle -eq [IntPtr]::Zero) { continue }
        $pn = ""
        try { $pn = $p.ProcessName } catch { continue }
        if (-not $pn) { continue }
        $key = "$pn|$($p.MainWindowHandle)"
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $title = ""
        try { $title = $p.MainWindowTitle } catch { }
        [void]$apps.Add([pscustomobject]@{ process = $pn; pid = $p.Id; title = $title; focused = ($p.MainWindowHandle -eq [OvolveDesktopWin32]::GetForegroundWindow()) })
        if ($apps.Count -ge $script:MAX_APPS) { break }
    }
    $sorted = $apps | Sort-Object -Property @{ Expression = "focused"; Descending = $true }, @{ Expression = "process" }
    return [pscustomobject]@{ ok = $true; apps = @($sorted) }
}

function Resolve-Window($Process, $Operation) {
    $win = Get-OpValue $Operation "window"
    if ($null -eq $win) { return $Process.MainWindowHandle }
    $id = $null; $index = $null
    if ($win -is [int] -or $win -is [long] -or $win -is [string]) {
        $id = [Int64]$win
    } else {
        $idProp = Get-OpValue $win "id"
        $idxProp = Get-OpValue $win "index"
        if ($null -ne $idProp) { $id = [Int64]$idProp }
        if ($null -ne $idxProp) { $index = [int]$idxProp }
    }
    if ($null -ne $id) { return [IntPtr]$id }
    if ($null -ne $index) {
        $handles = @()
        foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
            try {
                if ($p.ProcessName -ne $Process.ProcessName) { continue }
                $h = $p.MainWindowHandle
                if ($null -eq $h -or $h -eq [IntPtr]::Zero) { continue }
                $handles += $h
            } catch { continue }
        }
        if ($index -lt 0 -or $index -ge $handles.Count) { throw "window index $index out of range ($($handles.Count) windows)" }
        return $handles[$index]
    }
    return $Process.MainWindowHandle
}

function Invoke-ListWindows($Operation) {
    $app = [string](Get-OpValue $Operation "app" "")
    $process = Find-AppProcess $app
    $list = New-Object System.Collections.ArrayList
    $i = 0
    foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
        if ($p.ProcessName -ne $process.ProcessName) { continue }
        if ($p.MainWindowHandle -eq [IntPtr]::Zero) { continue }
        $title = ""
        try { $title = $p.MainWindowTitle } catch { }
        [void]$list.Add([pscustomobject]@{
            index = $i; id = $p.MainWindowHandle.ToInt64(); pid = $p.Id; title = $title
            focused = ($p.MainWindowHandle -eq [OvolveDesktopWin32]::GetForegroundWindow())
        })
        $i += 1
        if ($i -ge $script:MAX_WINDOWS) { break }
    }
    return [pscustomobject]@{ ok = $true; process = $process.ProcessName; windows = @($list) }
}

function Invoke-Focus($Operation) {
    $process = Find-AppProcess ([string](Get-OpValue $Operation "app" ""))
    $handle = Resolve-Window $process $Operation
    $ok = Focus-Handle $handle
    return [pscustomobject]@{ ok = $true; focused = $handle.ToInt64(); foreground = $ok; title = $process.MainWindowTitle }
}

function Invoke-Snapshot($Operation) {
    $process = Find-AppProcess ([string](Get-OpValue $Operation "app" ""))
    $handle = Resolve-Window $process $Operation
    if ([OvolveDesktopWin32]::IsIconic($handle)) { [OvolveDesktopWin32]::ShowWindow($handle, 9) | Out-Null }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
    $windowFrame = Get-WindowFrame $root
    $snap = New-Snapshot $root $windowFrame
    $payload = [pscustomobject]@{
        ok = $true
        process = $process.ProcessName
        pid = $process.Id
        window = $windowFrame
        nodes = $snap.nodes
        truncated = $snap.truncated
        text = $snap.text
    }
    if ($true -eq (Get-OpValue $Operation "includeScreenshot" $false)) {
        $shot = Get-ScreenshotBytes 0 0 0 0
        $path = [System.IO.Path]::ChangeExtension($ResultPath, ".png")
        [System.IO.File]::WriteAllBytes($path, $shot.bytes)
        $payload | Add-Member -NotePropertyName screenshot -NotePropertyValue ([pscustomobject]@{ path = $path; width = $shot.width; height = $shot.height }) -Force
    }
    return $payload
}

function Invoke-ElementAction($Operation) {
    $process = Find-AppProcess ([string](Get-OpValue $Operation "app" ""))
    $handle = Resolve-Window $process $Operation
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
    $element = Resolve-Element $root ([string](Get-OpValue $Operation "element" ""))
    $action = [string](Get-OpValue $Operation "action" "invoke")
    switch ($action.ToLowerInvariant()) {
        "invoke" {
            $p = $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
            $p.Invoke()
        }
        "toggle" {
            $p = $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
            $p.Toggle()
        }
        "select" {
            try {
                $p = $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
                $p.Select()
            } catch {
                $p = $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
                $p.Invoke()
            }
        }
        "expand" {
            $p = $element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
            $p.Expand()
        }
        "collapse" {
            $p = $element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
            $p.Collapse()
        }
        "focus" {
            $element.SetFocus()
        }
        default { throw "unknown element action '$action'" }
    }
    Start-Sleep -Milliseconds 120
    return [pscustomobject]@{ ok = $true; action = $action; element = (Get-OpValue $Operation "element" "") }
}

function Invoke-SetValue($Operation) {
    $process = Find-AppProcess ([string](Get-OpValue $Operation "app" ""))
    $handle = Resolve-Window $process $Operation
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
    $element = Resolve-Element $root ([string](Get-OpValue $Operation "element" ""))
    if (Test-PasswordElement $element) { throw "refusing to write into a password field" }
    $value = [string](Get-OpValue $Operation "value" "")
    try {
        $p = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $p.SetValue($value)
    } catch {
        $focused = Focus-Handle $handle
        if (-not $focused) { throw "could not bring the target window to the foreground; refusing to type blindly" }
        $element.SetFocus()
        Start-Sleep -Milliseconds 60
        [System.Windows.Forms.SendKeys]::SendWait("^a")
        [System.Windows.Forms.SendKeys]::SendWait("{DEL}")
        foreach ($ch in $value.ToCharArray()) {
            if ($ch -eq '{') { [System.Windows.Forms.SendKeys]::SendWait("{{}") }
            elseif ($ch -eq '}') { [System.Windows.Forms.SendKeys]::SendWait("{}}") }
            elseif ($ch -eq '+') { [System.Windows.Forms.SendKeys]::SendWait("{+}") }
            elseif ($ch -eq '^') { [System.Windows.Forms.SendKeys]::SendWait("{^}") }
            elseif ($ch -eq '%') { [System.Windows.Forms.SendKeys]::SendWait("{%}") }
            elseif ($ch -eq '~') { [System.Windows.Forms.SendKeys]::SendWait("{~}") }
            elseif ($ch -eq '(') { [System.Windows.Forms.SendKeys]::SendWait("{(}") }
            elseif ($ch -eq ')') { [System.Windows.Forms.SendKeys]::SendWait("{)}") }
            else { [System.Windows.Forms.SendKeys]::SendWait([string]$ch) }
        }
    }
    Start-Sleep -Milliseconds 80
    return [pscustomobject]@{ ok = $true; chars = $value.Length }
}

function Invoke-Click($Operation) {
    $x = Get-RequiredNumber $Operation "x"
    $y = Get-RequiredNumber $Operation "y"
    $button = [string](Get-OpValue $Operation "button" "left")
    $clicks = [int](Get-OpValue $Operation "clicks" 1)
    if ($clicks -lt 1) { $clicks = 1 }
    if ($clicks -gt 3) { $clicks = 3 }
    [OvolveDesktopWin32]::Click($x, $y, $button.ToLowerInvariant(), $clicks)
    Start-Sleep -Milliseconds 120
    return [pscustomobject]@{ ok = $true; x = $x; y = $y; button = $button; clicks = $clicks }
}

function Invoke-Move($Operation) {
    $x = Get-RequiredNumber $Operation "x"
    $y = Get-RequiredNumber $Operation "y"
    $smooth = [bool](Get-OpValue $Operation "smooth" $false)
    if ($smooth) {
        $pos = [System.Windows.Forms.Cursor]::Position
        $steps = 12
        for ($i = 1; $i -le $steps; $i++) {
            $nx = $pos.X + [int](($x - $pos.X) * $i / $steps)
            $ny = $pos.Y + [int](($y - $pos.Y) * $i / $steps)
            [OvolveDesktopWin32]::SetCursorPos($nx, $ny) | Out-Null
            Start-Sleep -Milliseconds 12
        }
    }
    [OvolveDesktopWin32]::SetCursorPos($x, $y) | Out-Null
    return [pscustomobject]@{ ok = $true; x = $x; y = $y }
}

function Invoke-Drag($Operation) {
    $sx = Get-RequiredNumber $Operation "start_x"
    $sy = Get-RequiredNumber $Operation "start_y"
    $ex = Get-RequiredNumber $Operation "end_x"
    $ey = Get-RequiredNumber $Operation "end_y"
    $duration = [double](Get-OpValue $Operation "duration" 0.5)
    $millis = [int][Math]::Max(120, [Math]::Min(5000, $duration * 1000))
    [OvolveDesktopWin32]::Drag($sx, $sy, $ex, $ey, $millis)
    Start-Sleep -Milliseconds 120
    return [pscustomobject]@{ ok = $true; from = @($sx, $sy); to = @($ex, $ey) }
}

function Invoke-Scroll($Operation) {
    $clicks = [int](Get-OpValue $Operation "clicks" 0)
    if ($clicks -eq 0) { throw "clicks must be non-zero" }
    $x = Get-OpValue $Operation "x"
    $y = Get-OpValue $Operation "y"
    if ($null -eq $x -or $null -eq $y) {
        $pos = [System.Windows.Forms.Cursor]::Position
        $x = $pos.X; $y = $pos.Y
    }
    [OvolveDesktopWin32]::Wheel([int]$x, [int]$y, $clicks * 120)
    Start-Sleep -Milliseconds 100
    return [pscustomobject]@{ ok = $true; clicks = $clicks; x = [int]$x; y = [int]$y }
}

function Invoke-Type($Operation) {
    $text = [string](Get-OpValue $Operation "text" "")
    if (-not $text) { return [pscustomobject]@{ ok = $true; chars = 0 } }
    $delay = [double](Get-OpValue $Operation "delay_per_char" 0.0)
    $delayMs = [int][Math]::Max(0, [Math]::Min(200, $delay * 1000))
    # SendKeys treats these as syntax; escape one character at a time so a
    # literal "{" in the model's text does not open a key sequence.
    foreach ($ch in $text.ToCharArray()) {
        switch ($ch) {
            '{' { [System.Windows.Forms.SendKeys]::SendWait("{{}") }
            '}' { [System.Windows.Forms.SendKeys]::SendWait("{}}") }
            '+' { [System.Windows.Forms.SendKeys]::SendWait("{+}") }
            '^' { [System.Windows.Forms.SendKeys]::SendWait("{^}") }
            '%' { [System.Windows.Forms.SendKeys]::SendWait("{%}") }
            '~' { [System.Windows.Forms.SendKeys]::SendWait("{~}") }
            '(' { [System.Windows.Forms.SendKeys]::SendWait("{(}") }
            ')' { [System.Windows.Forms.SendKeys]::SendWait("{)}") }
            "`n" { [System.Windows.Forms.SendKeys]::SendWait("{ENTER}") }
            "`t" { [System.Windows.Forms.SendKeys]::SendWait("{TAB}") }
            default { [System.Windows.Forms.SendKeys]::SendWait([string]$ch) }
        }
        if ($delayMs -gt 0) { Start-Sleep -Milliseconds $delayMs }
    }
    return [pscustomobject]@{ ok = $true; chars = $text.Length }
}

function Invoke-PressKey($Operation) {
    $key = [string](Get-OpValue $Operation "key" "")
    Send-KeyCombo $key
    Start-Sleep -Milliseconds 100
    return [pscustomobject]@{ ok = $true; key = $key }
}

function Invoke-Screenshot($Operation) {
    $roi = Get-OpValue $Operation "roi"
    $x = 0; $y = 0; $w = 0; $h = 0
    if ($null -ne $roi -and $roi.Count -eq 4) {
        $x = [int]$roi[0]; $y = [int]$roi[1]; $w = [int]$roi[2]; $h = [int]$roi[3]
    }
    $shot = Get-ScreenshotBytes $x $y $w $h
    $pngPath = [System.IO.Path]::ChangeExtension($ResultPath, ".png")
    # Crop while writing: the caller asked for a specific region, so hand back
    # only that region's bitmap.
    [System.IO.File]::WriteAllBytes($pngPath, $shot.bytes)
    return [pscustomobject]@{
        ok = $true
        path = $pngPath
        width = $shot.width
        height = $shot.height
        scale = $shot.scale
        dpi_scale = (Get-DpiScale)
    }
}

function Invoke-Launch($Operation) {
    $target = [string](Get-OpValue $Operation "path" "")
    if (-not $target) { $target = [string](Get-OpValue $Operation "app" "") }
    if (-not $target) { throw "path or app is required" }
    $argsText = [string](Get-OpValue $Operation "args" "")
    $timeoutMs = [int](Get-OpValue $Operation "timeout_ms" 15000)
    $proc = if ($argsText) { Start-Process -FilePath $target -ArgumentList $argsText -PassThru } else { Start-Process -FilePath $target -PassThru }
    $deadline = (Get-Date).AddMilliseconds($timeoutMs)
    $handle = [IntPtr]::Zero
    while ((Get-Date) -lt $deadline) {
        $ready = [IntPtr]::Zero
        try {
            $proc.Refresh()
            if ($null -ne $proc.MainWindowHandle) { $ready = [IntPtr]$proc.MainWindowHandle }
        } catch { }
        if ($ready -ne [IntPtr]::Zero) { $handle = $ready; break }
        Start-Sleep -Milliseconds 150
    }
    $procId = 0; $procName = ""
    try { $procId = $proc.Id; $procName = $proc.ProcessName } catch { }
    if ($handle -eq [IntPtr]::Zero -and $procName) {
        $fallbackDeadline = (Get-Date).AddMilliseconds(4000)
        while ((Get-Date) -lt $fallbackDeadline) {
            foreach ($candidate in [System.Diagnostics.Process]::GetProcesses()) {
                try {
                    if ($candidate.ProcessName -ne $procName) { continue }
                    if ($null -eq $candidate.MainWindowHandle) { continue }
                    if ($candidate.MainWindowHandle -eq [IntPtr]::Zero) { continue }
                    $handle = [IntPtr]$candidate.MainWindowHandle; $procId = $candidate.Id
                    break
                } catch { }
            }
            if ($handle -ne [IntPtr]::Zero) { break }
            Start-Sleep -Milliseconds 180
        }
    }
    return [pscustomobject]@{
        ok = $true
        pid = $procId
        process = $procName
        window_ready = ($handle -ne [IntPtr]::Zero)
        window_id = $handle.ToInt64()
    }
}

function Invoke-Close($Operation) {
    $process = Find-AppProcess ([string](Get-OpValue $Operation "app" ""))
    $force = [bool](Get-OpValue $Operation "force" $false)
    try {
        if ($force) { $process.Kill() } else { $process.CloseMainWindow() | Out-Null }
    } catch {
        throw "close failed: $($_.Exception.Message)"
    }
    return [pscustomobject]@{ ok = $true; pid = $process.Id }
}

function Invoke-Wait($Operation) {
    $ms = [int](Get-OpValue $Operation "ms" 500)
    $ms = [Math]::Max(0, [Math]::Min(30000, $ms))
    Start-Sleep -Milliseconds $ms
    return [pscustomobject]@{ ok = $true; waited_ms = $ms }
}

# -- entry --------------------------------------------------------------------

try {
    $raw = [System.IO.File]::ReadAllText($OperationPath, $utf8NoBom)
    $operation = $raw | ConvertFrom-Json
} catch {
    Write-Result (Fail "bad_request" ("operation file unreadable: " + $_.Exception.Message))
    exit 1
}

$op = [string](Get-OpValue $operation "op" "")
if (-not $op) { Write-Result (Fail "bad_request" "op is required"); exit 1 }

try {
    $result = switch ($op) {
        "handshake"      { Invoke-Handshake $operation }
        "list_apps"      { Invoke-ListApps $operation }
        "list_windows"   { Invoke-ListWindows $operation }
        "snapshot"       { Invoke-Snapshot $operation }
        "element_action" { Invoke-ElementAction $operation }
        "set_value"      { Invoke-SetValue $operation }
        "click"          { Invoke-Click $operation }
        "move"           { Invoke-Move $operation }
        "drag"           { Invoke-Drag $operation }
        "scroll"         { Invoke-Scroll $operation }
        "type"           { Invoke-Type $operation }
        "press_key"      { Invoke-PressKey $operation }
        "screenshot"     { Invoke-Screenshot $operation }
        "launch"         { Invoke-Launch $operation }
        "close"          { Invoke-Close $operation }
        "focus"          { Invoke-Focus $operation }
        "wait"           { Invoke-Wait $operation }
        default          { Fail "unknown_op" "unknown op '$op'" }
    }
} catch {
    $ln = $_.InvocationInfo.ScriptLineNumber; $tx = [string]$_.InvocationInfo.Line; $result = Fail "action_failed" (($_.Exception.Message) + " [line ${ln}: " + $tx.Trim() + "]")
}

$result | Add-Member -NotePropertyName op -NotePropertyValue $op -Force
Write-Result $result
exit 0
