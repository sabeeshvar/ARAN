# Prints active IPv4 addresses on this Windows laptop for ESP32 SERVER_URL setup.
$addrs = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object {
    $_.IPAddress -notlike '127.*' -and
    $_.IPAddress -notlike '169.254.*' -and
    $_.PrefixOrigin -ne 'WellKnown'
  } |
  Select-Object InterfaceAlias, IPAddress

if (-not $addrs) {
  Write-Host "No active IPv4 network adapters found."
  exit 1
}

$addrs | Format-Table -AutoSize
$primary = ($addrs | Select-Object -First 1).IPAddress
Write-Host "Use SERVER_URL in firmware/ARAN_ESP32/secrets.h:"
Write-Host "  http://$($primary):8000"
