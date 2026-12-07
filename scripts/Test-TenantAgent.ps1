#requires -Version 7.0
param([ValidateSet('Tenant','Platform')][string]$Scope='Tenant')
$ErrorActionPreference='Stop'
. "$PSScriptRoot\Common.ps1"
. "$PSScriptRoot\TenantAgent.ps1"
$names=Get-DeploymentNames -NamePrefix pbitest
$directory=Join-Path ([IO.Path]::GetTempPath()) "pbi-agent-test-$([Guid]::NewGuid().ToString('N'))"
$file=Join-Path $directory 'configuration.json'
$configuration=@{
    App=@{
        DirectoryTenantId='11111111-1111-4111-8111-111111111111'; SubscriptionId='22222222-2222-4222-8222-222222222222'
        ManagementWorkspaceId='33333333-3333-4333-8333-333333333333'; ManagementCapacityId='44444444-4444-4444-8444-444444444444'
        AgentWorkspaceId='55555555-5555-4555-8555-555555555555'; AnalyticsReaderGroupId='66666666-6666-4666-8666-666666666666'
        AnalyticsReaderGroupName=$names.AnalyticsReaderGroupName; AnalyticsEndpointId='77777777-7777-4777-8777-777777777777'
        AnalyticsSqlServer='unit-test.datawarehouse.fabric.microsoft.com'; AnalyticsSqlDatabase=$names.SqlDatabaseName
        SqlServer='unit-test.database.fabric.microsoft.com'
    }
    Deployment=@{} + $names
}
$configuration.Deployment.DatabaseProvider='FabricSql'
$configuration.Deployment.ManagementDatabaseId='88888888-8888-4888-8888-888888888888'
$platform=$Scope -eq 'Platform'
$agentKey=if ($platform) { 'PlatformDataAgentId' } else { 'TenantDataAgentId' }
$journalKey=if ($platform) { 'PendingPlatformAgentOperation' } else { 'PendingTenantAgentOperation' }
$schemaName=if ($platform) { 'platform_analytics' } else { 'analytics' }
$packageName=if ($platform) { 'platform-metadata-agent' } else { 'tenant-metadata-agent' }
if ($platform) {
    $configuration.App.PlatformAgentWorkspaceId='12121212-1212-4212-8212-121212121212'
    $configuration.App.PlatformAgentClientId='13131313-1313-4313-8313-131313131313'
    $configuration.App.PlatformAgentObjectId='14141414-1414-4414-8414-141414141414'
    $configuration.App.PlatformAgentSecretName='platform-agent-only'
    $configuration.App.PlatformAnalyticsReaderGroupId='15151515-1515-4515-8515-151515151515'
    $configuration.App.PlatformAnalyticsReaderGroupName='platform-readers-only'
}
$schema=Get-Content -LiteralPath (Join-Path $script:RepositoryRoot "samples\$packageName\source-schema.json") -Raw | ConvertFrom-Json -AsHashtable
$exampleCount=@(Get-Content -LiteralPath (Join-Path $script:RepositoryRoot "samples\$packageName\examples.json") -Raw | ConvertFrom-Json).Count
$state=@{
    Writes=@(); Calls=@(); Sources=@(); Published=$false; Instructions=''; Examples=@(); Selected=@{}
    Agent=$null; ExtraSelection=$false; MissingColumn=$false; Unavailable=$false
    Collision=$false; FailWrite=$false; LongRunning=$true; Polls=0; BadContinuation=$false; ExtraColumn=$false
    PreviewRuntime=$false; PublishedPreviewRuntime=$false; MissingRuntime=$false; ResetRuntimeOnSettings=$false
    ForeignMember=$false; ForeignRole=$false; MemberContinuation=$false; HeartbeatSaved=$false
}
$makeElement={
    param($path,$type,$name,$hasChildren)
    @{
        id=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path)); type=$type; displayName=$name
        hasSubElements=$hasChildren; isSelected=($state.Selected.ContainsKey($path)); state=$(if ($state.Unavailable) {'DatasourceNotFound'} else {'Available'})
    }
}
$azMock={
    $global:LASTEXITCODE=0
    if ($args[0] -eq 'account' -and $args[1] -eq 'show') {
        return (@{id=$configuration.App.SubscriptionId;tenantId=$configuration.App.DirectoryTenantId} | ConvertTo-Json -Compress)
    }
    if ($args[0] -eq 'account' -and $args[1] -eq 'get-access-token') { return '{"accessToken":"unit-test-not-a-real-token"}' }
    throw 'Unexpected agent test Azure command.'
}
$restMock={
    param($Uri,$Method='GET',$Headers,$ContentType,$Body,$ErrorAction,$ResponseHeadersVariable,$StatusCodeVariable,$MaximumRedirection,$TimeoutSec)
    if ($Uri -like 'https://graph.microsoft.com/v1.0/*') {
        if ($Method -ne 'GET') { throw 'Platform agent setup attempted an implicit identity/grant write.' }
        if ($Uri -like '*/servicePrincipals/*') { return @{id=$configuration.App.PlatformAgentObjectId;appId=$configuration.App.PlatformAgentClientId} }
        if ($Uri -like '*/members?*') { throw 'Graph v1.0 member listing omits service principals; use the documented expansion.' }
        if ($Uri.Contains('$expand=members')) {
            $group=@{id=$configuration.App.PlatformAnalyticsReaderGroupId;displayName=$configuration.App.PlatformAnalyticsReaderGroupName;securityEnabled=$true
                members=@(
                    @{id=$configuration.App.PlatformAgentObjectId}
                    if ($state.ForeignMember) { @{id=[Guid]::NewGuid().ToString()} }
                )}
            if ($state.MemberContinuation) { $group['members@odata.nextLink']='https://graph.microsoft.com/v1.0/next' }
            return $group
        }
        return @{id=$configuration.App.PlatformAnalyticsReaderGroupId;displayName=$configuration.App.PlatformAnalyticsReaderGroupName;securityEnabled=$true}
    }
    $path=([uri]$Uri).AbsolutePath.Substring('/v1'.Length)
    $state.Calls+=,$path
    if ($Uri -notlike 'https://api.fabric.microsoft.com/v1/*') { throw 'Agent credentials left the canonical Fabric API.' }
    if ($Method -ne 'GET') {
        if ($MaximumRedirection -ne 0 -or $TimeoutSec -ne 60) { throw 'Agent writes lost bounded, no-redirect transport.' }
        $bodyObject=$Body | ConvertFrom-Json -AsHashtable
        $state.Writes+=,@{Path=$path;Method=$Method;Body=$bodyObject}
        if ($state.FailWrite) { throw 'Mock ambiguous service write.' }
        Set-Variable -Name $StatusCodeVariable -Value 200 -Scope 1
        switch -Wildcard ($path) {
            '*/dataAgents' {
                $state.Agent=@{id='99999999-9999-4999-8999-999999999999';type='DataAgent';displayName=$bodyObject.displayName}
                if ($state.LongRunning) {
                    Set-Variable -Name $StatusCodeVariable -Value 202 -Scope 1
                    Set-Variable -Name $ResponseHeadersVariable -Value @{
                        'x-ms-operation-id'=@('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
                        Location=@('https://untrusted.invalid/do-not-follow')
                    } -Scope 1
                    return $null
                }
                return $state.Agent
            }
            '*/staging/datasources' {
                if ($bodyObject.type -ne 'FabricItem' -or $bodyObject.itemReference.itemId -ne $configuration.Deployment.ManagementDatabaseId) {
                    throw 'Agent creation did not bind the logical SQLDatabase item.'
                }
                $state.Sources=@(@{id=$configuration.Deployment.ManagementDatabaseId;type='FabricItem';fabricItemType='SQLDatabase'
                    itemReference=$bodyObject.itemReference;instructions=''})
                return $state.Sources[0]
            }
            '*/elements' {
                $query=([uri]$Uri).Query
                $id=[uri]::UnescapeDataString(($query -replace '^\?id=',''))
                $selectedPath=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($id))
                $state.Selected[$selectedPath]=$true
                $view=($selectedPath -split '/')[-1]
                foreach ($column in $schema[$view]) { $state.Selected["$selectedPath/$column"]=$true }
                return @{}
            }
            '*/staging/settings' {
                if ($bodyObject.ContainsKey('experimental')) { throw 'Agent script attempted an undocumented runtime write.' }
                $state.Instructions=$bodyObject.aiInstructions
                if ($state.ResetRuntimeOnSettings) { $state.PreviewRuntime=$false }
                return $bodyObject
            }
            '*/fewshots' {
                $state.Examples+=,@{id=[Guid]::NewGuid().ToString();question=$bodyObject.question;query=$bodyObject.query}
                return $state.Examples[-1]
            }
            '*/fewshots/*' {
                $match=@($state.Examples | Where-Object id -EQ ($path -split '/')[-1])[0]
                $match.query=$bodyObject.query; return $match
            }
            '*/staging/publish' {
                $state.Published=$true; $state.PublishedPreviewRuntime=$state.PreviewRuntime
                return @{}
            }
            '*/staging/datasources/*' { $state.Sources[0].instructions=$bodyObject.instructions; return $state.Sources[0] }
        }
        throw "Unexpected agent test write: $path"
    }
    switch -Wildcard ($path) {
        '/operations/*/result' { return $state.Agent }
        '/operations/*' {
            $state.Polls++
            if ($state.Polls -eq 2) {
                $checkpoint=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
                $pending=$checkpoint.Deployment[$journalKey]
                $state.HeartbeatSaved=$pending.Status -ceq 'Running' -and $pending.PollCount -eq 1 -and [bool]$pending.LastCheckedAt
            }
            return @{status=$(if ($state.Polls -lt 2) {'Running'} else {'Succeeded'})}
        }
        '/workspaces/*/items/*' { return @{type='SQLDatabase';displayName=$names.SqlDatabaseName} }
        '/workspaces/*/items' {
            return @{value=@(if ($state.Collision) { @{displayName=$(if ($platform) {"$($names.BaseName)-platform-metadata"} else {"$($names.BaseName)-metadata"})} })}
        }
        '*/roleAssignments' {
            return @{value=@(
                @{principal=@{id=$configuration.App.PlatformAgentObjectId;type='ServicePrincipal'};role='Contributor'}
                if ($state.ForeignRole) { @{principal=@{id=[Guid]::NewGuid().ToString();type='Group'};role='Viewer'} }
            )}
        }
        '*/elements' {
            $query=([uri]$Uri).Query
            $root=''
            if ($query -match 'rootId=([^&]+)') {
                $root=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([uri]::UnescapeDataString($Matches[1])))
            }
            $nodes=switch ($root) {
                '' {
                    & $makeElement '/Schemas' 'Schemas' 'Schemas' $true
                    if ($state.ExtraSelection) { @{id='extra';type='Functions';displayName='Functions';hasSubElements=$false;isSelected=$true;state='Available'} }
                }
                '/Schemas' { & $makeElement "/Schemas/$schemaName" 'Schema' $schemaName $true }
                "/Schemas/$schemaName" { & $makeElement "/Schemas/$schemaName/Views" 'Views' 'Views' $true }
                "/Schemas/$schemaName/Views" {
                    foreach ($view in $schema.Keys) { & $makeElement "/Schemas/$schemaName/Views/$view" 'View' $view $true }
                }
                default {
                    $view=($root -split '/')[-1]
                    foreach ($column in $schema[$view]) {
                        if (-not ($state.MissingColumn -and $column -eq $(if ($platform) {'SnapshotId'} else {'UserId'}))) { & $makeElement "$root/$column" 'Column' $column $false }
                    }
                    if ($state.ExtraColumn) { & $makeElement "$root/Unreviewed" 'Column' 'Unreviewed' $false }
                }
            }
            $result=@{value=@($nodes)}
            if ($state.BadContinuation) { $result.continuationUri='https://untrusted.invalid/next' }
            return $result
        }
        '*/fewshots' { return @{value=$state.Examples} }
        '*/settings' {
            $settings=@{aiInstructions=$state.Instructions}
            if (-not $state.MissingRuntime) {
                $preview=if ($path -like '*/staging/settings') { $state.PreviewRuntime } else { $state.PublishedPreviewRuntime }
                $settings.experimental=@{enableExperimentalFeatures=$preview}
            }
            return $settings
        }
        '*/datasources' {
            if ($path -like '*/staging/*' -or $state.Published) { return @{value=$state.Sources} }
            return @{value=@()}
        }
        '*/datasources/*' { return $state.Sources[0] }
        '*/dataAgents/*' { return $state.Agent }
        '/workspaces/*' { return @{capacityId=$configuration.App.ManagementCapacityId} }
    }
    throw "Unexpected agent test read: $path"
}
Set-Item Function:az $azMock
Set-Item Function:Invoke-RestMethod $restMock
Set-Item Function:Start-Sleep { param($Seconds) }
$entry=Join-Path $PSScriptRoot $(if ($platform) { 'Initialize-PlatformAgent.ps1' } else { 'Initialize-TenantAgent.ps1' })
function Assert-AgentRejected {
    param([hashtable]$Arguments,[string]$Pattern)
    $rejected=$false; $failure='No error'
    try { $null=& $entry -ConfigurationPath $file @Arguments 6>&1 } catch { $failure=$_.Exception.Message; $rejected=$failure -like $Pattern }
    if (-not $rejected) { throw "Agent setup did not reject as expected: $Pattern. Actual: $failure" }
}
try {
    $dormantParent=@{type='Table';isSelected=$false;selectionState='None'}
    $dormantTree=@(
        [pscustomobject]@{Path='/Schemas/app/Tables/Private';Element=$dormantParent}
        [pscustomobject]@{Path='/Schemas/app/Tables/Private/Id';Element=@{type='Column';isSelected=$true}}
    )
    Assert-AgentSelection $dormantTree @{} -SchemaName $schemaName
    foreach ($selection in @('Partial','Selected',$null)) {
        $dormantParent.selectionState=$selection
        $rejected=$false
        try { Assert-AgentSelection $dormantTree @{} -SchemaName $schemaName }
        catch { $rejected=$_.Exception.Message -like 'Agent contains an unexpected selected object*' }
        if (-not $rejected) { throw 'Selected SQL leaves without an explicitly deselected parent were accepted.' }
    }
    $dormantParent.selectionState='None'
    $dormantParent.type='Function'
    $dormantTree[1].Element.type='FunctionParameter'
    Assert-AgentSelection $dormantTree @{} -SchemaName $schemaName
    $dormantTree[1].Element.type='FunctionReturnValue'
    Assert-AgentSelection $dormantTree @{} -SchemaName $schemaName
    Save-SafeConfiguration $file $configuration
    Assert-AgentRejected @{} '*-IsolationVerified*'
    if ($platform) {
        $state.ForeignMember=$true
        Assert-AgentRejected @{IsolationVerified=$true} 'Platform analytics reader group must contain only*'
        $state.ForeignMember=$false; $state.MemberContinuation=$true
        Assert-AgentRejected @{VerifyOnly=$true} 'Platform analytics reader group must contain only*'
        $state.MemberContinuation=$false; $state.ForeignRole=$true
        Assert-AgentRejected @{VerifyOnly=$true} 'Protected platform agent workspace requires*'
        $state.ForeignRole=$false
    }
    $state.Collision=$true
    Assert-AgentRejected @{IsolationVerified=$true} 'An unpinned matching agent*'
    if ($state.Writes.Count) { throw 'Agent setup wrote resources before approval/collision checks.' }
    $state.Collision=$false
    Assert-AgentRejected @{IsolationVerified=$true} 'Shared agent staging must use the Preview runtime*'
    $saved=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
    if (-not $saved.App[$agentKey] -or $state.Sources.Count -or $state.Published) {
        throw 'A new standard-runtime agent was not pinned and stopped before source configuration/publication.'
    }
    $state.PreviewRuntime=$true
    $null=& $entry -ConfigurationPath $file -IsolationVerified 6>&1
    $saved=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
    if (-not $saved.App[$agentKey] -or $saved.Deployment.ContainsKey($journalKey) -or $state.Polls -ne 2 -or -not $state.HeartbeatSaved) {
        throw 'Agent creation did not poll the canonical operation and persist the resolved agent pin.'
    }
    if ($state.Calls -contains '/do-not-follow' -or $state.Published) { throw 'Staging followed Location or implicitly published.' }
    $writes=$state.Writes.Count
    Assert-AgentRejected @{VerifyOnly=$true} 'Shared agent published must use the Preview runtime*'
    if ($state.Writes.Count -ne $writes) { throw 'Agent VerifyOnly performed a write.' }
    $null=& $entry -ConfigurationPath $file -IsolationVerified -Publish 6>&1
    if (-not $state.Published -or $state.Examples.Count -ne $exampleCount) { throw 'Explicit agent publication omitted guidance/examples.' }
    if (@($state.Writes | Where-Object Path -Like '*/dataAgents').Count -ne 1 -or
        @($state.Writes | Where-Object Path -Like '*/staging/datasources').Count -ne 1) { throw 'Agent rerun duplicated the item/source.' }
    $writes=$state.Writes.Count
    $hash=(Get-FileHash -LiteralPath $file).Hash
    $null=& $entry -ConfigurationPath $file -VerifyOnly 6>&1
    if ($state.Writes.Count -ne $writes -or (Get-FileHash -LiteralPath $file).Hash -ne $hash) { throw 'Published verification wrote state.' }
    $instructions=$state.Instructions
    $state.Instructions=$instructions.Replace("`r`n","`n").Replace("`n","`r`n")+"`r`n"
    $state.Sources[0].instructions=$state.Instructions
    $null=& $entry -ConfigurationPath $file -VerifyOnly 6>&1
    $state.Instructions=$instructions
    $state.Sources[0].instructions=$instructions
    $state.PublishedPreviewRuntime=$false
    Assert-AgentRejected @{VerifyOnly=$true} 'Shared agent published must use the Preview runtime*'
    $state.PublishedPreviewRuntime=$true
    $state.MissingRuntime=$true
    Assert-AgentRejected @{VerifyOnly=$true} 'Shared agent published must use the Preview runtime*'
    $state.MissingRuntime=$false
    $state.PublishedPreviewRuntime='true'
    Assert-AgentRejected @{VerifyOnly=$true} 'Shared agent published must use the Preview runtime*'
    $state.PublishedPreviewRuntime=$true
    $state.PreviewRuntime=$false
    Assert-AgentRejected @{IsolationVerified=$true;Publish=$true} 'Shared agent staging must use the Preview runtime*'
    $state.PreviewRuntime=$true
    if ($state.Writes.Count -ne $writes) { throw 'A rejected runtime check modified or republished the agent.' }
    $state.ResetRuntimeOnSettings=$true
    $publications=@($state.Writes | Where-Object Path -Like '*/staging/publish').Count
    Assert-AgentRejected @{IsolationVerified=$true;Publish=$true} 'Shared agent staging must use the Preview runtime*'
    if (@($state.Writes | Where-Object Path -Like '*/staging/publish').Count -ne $publications) {
        throw 'Publication did not recheck Preview after staging guidance updates.'
    }
    $state.ResetRuntimeOnSettings=$false
    $state.PreviewRuntime=$true
    $writes=$state.Writes.Count
    foreach ($case in @(
        @('ExtraSelection','Agent contains an unexpected selected object*'),
        @('MissingColumn','Approved agent element missing*'),
        @('Unavailable','An approved agent view/column is unavailable*'),
        @('ExtraColumn','An approved view has an unreviewed column*'),
        @('BadContinuation','Unexpected agent continuation URL*')
    )) {
        $state[$case[0]]=$true
        Assert-AgentRejected @{VerifyOnly=$true} $case[1]
        $state[$case[0]]=$false
    }
    $state.Sources[0].fabricItemType='Warehouse'
    Assert-AgentRejected @{IsolationVerified=$true;Publish=$true} 'Agent source must reference the pinned logical SQLDatabase*'
    $state.Sources[0].fabricItemType='SQLDatabase'
    $itemId=$state.Sources[0].itemReference.itemId
    $state.Sources[0].itemReference.itemId=$configuration.App.AnalyticsEndpointId
    Assert-AgentRejected @{VerifyOnly=$true} 'Agent source must reference the pinned logical SQLDatabase*'
    $state.Sources[0].itemReference.itemId=$itemId
    $source=$state.Sources[0]
    $state.Sources+=,@{id='unexpected'}
    Assert-AgentRejected @{VerifyOnly=$true} 'Published agent must have exactly one*'
    $state.Sources=@($source)
    $state.Instructions='stale instructions'
    Assert-AgentRejected @{VerifyOnly=$true} 'Agent/source instructions differ*'
    if ($state.Writes.Count -ne $writes) { throw 'Failed read-only/source-scope checks changed the agent.' }
    $state.FailWrite=$true
    Assert-AgentRejected @{IsolationVerified=$true} 'Agent write outcome is uncertain*'
    $state.FailWrite=$false
    $writes=$state.Writes.Count
    Assert-AgentRejected @{IsolationVerified=$true;Publish=$true} "Reconcile $journalKey*"
    if ($state.Writes.Count -ne $writes) { throw 'An uncertain agent write was automatically replayed.' }
    Write-Output 'Shared-agent mocked Preview runtime gates, staging/publication, logical SQLDatabase binding, source allowlist, no-write verification, LRO, collision and uncertain-write checks passed.'
} finally {
    Remove-Item -LiteralPath $file -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $directory) { Remove-Item -LiteralPath $directory }
    Remove-Item Function:az,Function:Invoke-RestMethod,Function:Start-Sleep
}
