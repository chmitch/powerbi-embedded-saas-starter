#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess,DefaultParameterSetName='Configure')]
param(
    [Parameter(Mandatory)][string]$ConfigurationPath,
    [Parameter(ParameterSetName='Verify')][switch]$VerifyOnly,
    [Parameter(ParameterSetName='Configure')][switch]$Publish,
    [Parameter(ParameterSetName='Configure')][switch]$IsolationVerified
)
& "$PSScriptRoot\Initialize-TenantAgent.ps1" @PSBoundParameters -Scope Platform
