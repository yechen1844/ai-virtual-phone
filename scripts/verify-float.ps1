param(
    [switch]$Android
)

$ErrorActionPreference = "Continue"
$RepoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "[1/2] Checking TypeScript (tsc --noEmit)..." -ForegroundColor Cyan
$tsc = Join-Path $RepoRoot "node_modules\.bin\tsc.cmd"
& $tsc --noEmit -p (Join-Path $RepoRoot "tsconfig.json")
if ($LASTEXITCODE -ne 0) {
    Write-Host "TypeScript check FAILED (exit $LASTEXITCODE)" -ForegroundColor Red
    exit $LASTEXITCODE
}
Write-Host "TypeScript check PASSED." -ForegroundColor Green

if ($Android) {
    Write-Host "[2/2] Checking Android Kotlin compilation (offline)..." -ForegroundColor Cyan
    $gradleBat = "E:\所有文件\gradle-8.7\bin\gradle.bat"
    $androidSdk = "E:\所有文件\android-sdk"
    $shellDir = Join-Path $RepoRoot "android-shell"
    $propsPath = Join-Path $shellDir "gradle.properties"

    if (-not (Test-Path $gradleBat) -or -not (Test-Path $androidSdk)) {
        Write-Host "Gradle or Android SDK not found at expected paths." -ForegroundColor Yellow
        exit 1
    }

    $origProps = Get-Content -LiteralPath $propsPath -Raw
    $addedOverride = $false
    try {
        if ($origProps -notmatch "android\.overridePathCheck\s*=") {
            Add-Content -LiteralPath $propsPath -Value "`nandroid.overridePathCheck=true"
            $addedOverride = $true
        }
        $env:ANDROID_HOME = $androidSdk
        $env:ANDROID_SDK_ROOT = $androidSdk
        & $gradleBat -p $shellDir :app:compileDebugKotlin --no-daemon --offline
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Android Kotlin check FAILED (exit $LASTEXITCODE)" -ForegroundColor Red
            exit $LASTEXITCODE
        }
        Write-Host "Android Kotlin check PASSED." -ForegroundColor Green
    } finally {
        if ($addedOverride) {
            [System.IO.File]::WriteAllText($propsPath, $origProps, [System.Text.UTF8Encoding]::new($false))
        }
    }
}
