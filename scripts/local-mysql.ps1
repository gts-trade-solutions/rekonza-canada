# This copy's own MySQL, separate from the main MySQL service that Rekonza uses.
#
#   powershell -File scripts/local-mysql.ps1 start    start it (port 3311, this PC only)
#   powershell -File scripts/local-mysql.ps1 stop     stop it cleanly
#   powershell -File scripts/local-mysql.ps1 status   is it running?
#
# The data lives in .local/mysql, which git ignores. --no-defaults keeps it
# from reading the main server's my.ini, so the two never share settings or data.

param([ValidateSet('start', 'stop', 'status')][string]$Action = 'status')

$root = Split-Path -Parent $PSScriptRoot
$bin = 'C:\Program Files\MySQL\MySQL Server 8.0\bin'
$data = Join-Path $root '.local\mysql'
$log = Join-Path $root '.local\mysql.log'
$port = 3311

function Test-Up { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

switch ($Action) {
  'start' {
    if (Test-Up) { "MySQL for this copy is already running on port $port."; break }
    if (-not (Test-Path $data)) { throw "No data folder at $data. Initialise it first (see README-US-GAAP.md)." }
    Start-Process -FilePath (Join-Path $bin 'mysqld.exe') -WindowStyle Hidden -ArgumentList @(
      '--no-defaults', "--basedir=`"$(Split-Path $bin)`"", "--datadir=`"$data`"", "--port=$port",
      '--bind-address=127.0.0.1', '--mysqlx=OFF', "--log-error=`"$log`"", '--max-allowed-packet=64M'
    ) | Out-Null
    for ($i = 0; $i -lt 30 -and -not (Test-Up); $i++) { Start-Sleep -Seconds 1 }
    if (Test-Up) { "MySQL for this copy started on port $port." } else { throw "MySQL did not start; see $log" }
  }
  'stop' {
    if (-not (Test-Up)) { "MySQL for this copy is not running."; break }
    & (Join-Path $bin 'mysqladmin.exe') --no-defaults -h 127.0.0.1 -P $port -u root shutdown
    "MySQL for this copy stopped."
  }
  'status' { if (Test-Up) { "Running on port $port." } else { "Not running." } }
}
