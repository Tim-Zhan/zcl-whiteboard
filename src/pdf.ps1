# ═══════════════════════════════════════════════════════════════════════════
# 1.4.92 PDF 栅格化 —— 走系统 Windows.Data.Pdf（和 Edge / 官方白板同一套栅格器）
#
#   为什么要换：pdf.js 是纯 JS 解析 + Canvas2D 合成，复杂矢量页（大量路径/渐变/字体）
#   在它这里是"逐条指令喂给 Canvas"，而 Windows.Data.Pdf 是 Direct2D 后端、系统级
#   字体回退与图像重采样。同一页实测差距主要在"细线是否连续"和"字体是否用了对的字重"。
#   代价：拿不到 pdf.js 的文字层（可选文本/搜索），所以导入后是位图 —— 与"插入图片"一致。
#
#   参数（只用文件传，绝不走 stdout：PowerShell 的 stdout 受控制台代码页影响，
#   GBK 读 UTF-8 会把中文路径打成乱码）：
#     -Pdf   源 PDF 路径
#     -Out   输出 JSON 路径（结果写这里，按 UTF-8 读）
#     -Dir   PNG 输出目录
#     -Pages "1,3,5"（1 基，逗号分隔）
#     -Dpi   目标 DPI（96 = 原始点尺寸）
#     -MaxW  像素宽度上限
#     -Info  只读元信息（页数 + 每页尺寸），不渲染
#
#   ⚠ PS 5.1 的三个坑（都是踩出来的）：
#     ① WinRT 类型必须用 `[类型, 命名空间, ContentType=WindowsRuntime]` 显式触发加载，
#        否则 TypeNotFound —— 父会话里加载过不代表子进程里有；
#     ② `IAsyncOperation<T>` 的 AsTask 必须反射 MakeGenericMethod，不能直接调用；
#     ③ `IAsyncAction`（RenderToStreamAsync）走非泛型 AsTask，别混用。
# ═══════════════════════════════════════════════════════════════════════════
param(
  [Parameter(Mandatory=$true)][string]$Pdf,
  [string]$Out = "",
  [string]$Dir = "",
  [string]$Pages = "1",
  [int]$Dpi = 150,
  [int]$MaxW = 1600,
  [switch]$Info
)

$ErrorActionPreference = "Stop"
$sw = [Diagnostics.Stopwatch]::StartNew()

function Write-Json($obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  if ($Out -and $Out.Length -gt 0) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Out, $json, $enc)
  }
  $json
}
function Fail($msg) {
  Write-Json @{ ok = $false; error = [string]$msg; engine = "windows.data.pdf"; ms = $sw.ElapsedMilliseconds } | Out-Null
  exit 1
}

try {
  if (-not (Test-Path -LiteralPath $Pdf)) { Fail "pdf-missing" }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

  # ① 触发 WinRT 类型加载（缺这三行就是 TypeNotFound）
  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

  # ② IAsyncOperation<T> → Task<T>（反射取泛型重载）
  $asTaskG = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation``1"
    })[0]
  if (-not $asTaskG) { Fail "no-astask" }
  function AwaitOp($op, $t) {
    $task = $asTaskG.MakeGenericMethod($t).Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    if ($task.IsFaulted) { throw $task.Exception.GetBaseException() }
    $task.Result
  }
  # ③ IAsyncAction（RenderToStreamAsync）→ Task：同样必须反射取重载。
  #    直接写 `[Extensions]::AsTask($act)` 在 PS 5.1 里会报"找不到参数计数为 1 的重载" ——
  #    因为 WinRT 返回的对象在 PS 里是 System.Object，重载解析选不出来。
  $asTaskA = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq "IAsyncAction"
    })[0]
  if (-not $asTaskA) { Fail "no-astask-action" }
  function AwaitAct($act) {
    $task = $asTaskA.Invoke($null, @($act))
    $task.Wait(-1) | Out-Null
    if ($task.IsFaulted) { throw $task.Exception.GetBaseException() }
  }

  $file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Pdf)) ([Windows.Storage.StorageFile])
  $doc  = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $n = [int]$doc.PageCount
  if ($n -le 0) { Fail "pdf-empty" }

  # 每页的点尺寸（DIP）：给渲染层算缩放比用，避免"先渲染再猜比例"
  $sizes = @()
  for ($i = 0; $i -lt $n; $i++) {
    $p = $doc.GetPage($i)
    $sizes += @{ no = ($i + 1); w = [double]$p.Size.Width; h = [double]$p.Size.Height }
    $p.Dispose()
  }

  if ($Info) {
    Write-Json @{ ok = $true; engine = "windows.data.pdf"; pageCount = $n; pages = $sizes; ms = $sw.ElapsedMilliseconds } | Out-Null
    exit 0
  }

  if (-not $Dir -or $Dir.Length -eq 0) { Fail "no-outdir" }
  if (-not (Test-Path -LiteralPath $Dir)) { New-Item -ItemType Directory -Path $Dir -Force | Out-Null }

  $want = @()
  foreach ($s in ($Pages -split ",")) {
    $v = 0
    if ([int]::TryParse($s.Trim(), [ref]$v)) {
      if ($v -ge 1 -and $v -le $n) { $want += $v }
    }
  }
  if ($want.Count -eq 0) { Fail "no-pages" }

  $made = @()
  foreach ($no in $want) {
    $page = $doc.GetPage($no - 1)
    $pw = [double]$page.Size.Width
    $ph = [double]$page.Size.Height
    $w = [int][Math]::Round($pw * $Dpi / 96.0)
    if ($w -gt $MaxW) { $w = $MaxW }
    if ($w -lt 1) { $w = 1 }
    $h = [int][Math]::Round($w * $ph / $pw)
    if ($h -lt 1) { $h = 1 }

    $opt = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $opt.DestinationWidth = [uint32]$w
    $opt.DestinationHeight = [uint32]$h

    $ras = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    AwaitAct ($page.RenderToStreamAsync($ras, $opt))
    $ras.Seek(0) | Out-Null

    $path = Join-Path $Dir ("p" + $no + ".png")
    $inS = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($ras)
    $fs = [System.IO.File]::Create($path)
    $inS.CopyTo($fs)
    $fs.Dispose(); $inS.Dispose(); $ras.Dispose()
    $page.Dispose()

    $made += @{ no = $no; w = $w; h = $h; path = $path; bytes = (Get-Item -LiteralPath $path).Length }
  }

  Write-Json @{ ok = $true; engine = "windows.data.pdf"; pageCount = $n; pages = $made; ms = $sw.ElapsedMilliseconds } | Out-Null
  exit 0
} catch {
  Fail ("exception: " + $_.Exception.GetBaseException().Message)
}
