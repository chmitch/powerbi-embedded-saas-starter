function Get-ChatSetupState {
    param([hashtable]$Configuration)
    if (-not $Configuration.Deployment['ChatSetup']) { throw 'No phased setup checkpoint exists. Start a new environment with Setup.ps1 -Phase Prepare.' }
    $state=$Configuration.Deployment.ChatSetup
    if ($state.Version -ne 1 -or $state.BaseName -cne $Configuration.Deployment.BaseName) { throw 'The setup checkpoint belongs to a different namespace or version.' }
    return $state
}

function Save-ChatSetupStep {
    param([hashtable]$Configuration,[string]$ConfigurationPath,[string]$Step)
    $state=Get-ChatSetupState $Configuration
    $state.Steps[$Step]=[DateTime]::UtcNow.ToString('o')
    Save-SafeConfiguration $ConfigurationPath $Configuration
}

function Set-ChatSetupPhase {
    param([hashtable]$Configuration,[string]$ConfigurationPath,[string]$Phase)
    $state=Get-ChatSetupState $Configuration
    $state.Phase=$Phase
    $state.PhaseStartedAt=[DateTime]::UtcNow.ToString('o')
    Save-SafeConfiguration $ConfigurationPath $Configuration
    Write-Host "[Chat setup] $Phase"
}

