# Runs the end-to-end scenario in the real Amarre window (debug build).
# Sandboxed: hosts.json and known_hosts go to a temporary folder.
# Only trace outside that folder: one Credential Manager entry, removed at the end.
# Usage: powershell -ExecutionPolicy Bypass -File e2e\run.ps1

$root = Split-Path $PSScriptRoot -Parent
$manifest = Join-Path $root "src-tauri\Cargo.toml"
$sandbox = Join-Path $env:TEMP "amarre-e2e"
$log = Join-Path $sandbox "out.log"

cargo build --quiet --manifest-path $manifest
if ($LASTEXITCODE -ne 0) { exit 1 }
cargo build --quiet --manifest-path $manifest --example echo_server
if ($LASTEXITCODE -ne 0) { exit 1 }

Remove-Item $sandbox -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force (Join-Path $sandbox "home"), (Join-Path $sandbox "appdata") | Out-Null

$saved = @{ USERPROFILE = $env:USERPROFILE; APPDATA = $env:APPDATA }
$vite = $null; $server = $null; $app = $null; $lines = @()
try {
    $vite = Start-Process npm.cmd -ArgumentList "run", "dev" -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $server = Start-Process (Join-Path $root "src-tauri\target\debug\examples\echo_server.exe") -WindowStyle Hidden -PassThru
    Start-Sleep -Seconds 3

    $env:USERPROFILE = Join-Path $sandbox "home"
    $env:APPDATA = Join-Path $sandbox "appdata"
    # Second launch: the app is killed after the scenario, then must find its tabs and groups again.
    $bounds = Join-Path $sandbox "appdata\amarre\window.json"
    foreach ($script in "scenario.js", "restart.js") {
        # The second launch finds its window as this file says, then maximizes it.
        if ($script -eq "restart.js") {
            New-Item -ItemType Directory -Force (Split-Path $bounds) | Out-Null
            Set-Content $bounds '{"x":60,"y":40,"width":1180,"height":740,"maximized":false}' -Encoding ascii
        }
        $env:AMARRE_E2E = Join-Path $PSScriptRoot $script
        $env:AMARRE_FAKE_UPDATE = "9.9.9"
        $env:AMARRE_NO_BIN = "1"
        Remove-Item $log -ErrorAction SilentlyContinue
        $app = Start-Process (Join-Path $root "src-tauri\target\debug\amarre.exe") -RedirectStandardOutput $log -PassThru

        for ($i = 0; $i -lt 180; $i++) {
            Start-Sleep -Seconds 1
            if ((Test-Path $log) -and (Select-String -Path $log -Pattern '^"DONE"$' -Quiet)) { break }
            if ($app.HasExited) { break }
        }
        if (-not $app.HasExited) { Stop-Process -Id $app.Id -Force; $app.WaitForExit() }
        if (Test-Path $log) { $lines += @(Get-Content $log -Encoding UTF8 | ForEach-Object { $_.Trim('"') }) }
    }
    # Maximized by restart.js: noted, with the place and size to come back to left as they were.
    $kept = if (Test-Path $bounds) { Get-Content $bounds -Raw } else { "no file" }
    if ($kept -match '"x":60,"y":40,"width":1180,"height":740,"maximized":true') { $lines += "OK   window state saved when it changes" }
    else { $lines += "FAIL window state not saved: $kept" }
}
finally {
    $env:USERPROFILE = $saved.USERPROFILE
    $env:APPDATA = $saved.APPDATA
    Remove-Item Env:AMARRE_E2E, Env:AMARRE_FAKE_UPDATE, Env:AMARRE_NO_BIN -ErrorAction SilentlyContinue
    foreach ($process in $app, $server) {
        if ($process -and -not $process.HasExited) { Stop-Process -Id $process.Id -Force }
    }
    if ($vite) { taskkill /T /F /PID $vite.Id | Out-Null }
}

$lines | Where-Object { $_ -notmatch '^(ID |DONE$)' }

# The test host's password must be in the real Credential Manager.
$failed = @($lines | Where-Object { $_ -like "FAIL*" }).Count
$id = ($lines | Where-Object { $_ -like "ID *" } | Select-Object -First 1) -replace '^ID ', ''
if ($id) {
    $target = "$id.amarre"
    $stored = [bool](cmdkey /list:$target | Select-String -SimpleMatch $target)
    # Messages without accents: Windows PowerShell 5.1 reads this file as ANSI.
    if ($stored) { "OK   secret in the Windows Credential Manager" }
    else { "FAIL secret missing from the Windows Credential Manager"; $failed++ }
    cmdkey /delete:$target | Out-Null
}

if (@($lines | Where-Object { $_ -eq "DONE" }).Count -ne 2) { "FAIL one of the two scripts did not reach the DONE line"; $failed++ }
"--- $(@($lines | Where-Object { $_ -like 'OK*' }).Count) OK, $failed FAIL"
exit [int]($failed -gt 0)
