#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess,DefaultParameterSetName='Configure')]
param(
    [Parameter(Mandatory)][string]$ConfigurationPath,
    [Parameter(ParameterSetName='Verify')][switch]$VerifyOnly,
    [Parameter(ParameterSetName='Configure')][switch]$Publish,
    [Parameter(ParameterSetName='Configure')][switch]$IsolationVerified
)
. "$PSScriptRoot\Common.ps1"
. "$PSScriptRoot\TenantAgent.ps1"
$ConfigurationPath=Assert-ExternalConfigurationPath $ConfigurationPath
$action=if ($VerifyOnly) { 'Read and verify the published shared agent Preview runtime, source, selection and guidance (no writes)' } else { 'Create/reuse the shared tenant metadata agent, require Preview runtime, and configure its staging source and guidance' }
if ($Publish) { $action+=' and publish it for every tenant' }
if (-not $PSCmdlet.ShouldProcess($ConfigurationPath,$action)) { return }
if (-not $VerifyOnly -and -not $IsolationVerified) {
    throw 'Verify every existing tenant principal with the analytics verification runbook, then explicitly attest with -IsolationVerified. This script never reads tenant secrets or grants access.'
}
if (@(Get-ChildItem Env: | Where-Object Name -like 'App__*').Count) { throw 'Clear App__ overrides before agent setup.' }
$configuration=Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json -AsHashtable
$names=Get-DeploymentNames -NamePrefix $configuration.Deployment.NamePrefix -SolutionName $configuration.Deployment.SolutionName
Assert-DeploymentConfiguration $configuration $names
$app=$configuration.App
foreach ($key in @('DirectoryTenantId','SubscriptionId','ManagementWorkspaceId','ManagementCapacityId','AgentWorkspaceId',
    'AnalyticsReaderGroupId','AnalyticsReaderGroupName','AnalyticsEndpointId','AnalyticsSqlServer','AnalyticsSqlDatabase')) {
    if (-not $app[$key]) { throw "Complete and verify analytics setup before agent setup: missing $key." }
}
foreach ($key in @('DirectoryTenantId','SubscriptionId','ManagementWorkspaceId','ManagementCapacityId','AgentWorkspaceId','AnalyticsEndpointId')) {
    $app[$key]=[Guid]::Parse($app[$key]).ToString()
}
$databaseId=[Guid]::Parse($configuration.Deployment['ManagementDatabaseId']).ToString()
if ($app.AgentWorkspaceId -eq $app.ManagementWorkspaceId -or $databaseId -eq $app.AnalyticsEndpointId) {
    throw 'Agent workspace and logical database pins must remain distinct from management workspace and analytics endpoint.'
}
$account=Invoke-AzJson @('account','show')
if ($account.id -ne $app.SubscriptionId -or $account.tenantId -ne $app.DirectoryTenantId) { throw 'Azure CLI directory/subscription differs from the pinned environment.' }
foreach ($workspaceId in @($app.ManagementWorkspaceId,$app.AgentWorkspaceId)) {
    $workspace=Invoke-Fabric "/workspaces/$workspaceId"
    if ($workspace.capacityId -ne $app.ManagementCapacityId) { throw 'Workspace capacity differs from the approved management capacity.' }
}
$database=Invoke-Fabric "/workspaces/$($app.ManagementWorkspaceId)/items/$databaseId"
if ($database.type -ne 'SQLDatabase' -or $database.displayName -cne $names.SqlDatabaseName) { throw 'Pinned source is not the expected logical SQLDatabase item.' }
$package=Join-Path $script:RepositoryRoot 'samples\tenant-metadata-agent'
$schema=Get-Content -LiteralPath (Join-Path $package 'source-schema.json') -Raw | ConvertFrom-Json -AsHashtable
$instructions=(Get-Content -LiteralPath (Join-Path $package 'instructions.txt') -Raw).Trim()
$examples=@(Get-Content -LiteralPath (Join-Path $package 'examples.json') -Raw | ConvertFrom-Json)
if (-not $VerifyOnly -and $configuration.Deployment['PendingTenantAgentOperation']) {
    throw 'Reconcile PendingTenantAgentOperation before another agent write; uncertain writes are never replayed.'
}
$agentId=$app['TenantDataAgentId']
if (-not $agentId) {
    if ($VerifyOnly) { throw 'TenantDataAgentId is not configured; no shared agent was verified.' }
    $displayName="$($names.BaseName)-metadata"
    $existing=@(Get-AgentCollection "/workspaces/$($app.AgentWorkspaceId)/items" | Where-Object displayName -CEQ $displayName)
    if ($existing.Count) { throw 'An unpinned matching agent item exists. Reconcile and pin it explicitly; no item was adopted or duplicated.' }
    $created=Invoke-AgentWrite $configuration $ConfigurationPath "/workspaces/$($app.AgentWorkspaceId)/dataAgents" POST @{
        displayName=$displayName; description="Shared tenant metadata agent for $($names.BaseName); principal-isolated analytics only."
    }
    $agentId=[Guid]::Parse($created.id).ToString()
    $app.TenantDataAgentId=$agentId
    Save-SafeConfiguration $ConfigurationPath $configuration
}
$agentId=[Guid]::Parse($agentId).ToString()
$base="/workspaces/$($app.AgentWorkspaceId)/dataAgents/$agentId"
$agent=Invoke-Fabric $base
if ($agent.id -ne $agentId -or $agent.type -ne 'DataAgent') { throw 'Pinned shared agent could not be verified; it was not replaced.' }
if ($VerifyOnly) {
    Assert-AgentRuntime $base
    $sources=@(Get-AgentCollection "$base/datasources")
    if ($sources.Count -ne 1) { throw 'Published agent must have exactly one approved SQLDatabase source.' }
    Assert-AgentSource $sources[0] $configuration
    Assert-AgentSelection @(Get-AgentTree "$base/datasources/$($sources[0].id)") $schema -RequireSelected
    Assert-AgentGuidance $base $sources[0] $instructions $examples
    Write-Host 'Published shared agent Preview runtime, source, available selection and reviewed guidance verified. This is not a tenant-principal execution or isolation test.'
    return
}
Assert-AgentRuntime "$base/staging"
$sources=@(Get-AgentCollection "$base/staging/datasources")
if ($sources.Count -gt 1) { throw 'Multiple staged sources exist. Reconcile explicitly; no source was removed.' }
if (-not $sources.Count) {
    $null=Invoke-AgentWrite $configuration $ConfigurationPath "$base/staging/datasources" POST @{
        type='FabricItem'; itemReference=@{referenceType='ById';itemId=$databaseId;workspaceId=$app.ManagementWorkspaceId}
    }
    $sources=@(Get-AgentCollection "$base/staging/datasources")
}
if ($sources.Count -ne 1) { throw 'Expected one staged source after creation; inspect the existing operation/source before retrying.' }
$source=$sources[0]
Assert-AgentSource $source $configuration
$sourcePath="$base/staging/datasources/$($source.id)"
$tree=@(Get-AgentTree $sourcePath)
Assert-AgentSelection $tree $schema
foreach ($node in @($tree | Where-Object { $_.Element.type -eq 'View' -and $_.Path -clike '/Schemas/analytics/Views/*' })) {
    if ($schema.ContainsKey($node.Element.displayName)) {
        $null=Invoke-AgentWrite $configuration $ConfigurationPath "$sourcePath/elements?id=$([Uri]::EscapeDataString($node.Element.id))" PATCH @{isSelected=$true}
    }
}
Assert-AgentSelection @(Get-AgentTree $sourcePath) $schema -RequireSelected
$null=Invoke-AgentWrite $configuration $ConfigurationPath "$base/staging/settings" PATCH @{aiInstructions=$instructions}
$null=Invoke-AgentWrite $configuration $ConfigurationPath $sourcePath PATCH @{instructions=$instructions}
$fewshots=@(Get-AgentCollection "$sourcePath/fewshots")
foreach ($existing in $fewshots) {
    if (@($examples | Where-Object question -CEQ $existing.question).Count -ne 1) {
        throw 'Staged examples contain unreviewed content; reconcile explicitly before publication.'
    }
}
foreach ($example in $examples) {
    $match=@($fewshots | Where-Object question -CEQ $example.question)
    if ($match.Count -gt 1) { throw 'Duplicate staged example questions require explicit reconciliation.' }
    if (-not $match.Count) {
        $null=Invoke-AgentWrite $configuration $ConfigurationPath "$sourcePath/fewshots" POST $example
    } elseif ($match[0].query -cne $example.query) {
        $null=Invoke-AgentWrite $configuration $ConfigurationPath "$sourcePath/fewshots/$($match[0].id)" PATCH $example
    }
}
$source=Invoke-Fabric $sourcePath
Assert-AgentGuidance "$base/staging" $source $instructions $examples
Assert-AgentRuntime "$base/staging"
if ($Publish) {
    $null=Invoke-AgentWrite $configuration $ConfigurationPath "$base/staging/publish" POST @{
        publishedDescription='Tenant-scoped application metadata and usage, queried as the calling tenant principal.'
    }
    & "$PSCommandPath" -ConfigurationPath $ConfigurationPath -VerifyOnly -Confirm:$false
} else { Write-Host 'Staging configured; NOT published. Review it and rerun with -IsolationVerified -Publish for explicit publication.' }
Write-Host 'TenantDataAgentId is pinned locally. Cloud app settings and application code are NOT deployed by this script. Verify real tenant-principal answers before enabling chat.'