function Invoke-ChatSetupWrite {
    param([hashtable]$Configuration,[string]$ConfigurationPath,
        [ValidateSet('Graph','Fabric')][string]$Service,[string]$Path,$Body)
    if ($Configuration.Deployment['PendingChatSetupOperation']) {
        throw 'Reconcile PendingChatSetupOperation and pin any confirmed resource before resuming; uncertain writes are never replayed.'
    }
    $Configuration.Deployment.PendingChatSetupOperation=@{Service=$Service;Path=$Path;StartedAt=[DateTime]::UtcNow.ToString('o');OperationId=''}
    Save-SafeConfiguration $ConfigurationPath $Configuration
    $hostName=if ($Service -eq 'Graph') { 'graph.microsoft.com' } else { 'api.fabric.microsoft.com' }
    $resource="https://$hostName"
    $version=if ($Service -eq 'Graph') { 'v1.0' } else { 'v1' }
    $headers=@{}; $status=0
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $label=Get-SetupOperationLabel $Path
    Write-Host "[Setup operation] $label started."
    try {
        $result=Invoke-RestMethod -Uri "$resource/$version$Path" -Method POST `
            -Headers @{Authorization="Bearer $(Get-ServiceToken $resource)"} -ContentType 'application/json' `
            -Body ($Body | ConvertTo-Json -Depth 30 -Compress) -MaximumRedirection 0 -TimeoutSec 60 `
            -ResponseHeadersVariable headers -StatusCodeVariable status
    } catch { throw 'Setup write outcome is uncertain. Inspect PendingChatSetupOperation and the service before resuming; no write was replayed.' }
    if ($status -eq 202) {
        if ($Service -ne 'Fabric') { throw 'Unexpected asynchronous Graph response; reconcile the pending operation.' }
        $operation=[Guid]::Parse([string](@($headers['x-ms-operation-id'])[0])).ToString()
        $Configuration.Deployment.PendingChatSetupOperation.OperationId=$operation
        Save-SafeConfiguration $ConfigurationPath $Configuration
        $complete=$false
        for ($i=0; $i -lt 60; $i++) {
            $state=Invoke-Fabric "/operations/$operation"
            Write-SetupOperationHeartbeat $Configuration $ConfigurationPath $Configuration.Deployment.PendingChatSetupOperation $state.status $timer ($i+1) $label
            if ($state.status -eq 'Succeeded') { $complete=$true; break }
            if ($state.status -in @('Failed','Cancelled')) { throw 'Setup operation failed; reconcile the pending journal before resuming.' }
            Start-Sleep -Seconds 5
        }
        if (-not $complete) { throw 'Setup operation is still unconfirmed; inspect its recorded operation ID, not a new request.' }
        Write-SetupOperationHeartbeat $Configuration $ConfigurationPath $Configuration.Deployment.PendingChatSetupOperation FetchingResult $timer ($i+1) $label
        $result=Invoke-Fabric "/operations/$operation/result"
    } elseif ($status -notin @(200,201,204)) { throw 'Setup write completion was not confirmed; reconcile the pending journal.' }
    # Keep successful creates journaled until the caller has durably saved their IDs.
    Write-Host "[Setup operation] $label confirmed in $([Math]::Round($timer.Elapsed.TotalSeconds,1))s."
    return $result
}

function Complete-ChatSetupWrite {
    param([hashtable]$Configuration,[string]$ConfigurationPath)
    $Configuration.Deployment.Remove('PendingChatSetupOperation')
    Save-SafeConfiguration $ConfigurationPath $Configuration
}

function Initialize-ChatSetupResources {
    param([hashtable]$Configuration,[string]$ConfigurationPath)
    $c=$Configuration; $a=$c.App; $d=$c.Deployment
    $base=$d.BaseName
    $operator=Invoke-AzJson @('ad','signed-in-user','show')
    $operatorId=[Guid]::Parse($operator.id).ToString()
    $identity=Invoke-AzJson @('identity','show','--resource-group',$a.ResourceGroup,'--name',$d.ProvisioningIdentityName)
    $provisionerId=[Guid]::Parse($identity.principalId).ToString()
    if (-not $d['PlatformAgentApplicationObjectId']) {
        $name="$base-platform-agent"
        $matches=Invoke-Graph "/applications?`$filter=displayName eq '$name'&`$select=id"
        if (@($matches.value).Count) { throw 'An unpinned platform application exists. Reconcile it explicitly; no application was adopted.' }
        $app=Invoke-ChatSetupWrite $c $ConfigurationPath Graph '/applications' @{
            displayName=$name;signInAudience='AzureADMyOrg'
            'owners@odata.bind'=@("https://graph.microsoft.com/v1.0/directoryObjects/$operatorId","https://graph.microsoft.com/v1.0/directoryObjects/$provisionerId")
        }
        $d.PlatformAgentApplicationObjectId=[Guid]::Parse($app.id).ToString()
        $a.PlatformAgentClientId=[Guid]::Parse($app.appId).ToString()
        Complete-ChatSetupWrite $c $ConfigurationPath
    }
    $app=Invoke-Graph "/applications/$($d.PlatformAgentApplicationObjectId)?`$select=id,appId"
    if ($app.appId -ne $a.PlatformAgentClientId) { throw 'Platform application/client pins changed.' }
    $null=Invoke-Graph "/applications/$($d.PlatformAgentApplicationObjectId)/owners/$provisionerId"
    if (-not $a['PlatformAgentObjectId']) {
        $matches=Invoke-Graph "/servicePrincipals?`$filter=appId eq '$($a.PlatformAgentClientId)'"
        if (@($matches.value).Count) { throw 'An unpinned platform service principal exists. Reconcile it explicitly.' }
        $sp=Invoke-ChatSetupWrite $c $ConfigurationPath Graph '/servicePrincipals' @{appId=$a.PlatformAgentClientId}
        $a.PlatformAgentObjectId=[Guid]::Parse($sp.id).ToString()
        Complete-ChatSetupWrite $c $ConfigurationPath
    }
    if (-not $a['PlatformAnalyticsReaderGroupId']) {
        $name="$base-platform-readers"
        $matches=Invoke-Graph "/groups?`$filter=displayName eq '$name'&`$select=id"
        if (@($matches.value).Count) { throw 'An unpinned platform reader group exists. Reconcile it explicitly.' }
        $group=Invoke-ChatSetupWrite $c $ConfigurationPath Graph '/groups' @{
            displayName=$name;description="Platform aggregate-only SQL connection for $base."
            securityEnabled=$true;mailEnabled=$false;mailNickname=$name
            'owners@odata.bind'=@("https://graph.microsoft.com/v1.0/directoryObjects/$operatorId")
            'members@odata.bind'=@("https://graph.microsoft.com/v1.0/directoryObjects/$($a.PlatformAgentObjectId)")
        }
        $a.PlatformAnalyticsReaderGroupId=[Guid]::Parse($group.id).ToString()
        $a.PlatformAnalyticsReaderGroupName=$name
        Complete-ChatSetupWrite $c $ConfigurationPath
    }
    if (-not $a['PlatformAgentWorkspaceId']) {
        $name="$base-platform-agents"
        $matches=@(Get-AgentCollection '/workspaces' | Where-Object displayName -CEQ $name)
        if ($matches.Count) { throw 'An unpinned platform workspace exists. Reconcile it explicitly.' }
        $workspace=Invoke-ChatSetupWrite $c $ConfigurationPath Fabric '/workspaces' @{
            displayName=$name;description="Protected platform aggregate agent for $base.";capacityId=$a.ManagementCapacityId
        }
        $a.PlatformAgentWorkspaceId=[Guid]::Parse($workspace.id).ToString()
        Complete-ChatSetupWrite $c $ConfigurationPath
    }
    $workspace=Invoke-Fabric "/workspaces/$($a.PlatformAgentWorkspaceId)"
    if ($workspace.capacityId -ne $a.ManagementCapacityId) { throw 'The platform workspace is not on the pinned management capacity.' }
    $roles=@(Get-AgentCollection "/workspaces/$($a.PlatformAgentWorkspaceId)/roleAssignments")
    if (-not @($roles | Where-Object {$_.principal.id -eq $a.PlatformAgentObjectId}).Count) {
        $null=Invoke-ChatSetupWrite $c $ConfigurationPath Fabric "/workspaces/$($a.PlatformAgentWorkspaceId)/roleAssignments" @{
            principal=@{id=$a.PlatformAgentObjectId;type='ServicePrincipal'};role='Contributor'
        }
        Complete-ChatSetupWrite $c $ConfigurationPath
    }
    if ($a['ServicePrincipalGroupId']) {
        $member=Invoke-Graph "/groups/$($a.ServicePrincipalGroupId)/members/$($a.PlatformAgentObjectId)" -AllowNotFound
        if (-not $member) {
            $null=Invoke-ChatSetupWrite $c $ConfigurationPath Graph "/groups/$($a.ServicePrincipalGroupId)/members/`$ref" @{
                '@odata.id'="https://graph.microsoft.com/v1.0/directoryObjects/$($a.PlatformAgentObjectId)"
            }
            Complete-ChatSetupWrite $c $ConfigurationPath
        }
    }
    if (-not $a['PlatformAgentSecretName']) { $a.PlatformAgentSecretName="$base-platform-agent-secret" }
    Save-SafeConfiguration $ConfigurationPath $c
    Assert-PlatformAgentIsolation $c
}

function Get-ChatSetupPermissionInstructions {
    param([hashtable]$Configuration,[string]$ConfigurationPath)
    $a=$Configuration.App; $d=$Configuration.Deployment
    $workspace=[Guid]::Parse($a.ManagementWorkspaceId).ToString()
    $database=[Guid]::Parse($d.ManagementDatabaseId).ToString()
    $tenantGroup=[Guid]::Parse($a.AnalyticsReaderGroupId).ToString()
    $platformGroup=[Guid]::Parse($a.PlatformAnalyticsReaderGroupId).ToString()
    $quotedPath=$ConfigurationPath.Replace("'","''")
    @"

SETUP PAUSED: ONE-TIME FABRIC DATABASE SHARING
Chat is NOT enabled. Your progress is saved; it is safe to close this terminal.

Environment: $($d.BaseName)
Azure subscription: $($a.SubscriptionId)
Entra directory: $($a.DirectoryTenantId)
Management workspace: $($d.ManagementWorkspaceName) ($workspace)
SQL Database item: $($d.SqlDatabaseName) ($database)
Open workspace: https://app.fabric.microsoft.com/groups/$workspace/list
Open SQL Database: https://app.fabric.microsoft.com/groups/$workspace/sqldatabases/$database

WHO DOES THIS
A workspace Admin or Member must perform the sharing. If that is not you, send
them these instructions. Resume also audits actual item permissions through the
Fabric Admin API, requiring an already-authorized Fabric administrator account.
No administrator role is automatically granted.

WHAT TO DO IN FABRIC
1. In the management workspace, find the item named '$($d.SqlDatabaseName)' with
   type SQL database. Do NOT choose the SQL analytics endpoint, semantic model,
   a customer database, or an agent workspace.
2. Select the database's ... menu, then Share.
3. Add BOTH security groups below. Match the names AND the group object IDs
   (use Entra > Groups if the names are ambiguous):

   Tenant analytics: $($a.AnalyticsReaderGroupName)
   Group object ID:  $tenantGroup
   Platform metrics: $($a.PlatformAnalyticsReaderGroupName)
   Group object ID:   $platformGroup

4. Leave EVERY additional permission checkbox UNCHECKED, including:
   - Read all data using SQL database
   - Read all data using SQL analytics endpoint
   - Read all data using Apache Spark / OneLake
   - Build reports on the default dataset
   Grant only the default Read permission, then select Grant.
5. Reopen ... > Manage permissions. Confirm BOTH groups have Read only.
   Do NOT add these groups to management workspace roles. Do NOT add tenant
   users or tenant principals to the platform group. Do NOT grant ReadData,
   ReadAll, Write, Share/Reshare, or broad SQL database roles.

WHY THIS IS SAFE
Read permits connection only; scripted SQL grants, denials and tenant RLS decide
which curated views and rows can be queried. The platform group contains only
its dedicated service principal. New application tenants join only the tenant
analytics group automatically; normal tenant onboarding needs no new sharing.

BEFORE YOU RESUME
Fabric/Entra administrators must also have enabled the required service-principal,
embedding and AI/cross-geo tenant settings and granted the requested consent.
If settings are group-scoped, allow the configured service-principal group.
Sharing and group changes can take up to two hours to propagate.

HOW TO CONTINUE
Return here and type VERIFY, or run this later from the repository root:
  .\scripts\Setup.ps1 -Phase Resume -ConfigurationPath '$quotedPath'

VERIFY is not proof of permission. Setup checks the actual logical-database and
analytics-endpoint ACLs, then tests the real principals and SQL denials. Missing,
extra or not-yet-effective permissions keep setup paused; they are never widened
automatically. No report business data or customer capacity is changed.
"@
}

function Assert-ChatSetupItemAccess {
    param([hashtable]$Configuration)
    $a=$Configuration.App
    $expected=@($a.AnalyticsReaderGroupId,$a.PlatformAnalyticsReaderGroupId)
    foreach ($item in @($Configuration.Deployment.ManagementDatabaseId,$a.AnalyticsEndpointId)) {
        try { $access=Invoke-Fabric "/admin/workspaces/$($a.ManagementWorkspaceId)/items/$item/users" }
        catch { throw 'Cannot audit Fabric item sharing. Resume using an already-authorized Fabric administrator; no broader role was granted. Setup remains paused.' }
        if ((Get-AgentField $access 'continuationToken') -or (Get-AgentField $access 'continuationUri') -or
            (Get-AgentField $access '@odata.nextLink')) { throw 'Item permission audit was incomplete. Setup remains paused.' }
        foreach ($groupId in $expected) {
            $matches=@((Get-AgentField $access 'accessDetails') | Where-Object {$_.principal.id -eq $groupId})
            if ($matches.Count -ne 1 -or $matches[0].principal.type -ne 'Group') { throw 'A required reader group is missing or ambiguous in actual item permissions. Follow the sharing instructions; setup remains paused.' }
            $permissions=@($matches[0].itemAccessDetails.permissions)
            $additional=@($matches[0].itemAccessDetails.additionalPermissions)
            if ($permissions.Count -ne 1 -or $permissions[0] -cne 'Read' -or $additional.Count) {
                throw 'A reader group does not have exactly Read with no additional permissions. Correct Manage permissions; setup remains paused.'
            }
        }
    }
}

function Set-ChatSetupCloudSettings {
    param([hashtable]$Configuration,[switch]$Enable)
    $a=$Configuration.App
    $keys=@('AgentWorkspaceId','AnalyticsReaderGroupId','AnalyticsReaderGroupName','AnalyticsEndpointId','AnalyticsSqlServer','AnalyticsSqlDatabase',
        'PlatformAgentWorkspaceId','PlatformAgentClientId','PlatformAgentObjectId','PlatformAgentSecretName',
        'PlatformAnalyticsReaderGroupId','PlatformAnalyticsReaderGroupName')
    if ($Enable) { $keys+=@('TenantDataAgentId','PlatformDataAgentId') }
    $settings=@(foreach ($key in $keys) {
        if (-not $a[$key]) { throw "Cannot configure cloud chat: missing $key." }
        "App__$key=$($a[$key])"
    })
    $actual=Invoke-AzJson @('webapp','config','appsettings','list','--subscription',$a.SubscriptionId,
        '--resource-group',$a.ResourceGroup,'--name',$Configuration.Deployment.WebAppName)
    $needsWrite=$false
    foreach ($key in $keys) {
        $match=@($actual | Where-Object name -CEQ "App__$key")
        if ($match.Count -ne 1 -or $match[0].value -cne [string]$a[$key]) { $needsWrite=$true }
    }
    if ($needsWrite) {
        $null=Invoke-AzJson (@('webapp','config','appsettings','set','--subscription',$a.SubscriptionId,
            '--resource-group',$a.ResourceGroup,'--name',$Configuration.Deployment.WebAppName,'--settings')+$settings)
        $actual=Invoke-AzJson @('webapp','config','appsettings','list','--subscription',$a.SubscriptionId,
            '--resource-group',$a.ResourceGroup,'--name',$Configuration.Deployment.WebAppName)
    }
    foreach ($key in $keys) {
        $match=@($actual | Where-Object name -CEQ "App__$key")
        if ($match.Count -ne 1 -or $match[0].value -cne [string]$a[$key]) { throw 'Cloud chat pins were not confirmed. Inspect settings before resuming.' }
    }
}

function Get-ChatSetupPython {
    param([string]$PythonPath)
    if ($PythonPath) { $candidate=(Get-Command $PythonPath -ErrorAction Stop).Source }
    else {
        $az=(Get-Command az -ErrorAction Stop).Source
        $candidate=Join-Path (Split-Path (Split-Path $az -Parent) -Parent) 'python.exe'
        if (-not (Test-Path -LiteralPath $candidate)) {
            $line=Get-Content -LiteralPath $az -TotalCount 1
            $candidate=if ($line -match '^#!(/\S*python\S*)$') { $Matches[1] } else { '' }
        }
    }
    if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) {
        throw 'Specify -AzurePythonPath pointing to Azure CLI''s Python interpreter (with azure.cli and paramiko). No Python package or global tool is installed automatically.'
    }
    & $candidate -c 'import azure.cli, paramiko' 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Azure CLI Python needs its supported azure.cli and paramiko modules for the bounded Azure console tunnel. No dependency was installed.' }
    return $candidate
}

