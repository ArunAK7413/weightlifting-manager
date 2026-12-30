param(
  [int]$Port = 8765
)

$Root = [System.IO.Path]::GetFullPath((Split-Path -Parent $MyInvocation.MyCommand.Path))
$SharedStateJson = $null

$MimeTypes = @{
  ".html" = "text/html; charset=utf-8"
  ".css"  = "text/css; charset=utf-8"
  ".js"   = "application/javascript; charset=utf-8"
  ".json" = "application/json; charset=utf-8"
  ".svg"  = "image/svg+xml"
  ".png"  = "image/png"
}

function Get-LanIPv4Addresses {
  try {
    $ips = [System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName()) |
      Where-Object {
        $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and
        -not [System.Net.IPAddress]::IsLoopback($_) -and
        $_.ToString() -notlike "169.254.*"
      } |
      ForEach-Object { $_.ToString() } |
      Select-Object -Unique
    return @($ips)
  } catch {
    return @()
  }
}

function Send-HttpResponse {
  param(
    [System.Net.Sockets.NetworkStream]$Stream,
    [int]$StatusCode,
    [string]$StatusText,
    [string]$ContentType,
    [byte[]]$BodyBytes
  )
  $HeaderText = "HTTP/1.1 $StatusCode $StatusText`r`n" +
    "Content-Type: $ContentType`r`n" +
    "Content-Length: $($BodyBytes.Length)`r`n" +
    "Cache-Control: no-cache, no-store, must-revalidate`r`n" +
    "Access-Control-Allow-Origin: *`r`n" +
    "Connection: close`r`n`r`n"
  $HeaderBytes = [System.Text.Encoding]::ASCII.GetBytes($HeaderText)
  $Stream.Write($HeaderBytes, 0, $HeaderBytes.Length)
  if ($BodyBytes.Length -gt 0) {
    $Stream.Write($BodyBytes, 0, $BodyBytes.Length)
  }
  $Stream.Flush()
}

function Read-ExactBytes {
  param(
    [System.IO.Stream]$Stream,
    [int]$Count
  )
  $Buffer = New-Object byte[] $Count
  $Offset = 0
  while ($Offset -lt $Count) {
    $Read = $Stream.Read($Buffer, $Offset, $Count - $Offset)
    if ($Read -le 0) { break }
    $Offset += $Read
  }
  if ($Offset -lt $Count) {
    return $Buffer[0..($Offset - 1)]
  }
  return $Buffer
}

$Listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, $Port)
$Listener.Start()

$LanIps = Get-LanIPv4Addresses
Write-Host "IronBoard Weightlifting Manager running on all network interfaces (port $Port):"
Write-Host "  Laptop (Operator): http://localhost:$Port/"
foreach ($ip in $LanIps) {
  Write-Host "  TV 1 (Scoreboard): http://${ip}:$Port/display.html"
  Write-Host "  TV 2 (Athlete TV): http://${ip}:$Port/athlete-display.html"
}
Write-Host "Press Ctrl+C to stop."

try {
  while ($true) {
    $Client = $Listener.AcceptTcpClient()
    $Client.ReceiveTimeout = 5000
    $Client.SendTimeout = 5000
    $Stream = $Client.GetStream()

    try {
      # Read headers byte-by-byte until \r\n\r\n
      $HeaderMem = New-Object System.IO.MemoryStream
      $Matched = 0
      while ($HeaderMem.Length -lt 65536) {
        $b = $Stream.ReadByte()
        if ($b -lt 0) { break }
        $HeaderMem.WriteByte([byte]$b)
        if (($Matched -eq 0 -and $b -eq 13) -or
            ($Matched -eq 1 -and $b -eq 10) -or
            ($Matched -eq 2 -and $b -eq 13) -or
            ($Matched -eq 3 -and $b -eq 10)) {
          $Matched++
          if ($Matched -eq 4) { break }
        } elseif ($b -eq 13) {
          $Matched = 1
        } else {
          $Matched = 0
        }
      }

      $HeaderRaw = [System.Text.Encoding]::ASCII.GetString($HeaderMem.ToArray())
      $Lines = $HeaderRaw -split "`r`n"
      if ($Lines.Length -eq 0 -or [string]::IsNullOrWhiteSpace($Lines[0])) {
        $Client.Close()
        continue
      }

      $ReqParts = $Lines[0].Split(' ')
      $Method = $ReqParts[0].ToUpperInvariant()
      $RawUrl = if ($ReqParts.Length -ge 2) { $ReqParts[1] } else { "/" }
      $PathOnly = ($RawUrl -split '\?')[0]

      $ContentLength = 0
      for ($i = 1; $i -lt $Lines.Length; $i++) {
        if ($Lines[$i] -match '^\s*Content-Length\s*:\s*(\d+)') {
          $ContentLength = [int]$Matches[1]
        }
      }

      # API: Ping
      if ($PathOnly -eq "/api/ping") {
        $CurrentIps = Get-LanIPv4Addresses
        $JsonObj = @{ lanSync = $true; port = $Port; lanIps = $CurrentIps } | ConvertTo-Json -Compress
        Send-HttpResponse $Stream 200 "OK" "application/json; charset=utf-8" ([System.Text.Encoding]::UTF8.GetBytes($JsonObj))
        continue
      }

      # API: Shared State
      if ($PathOnly -eq "/api/state") {
        if ($Method -eq "GET") {
          $OutJson = if ($null -ne $SharedStateJson) { $SharedStateJson } else { "null" }
          Send-HttpResponse $Stream 200 "OK" "application/json; charset=utf-8" ([System.Text.Encoding]::UTF8.GetBytes($OutJson))
          continue
        }
        if ($Method -eq "POST") {
          if ($ContentLength -gt 0) {
            $BodyBytes = Read-ExactBytes $Stream $ContentLength
            $SharedStateJson = [System.Text.Encoding]::UTF8.GetString($BodyBytes)
          }
          $OkBytes = [System.Text.Encoding]::UTF8.GetBytes('{"ok":true}')
          Send-HttpResponse $Stream 200 "OK" "application/json; charset=utf-8" $OkBytes
          continue
        }
        if ($Method -eq "OPTIONS") {
          Send-HttpResponse $Stream 204 "No Content" "text/plain" ([byte[]]@())
          continue
        }
      }

      # Static file serving
      $RelPath = $PathOnly.TrimStart('/')
      if ([string]::IsNullOrWhiteSpace($RelPath)) { $RelPath = "index.html" }
      $RelPath = $RelPath.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
      $FullPath = [System.IO.Path]::GetFullPath((Join-Path $Root $RelPath))

      if (-not $FullPath.StartsWith($Root) -or -not (Test-Path $FullPath -PathType Leaf)) {
        $NotFound = [System.Text.Encoding]::UTF8.GetBytes("Not Found")
        Send-HttpResponse $Stream 404 "Not Found" "text/plain; charset=utf-8" $NotFound
        continue
      }

      $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
      $ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { "application/octet-stream" }
      $FileBytes = [System.IO.File]::ReadAllBytes($FullPath)
      Send-HttpResponse $Stream 200 "OK" $ContentType $FileBytes
    } catch {
      try {
        $ErrBytes = [System.Text.Encoding]::UTF8.GetBytes("Server Error")
        Send-HttpResponse $Stream 500 "Internal Server Error" "text/plain" $ErrBytes
      } catch {}
    } finally {
      $Client.Close()
    }
  }
} finally {
  $Listener.Stop()
}
