# Adds a Windows Defender Firewall inbound rule allowing TCP port 8000 for ESP32 -> FastAPI traffic.
# Run this script in an elevated (Administrator) PowerShell window:
#   powershell -ExecutionPolicy Bypass -File .\scripts\open_firewall.ps1

$ruleName = "ARAN FastAPI Server (TCP 8000)"
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)

if (-not $isAdmin) {
  Write-Error "Run this script from an Administrator PowerShell window."
  exit 1
}

if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
  Write-Host "Firewall rule '$ruleName' already exists."
} else {
  New-NetFirewallRule `
    -DisplayName $ruleName `
    -Direction Inbound `
    -Protocol TCP `
    -LocalPort 8000 `
    -Action Allow `
    -Profile Private,Domain | Out-Null
  Write-Host "Created inbound firewall rule '$ruleName' for TCP port 8000."
}