function Invoke-ChatSetupJob {
    param([hashtable]$Configuration,[string]$ConfigurationPath,[string]$PythonPath,
        [ValidateSet('Initialize','Verify','Answers','Enabled')][string]$Job)
    $state=Get-ChatSetupState $Configuration
    if ($state['PendingJob']) {
        if ($Job -in @('Verify','Enabled') -and $state.PendingJob.Job -in @('Verify','Enabled')) { $state.Remove('PendingJob') }
        else { throw 'A prior Azure job is unconfirmed. Reconcile ChatSetup.PendingJob before explicitly resubmitting; credential writes and questions are not automatically replayed.' }
    }
    $state.PendingJob=@{Job=$Job;StartedAt=[DateTime]::UtcNow.ToString('o')}
    Save-SafeConfiguration $ConfigurationPath $Configuration
    for ($attempt=0; $attempt -lt 2; $attempt++) {
        $result=& $PythonPath (Join-Path $PSScriptRoot 'Invoke-ChatSetupJob.py') --configuration $ConfigurationPath --job $Job
        if ($LASTEXITCODE -eq 0) { break }
        $code='AzureConsoleJobUnconfirmed'; $stage=''; $diagnosticId=''
        try {
            $failure=($result -join "`n") | ConvertFrom-Json -AsHashtable
            if ($failure['job'] -ceq $Job -and $failure['ok'] -is [bool] -and -not $failure.ok -and
                $failure['errorCode'] -cmatch '^[A-Za-z0-9_]{1,64}$') {
                $code=$failure.errorCode
                if ($failure['stage'] -cin @('Configuration','ManagementCapacityReadiness','SnapshotRefresh','PlatformPrincipalVerification',
                    'TenantPrincipalVerification','PlatformCredential','PlatformAgentQuestion','PlatformAnswerValidation',
                    'TenantCredential','TenantAgentQuestion','TenantAnswerValidation','SnapshotRecheck',
                    'ServingProcessPins','ServingProcessReadiness')) {
                    $stage=$failure.stage
                }
                if ($failure['diagnosticId'] -cmatch '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$') {
                    $diagnosticId=$failure.diagnosticId
                }
            }
        } catch {}
        $state.LastJobFailure=@{Job=$Job;ErrorCode=$code;At=[DateTime]::UtcNow.ToString('o')}
        if ($stage) { $state.LastJobFailure.Stage=$stage }
        if ($diagnosticId) { $state.LastJobFailure.DiagnosticId=$diagnosticId }
        if ($code -in @('AzureTunnelStartupFailed','AzureTunnelTimeout','AzureTunnelOwnershipLost') -and
            $failure['remoteJobStarted'] -is [bool] -and -not $failure.remoteJobStarted) {
            $state.LastJobFailure.RemoteJobStarted=$false
        }
        Save-SafeConfiguration $ConfigurationPath $Configuration
        if ($Job -eq 'Verify' -and $attempt -eq 0 -and $code -in @('ELOGIN','PlatformSnapshotPending')) {
            Write-Host "[Chat setup] Principal verification returned $code; rechecking once in 30 seconds. No credential initialization or chat question is retried."
            Start-Sleep -Seconds 30
        } elseif ($Job -eq 'Enabled' -and $attempt -eq 0 -and $code -in @('ServingProcessPinsPending','ServingProcessNotReady')) {
            Write-Host "[Chat setup] Serving process returned $code; rechecking once in 30 seconds. No settings or questions are resubmitted."
            Start-Sleep -Seconds 30
        } else {
            throw "Azure chat setup $Job failed ($code). Inspect the saved PendingJob before an explicit retry. No secret values were returned."
        }
    }
    $parsed=($result -join "`n") | ConvertFrom-Json -AsHashtable
    if ($parsed['job'] -cne $Job -or $parsed['ok'] -ne $true) { throw 'Azure job completion proof was invalid; reconcile PendingJob.' }
    $state.Remove('PendingJob')
    $state["${Job}Result"]=$parsed
    Save-SafeConfiguration $ConfigurationPath $Configuration
}

