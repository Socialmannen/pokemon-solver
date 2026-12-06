$Directory = $env:CHAMPIONS_OCR_FRAMES
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Length -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1

function Await($operation, [Type]$resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    [void]$task.GetAwaiter().GetResult()
    return $task.Result
}

$english = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Where-Object LanguageTag -like 'en-*' | Select-Object -First 1
if ($english) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($english)
} else {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (!$engine) { throw 'Windows OCR is unavailable.' }
[Console]::WriteLine((@{ language = $engine.RecognizerLanguage.LanguageTag } | ConvertTo-Json -Compress))
foreach ($image in Get-ChildItem -LiteralPath $Directory -Filter 'frame-*.png' | Sort-Object Name) {
    $memory = New-Object IO.MemoryStream(,[IO.File]::ReadAllBytes($image.FullName))
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
    try {
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        try {
            $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
            $lines = @($result.Lines | ForEach-Object { $_.Text })
            $row = @{ frame = $image.BaseName; lines = $lines }
            if ($env:CHAMPIONS_OCR_WORD_BOXES -eq '1') {
                $row.words = @($result.Lines | ForEach-Object {
                    $_.Words | ForEach-Object {
                        $box = $_.BoundingRect
                        @{ text = $_.Text; x = $box.X; y = $box.Y; width = $box.Width; height = $box.Height }
                    }
                })
            }
            [Console]::WriteLine(($row | ConvertTo-Json -Depth 4 -Compress))
        } finally { $bitmap.Dispose() }
    } finally { $stream.Dispose() }
}
