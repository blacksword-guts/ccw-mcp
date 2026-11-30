# Builds CcwBridge.exe (x86, .NET Framework 4.x) against the locally installed CCW Automation Interface.
param([string]$CcwDir = "C:\Program Files (x86)\Rockwell Automation\CCW")
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
$ai = Join-Path $CcwDir "AutomationInterface"
$wpf = "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\WPF"  # UI Automation: ccw_build reads CCW's Output window
$refs = @(
  "$ai\RA.CCW.AutomationInterface.dll",
  "$ai\RA.CCW.AutomationInterface.Types.dll",
  "$ai\RA.CCW.AutomationInterface.Micro800.Types.dll",
  "$ai\RA.CCW.AutomationInterface.GraphicTerminal.Types.dll",
  "$wpf\UIAutomationClient.dll", "$wpf\UIAutomationTypes.dll", "$wpf\WindowsBase.dll",
  "System.Web.Extensions.dll", "Microsoft.CSharp.dll", "System.Core.dll", "System.Drawing.dll", "System.Xml.Linq.dll", "System.Xml.dll"
) | ForEach-Object { "/r:$_" }
& $csc /nologo /platform:x86 /optimize+ /out:"$here\CcwBridge.exe" @refs "$here\CcwBridge.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed" }
# CCW's mixed-mode assemblies need useLegacyV2RuntimeActivationPolicy + its binding redirects.
Copy-Item (Join-Path $CcwDir "CCW.Shell.exe.config") "$here\CcwBridge.exe.config" -Force
Write-Host "Built $here\CcwBridge.exe"