function Enable-ChatSetupPreview {
    param([hashtable]$Configuration,[string]$ConfigurationPath,[ValidateSet('Tenant','Platform')][string]$Scope)
    $a=$Configuration.App; $platform=$Scope -eq 'Platform'
    $wk=if ($platform) { 'PlatformAgentWorkspaceId' } else { 'AgentWorkspaceId' }
    $ak=if ($platform) { 'PlatformDataAgentId' } else { 'TenantDataAgentId' }
    $journal=if ($platform) { 'PendingPlatformAgentOperation' } else { 'PendingTenantAgentOperation' }
    if (-not $a[$ak]) {
        $name=if ($platform) { "$($Configuration.Deployment.BaseName)-platform-metadata" } else { "$($Configuration.Deployment.BaseName)-metadata" }
        $matches=@(Get-AgentCollection "/workspaces/$($a[$wk])/items" | Where-Object displayName -CEQ $name)
        if ($matches.Count) { throw 'An unpinned metadata agent exists; reconcile it before resuming.' }
        $created=Invoke-AgentWrite $Configuration $ConfigurationPath "/workspaces/$($a[$wk])/dataAgents" POST @{
            displayName=$name;description="$Scope read-only application metadata."
        } -JournalKey $journal
        $a[$ak]=[Guid]::Parse($created.id).ToString()
        Save-SafeConfiguration $ConfigurationPath $Configuration
    }
    $base="/workspaces/$($a[$wk])/dataAgents/$($a[$ak])"
    $settings=Invoke-Fabric "$base/staging/settings"
    if ((Get-AgentField (Get-AgentField $settings 'experimental') 'enableExperimentalFeatures') -ceq $true) {
        Assert-AgentRuntime "$base/staging"
        return
    }
    $definition=Invoke-AgentWrite $Configuration $ConfigurationPath "$base/getDefinition" POST @{} -JournalKey $journal
    $parts=@($definition.definition.parts)
    $stages=@($parts | Where-Object path -CEQ 'Files/Config/draft/stage_config.json')
    if ($stages.Count -ne 1 -or $stages[0].payloadType -cne 'InlineBase64') { throw 'Unsupported draft definition; no runtime definition was overwritten.' }
    $stage=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($stages[0].payload)) | ConvertFrom-Json -AsHashtable
    if ($stage['$schema'] -cne 'https://developer.microsoft.com/json-schemas/fabric/item/dataAgent/definition/stageConfiguration/1.0.0/schema.json') {
        throw 'Unknown stage configuration schema; no runtime definition was overwritten.'
    }
    if (-not $stage['experimental']) { $stage.experimental=@{} }
    $stage.experimental.enableExperimentalFeatures=$true
    $stages[0].payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($stage | ConvertTo-Json -Depth 30 -Compress)))
    $null=Invoke-AgentWrite $Configuration $ConfigurationPath "$base/updateDefinition" POST @{definition=$definition.definition} -JournalKey $journal
    Assert-AgentRuntime "$base/staging"
}

