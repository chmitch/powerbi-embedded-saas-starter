#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Prepare','Resume','Status')][string]$Phase='Prepare',
    [string]$NamePrefix,
    [string]$SolutionName='pbiembedded',
    [string]$Location='westus3',
    [ValidateSet('F2','F4','F8','F16','F32','F64','F128')][string]$ManagementCapacitySku='F2',
    [string]$AppServiceSku='B1',
    [Parameter(Mandatory)][string]$ConfigurationPath,
    [string]$ServicePrincipalGroupId,
    [switch]$GrantGraphPermissions,
    [switch]$GrantAdminConsent,
    [switch]$PublishAgents,
    [switch]$NonInteractive,
    [string]$AzurePythonPath
)
. "$PSScriptRoot\Common.ps1"
. "$PSScriptRoot\TenantAgent.ps1"
. "$PSScriptRoot\ChatSetup.ps1"
$ConfigurationPath=Assert-ExternalConfigurationPath $ConfigurationPath
if (-not $PSCmdlet.ShouldProcess($ConfigurationPath,"$Phase phased Azure setup; explicit saved checkpoints, manual Read-only sharing, and separately approved agent publication")) { return }
if (@(Get-ChildItem Env: | Where-Object Name -like 'App__*').Count) { throw 'Clear App__ overrides before phased setup.' }
New-Item -ItemType Directory -Path (Split-Path $ConfigurationPath -Parent) -Force | Out-Null
try { $lease=[IO.File]::Open("$ConfigurationPath.chat-setup.lock",'OpenOrCreate','ReadWrite','None') }
catch { throw 'Another setup process owns this configuration. Wait for it to finish; no setup actions were performed.' }
try {
$c=if (Test-Path -LiteralPath $ConfigurationPath) { Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json -AsHashtable } else { @{App=@{};Deployment=@{}} }
if ($Phase -eq 'Status') {
    $state=Get-ChatSetupState $c
    Write-Host "Setup phase: $($state.Phase)"
    if ($state['PhaseStartedAt']) { Write-Host "Current phase started: $($state.PhaseStartedAt)" }
    if ($state['PendingJob']) { Write-Host "Unconfirmed Azure job: $($state.PendingJob.Job). Inspect its journal before retrying." }
    if ($state['LastJobFailure']) {
        Write-Host "Last Azure job failure: $($state.LastJobFailure.Job); $($state.LastJobFailure.ErrorCode)."
        if ($state.LastJobFailure['Stage']) { Write-Host "Failed check: $($state.LastJobFailure.Stage)." }
        if ($state.LastJobFailure['DiagnosticId']) { Write-Host "Azure diagnostic ID: $($state.LastJobFailure.DiagnosticId)." }
    }
    foreach ($key in @('PendingChatSetupOperation','PendingTenantAgentOperation','PendingPlatformAgentOperation')) {
        $pending=$c.Deployment[$key]
        if ($pending) {
            Write-Host "Pending operation: $(if ($pending['Label']) {$pending.Label} else {$key})"
            if ($pending['LastCheckedAt']) { Write-Host "Last check: $($pending.LastCheckedAt); status $($pending.Status); $($pending.ElapsedSeconds)s elapsed; poll $($pending.PollCount)." }
        }
    }
    if ($state.Phase -eq 'AwaitPermissions') { Get-ChatSetupPermissionInstructions $c $ConfigurationPath | Write-Host }
    elseif ($state.Phase -ne 'Complete') { Write-Host 'Setup is incomplete at the displayed phase. Keep the checkpoint and reconcile any pending operation before resuming.' }
    return
}
$python=Get-ChatSetupPython $AzurePythonPath
if ($Phase -eq 'Prepare') {
    if (-not $NamePrefix) { throw 'NamePrefix is required for Prepare.' }
    $names=Get-DeploymentNames -NamePrefix $NamePrefix -SolutionName $SolutionName
    Assert-DeploymentConfiguration $c $names
    if (-not $c.Deployment['ChatSetup']) {
        if ($c.App.Count -or $c.Deployment.Count) { throw 'Phased setup is for a new environment, not an infrastructure redeployment of an existing app. Use a fresh external configuration or the existing-environment runbook.' }
        $c.Deployment=@{}+$names
        $c.Deployment.ChatSetup=@{Version=1;BaseName=$names.BaseName;Phase='Preparing';PublishAgents=[bool]$PublishAgents;Steps=@{}
            Options=@{Location=$Location;ManagementCapacitySku=$ManagementCapacitySku;AppServiceSku=$AppServiceSku;ServicePrincipalGroupId=$ServicePrincipalGroupId}}
        Save-SafeConfiguration $ConfigurationPath $c
    }
    $state=Get-ChatSetupState $c
    foreach ($entry in @{Location=$Location;ManagementCapacitySku=$ManagementCapacitySku;AppServiceSku=$AppServiceSku;ServicePrincipalGroupId=$ServicePrincipalGroupId}.GetEnumerator()) {
        if ($state.Options[$entry.Key] -cne $entry.Value) { throw "Prepare options changed: $($entry.Key). Rerun Prepare with the original options; no resource was relocated or resized." }
    }
    if ($state.Phase -eq 'Complete') { Write-Host 'Setup is already complete; no resources, agents or questions were replayed.'; return }
    foreach ($key in @('PendingChatSetupOperation','PendingTenantAgentOperation','PendingPlatformAgentOperation')) {
        if ($c.Deployment[$key]) { throw "Reconcile $key before resuming setup." }
    }
    if (-not $state.Steps['Application']) {
        Set-ChatSetupPhase $c $ConfigurationPath DeployingApplication
        $deploy=@{NamePrefix=$NamePrefix;SolutionName=$SolutionName;Location=$Location;ManagementCapacitySku=$ManagementCapacitySku
            AppServiceSku=$AppServiceSku;ConfigurationPath=$ConfigurationPath;GrantGraphPermissions=$GrantGraphPermissions;GrantAdminConsent=$GrantAdminConsent}
        if ($ServicePrincipalGroupId) { $deploy.ServicePrincipalGroupId=$ServicePrincipalGroupId }
        & "$PSScriptRoot\Deploy.ps1" @deploy -Confirm:$false
        $c=Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json -AsHashtable
        # Initialize-Local rebuilds Deployment from its Fabric metadata; restore only our checkpoint.
        $c.Deployment.ChatSetup=$state
        Save-ChatSetupStep $c $ConfigurationPath Application
    }
    if (-not $state.Steps['Resources']) {
        Set-ChatSetupPhase $c $ConfigurationPath PreparingChatResources
        & "$PSScriptRoot\Initialize-Analytics.ps1" -ConfigurationPath $ConfigurationPath -ResourcesOnly -GrantGraphPermissions:$GrantGraphPermissions -Confirm:$false
        $c=Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json -AsHashtable
        Initialize-ChatSetupResources $c $ConfigurationPath
        Set-ChatSetupCloudSettings $c
        Save-ChatSetupStep $c $ConfigurationPath Resources
    }
    $state=Get-ChatSetupState $c
    if ($PublishAgents) { $state.PublishAgents=$true }
    $state.Phase='AwaitPermissions'
    Save-ChatSetupStep $c $ConfigurationPath Prepared
} else {
    $state=Get-ChatSetupState $c
    if ($state.Phase -eq 'Complete') { Write-Host 'Setup is already complete; no resources, agents or questions were replayed.'; return }
    if ($PublishAgents) { $state.PublishAgents=$true; Save-SafeConfiguration $ConfigurationPath $c }
}
$account=Invoke-AzJson @('account','show')
if ($account.id -ne $c.App.SubscriptionId -or $account.tenantId -ne $c.App.DirectoryTenantId) {
    throw 'Azure CLI directory/subscription differs from the saved setup environment.'
}
if ($Phase -eq 'Prepare') {
    Get-ChatSetupPermissionInstructions $c $ConfigurationPath | Write-Host
    if ($NonInteractive) { return }
    $choice=Read-Host 'Type VERIFY only after completing the sharing instructions; press Enter to pause'
    if ($choice -cne 'VERIFY') { Write-Host 'Paused. No additional setup actions were performed.'; return }
}
foreach ($key in @('PendingChatSetupOperation','PendingTenantAgentOperation','PendingPlatformAgentOperation')) {
    if ($c.Deployment[$key]) { throw "Reconcile $key before resuming setup." }
}
Resume-ChatSetup $c $ConfigurationPath $python
} finally { $lease.Dispose() }
