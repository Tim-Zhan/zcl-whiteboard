# ══════════════════════════════════════════════════════════════════════════════
# 1.4.91 离线 OCR 引擎（Windows.Media.Ocr，WinRT，纯本地 —— 不联网、不下模型）
#
# 为什么用系统引擎而不是塞 PaddleOCR / tesseract：
#   · 体积：PaddleOCR 中文三件套（det+rec+字典+onnx 运行时）十几 MB，tesseract 的
#     中文 traineddata 也要 20MB+；系统引擎 0 字节，跟着 Windows 语言包走。
#   · 中文印刷体质量：就是系统「照片」应用里那个识别，简体语言包（zh-Hans-CN）在
#     中文 Windows 上是预装的；实测 1000px 级截图整条链路 650~750ms（含 PowerShell
#     冷启动 ~340ms，引擎本身 240~340ms）。
#   · 离线：整个调用链只碰本地文件，没有任何网络请求。
#
# 这个脚本只做"读图 → 出 JSON"，不做排版/拼接决定 —— 拼接规则（中英之间要不要
# 空格、行要不要合并）属于产品判断，放在渲染进程 ocrJoinWords() 里。
#
# 参数：
#   -Img  <path>   要识别的图片（PNG/JPG/BMP，绝对路径）
#   -Out  <path>   结果 JSON 输出文件（UTF-8 无 BOM）。不传则打到 stdout
#   -Lang <tag>    可选，如 zh-Hans-CN / en-US；不传走用户配置语言
#   -Langs 1       只列可用语言（诊断/设置页用），不读图
#
# 输出：
#   {ok,engine,lang,ms,w,h,lines:[{t,words:[{t,x,y,w,h}]}],langs:[{tag,name}]}
#   {ok:false,error,langs:[...]}
#
# ⚠ 两个 PowerShell 5.1 的坑（都踩过）：
#   ① stdout 受控制台代码页影响（GBK 会把中文打成乱码）→ 主进程一律走 -Out 文件读 UTF-8。
#   ② 函数调用不能带空括号：`@(LangList())` 是语法错误，必须写 `@(LangList)`。
# ══════════════════════════════════════════════════════════════════════════════
param(
  [string]$Img = "",
  [string]$Out = "",
  [string]$Lang = "",
  [int]$Langs = 0
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq "IAsyncOperation``1"
})[0]
function Await($op, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    $task.Result
}

$lgl = @()
try {
    foreach ($l in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
        $lgl += [pscustomobject]@{ tag = $l.LanguageTag; name = $l.DisplayName }
    }
} catch { }

function Emit($obj, [int]$code) {
    $json = $obj | ConvertTo-Json -Depth 8 -Compress
    if ($Out -ne "") {
        [System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))
    } else {
        [Console]::Out.Write($json)
    }
    exit $code
}

$t0 = Get-Date
try {
    if ($Langs -eq 1) {
        Emit ([pscustomobject]@{ ok = $true; engine = "windows.media.ocr"; langs = $lgl }) 0
    }
    if ($Img -eq "" -or -not (Test-Path -LiteralPath $Img)) {
        Emit ([pscustomobject]@{ ok = $false; error = "image-not-found"; langs = $lgl }) 0
    }

    $eng = $null
    if ($Lang -ne "") {
        try {
            $l = New-Object Windows.Globalization.Language($Lang)
            $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($l)
        } catch { $eng = $null }
    }
    if ($eng -eq $null) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
    if ($eng -eq $null) {
        Emit ([pscustomobject]@{ ok = $false; error = "no-engine"; langs = $lgl }) 0
    }

    $path = (Resolve-Path -LiteralPath $Img).Path
    $sf = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
    $stream = Await ($sf.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $iw = $bmp.PixelWidth
    $ih = $bmp.PixelHeight
    if ($iw -lt 40 -or $ih -lt 40) {
        $stream.Dispose()
        Emit ([pscustomobject]@{ ok = $false; error = "image-too-small"; w = $iw; h = $ih; langs = $lgl }) 0
    }
    $res = Await ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])

    $lines = @()
    foreach ($ln in $res.Lines) {
        $ws = @()
        foreach ($wd in $ln.Words) {
            $r = $wd.BoundingRect
            $ws += [pscustomobject]@{
                t = $wd.Text; x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height
            }
        }
        $lines += [pscustomobject]@{ t = $ln.Text; words = $ws }
    }
    $ms = [int]((Get-Date) - $t0).TotalMilliseconds
    $tag = ""
    try { $tag = $eng.RecognizerLanguage.LanguageTag } catch { $tag = "" }
    $stream.Dispose()
    Emit ([pscustomobject]@{
        ok = $true; engine = "windows.media.ocr"; lang = $tag; ms = $ms
        w = $iw; h = $ih; lines = $lines; langs = $lgl
    }) 0
} catch {
    Emit ([pscustomobject]@{ ok = $false; error = [string]$_.Exception.Message; langs = $lgl }) 1
}