function Resume-ChatSetup {
    param([hashtable]$Configuration,[string]$ConfigurationPath,[string]$PythonPath)
    $c=$Configuration; $state=Get-ChatSetupState $c
    if (-not $state.Steps['Prepared']) { throw 'Prepare has not completed; rerun -Phase Prepare with the same original options and configuration.' }
    # Recheck the permission boundary even when resuming later completed stages.
    Set-ChatSetupPhase $c $ConfigurationPath VerifyingPermissions
    try { Assert-ChatSetupItemAccess $c }
    catch {
        Set-ChatSetupPhase $c $ConfigurationPath AwaitPermissions
        Get-ChatSetupPermissionInstructions $c $ConfigurationPath | Write-Host
        throw
    }
    Assert-PlatformAgentIsolation $c
    $previousConfig=$env:PBIEMBEDDED_CONFIG; $previousEnv=$env:NODE_ENV
    Push-Location $script:RepositoryRoot
    try {
        $env:PBIEMBEDDED_CONFIG=$ConfigurationPath; $env:NODE_ENV='development'
        if ($c.App['RuntimeManagedIdentityClientId'] -or $c.App['ProvisioningManagedIdentityClientId']) {
            throw 'Local endpoint DDL requires the pinned operator configuration with blank managed-identity overrides, not a production container configuration.'
        }
        if (-not $state.Steps['Security']) {
            Set-ChatSetupPhase $c $ConfigurationPath ConfiguringSqlSecurity
            Invoke-NodeCommand @('src/server/dist/index.js','--setup-analytics','--setup-platform-analytics')
            Save-ChatSetupStep $c $ConfigurationPath Security
        }
        if (-not $state.Steps['Initialize']) {
            Set-ChatSetupPhase $c $ConfigurationPath InitializingCredential
            Invoke-ChatSetupJob $c $ConfigurationPath $PythonPath Initialize
            Save-ChatSetupStep $c $ConfigurationPath Initialize
        }
        Set-ChatSetupPhase $c $ConfigurationPath VerifyingPrincipals
        Invoke-ChatSetupJob $c $ConfigurationPath $PythonPath Verify
        if (-not $state.PublishAgents) {
            $state.Phase='ReadyToPublish'; Save-SafeConfiguration $ConfigurationPath $c
            Write-Host 'SQL checks passed. Agents are NOT published or enabled. Rerun Resume with -PublishAgents for explicit publication approval.'
            return
        }
        foreach ($scope in @('Tenant','Platform')) {
            Set-ChatSetupPhase $c $ConfigurationPath "${scope}AgentPublication"
            $step="${scope}Published"
            if (-not $state.Steps[$step]) {
                Enable-ChatSetupPreview $c $ConfigurationPath $scope
                & "$PSScriptRoot\Initialize-TenantAgent.ps1" -ConfigurationPath $ConfigurationPath -Scope $scope -IsolationVerified -Publish -Confirm:$false
                # The agent script pins IDs in the same file.
                $fresh=Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json -AsHashtable
                $c.App=$fresh.App
                Save-ChatSetupStep $c $ConfigurationPath $step
            } else {
                & "$PSScriptRoot\Initialize-TenantAgent.ps1" -ConfigurationPath $ConfigurationPath -Scope $scope -VerifyOnly -Confirm:$false
            }
        }
        if (-not $state.Steps['Answers']) {
            Set-ChatSetupPhase $c $ConfigurationPath VerifyingLiveAnswers
            Invoke-ChatSetupJob $c $ConfigurationPath $PythonPath Answers
            Save-ChatSetupStep $c $ConfigurationPath Answers
        } elseif ($state.AnswersResult.snapshotId -ne $state.VerifyResult.snapshotId -or
            $state.AnswersResult.tenantBinding -ne $state.VerifyResult.tenantBinding) {
            throw 'The verified source or tenant bindings changed after live answer checks. Review and explicitly reset the Answers checkpoint before submitting fresh verification questions.'
        }
        Set-ChatSetupPhase $c $ConfigurationPath EnablingChats
        Set-ChatSetupCloudSettings $c -Enable
        Set-ChatSetupPhase $c $ConfigurationPath VerifyingServingProcess
        Invoke-ChatSetupJob $c $ConfigurationPath $PythonPath Enabled
        $state.Phase='Complete'
        Save-ChatSetupStep $c $ConfigurationPath Complete
        Write-Host 'Both metadata agents are published on Preview and enabled. SQL isolation and live aggregate answers passed.'
        if ($state.VerifyResult.tenantPrincipals -eq 0) {
            Write-Host 'No application tenants exist yet: no tenant-principal execution was claimed. Onboarding supplies the first tenant principal; runtime isolation checks remain mandatory on every question.'
        }
    } finally { Pop-Location; $env:PBIEMBEDDED_CONFIG=$previousConfig; $env:NODE_ENV=$previousEnv }
}
