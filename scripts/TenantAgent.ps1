function Get-AgentField {
    param($Object,[string]$Name)
    if ($Object -is [Collections.IDictionary]) { return $Object[$Name] }
    if ($null -ne $Object -and $Object.PSObject.Properties[$Name]) { return $Object.$Name }
}

function Get-AgentCollection {
    param([string]$Path,[hashtable]$Statistics)
    $next=$Path
    for ($page=0; $page -lt 100; $page++) {
        if ($null -ne $Statistics) { $Statistics.Requests++ }
        $result=Invoke-Fabric $next
        foreach ($item in @(Get-AgentField $result 'value')) { $item }
        $uri=Get-AgentField $result 'continuationUri'
        $token=Get-AgentField $result 'continuationToken'
        if ($uri) {
            $prefix='https://api.fabric.microsoft.com/v1'
            if (-not $uri.StartsWith("$prefix/",[StringComparison]::Ordinal)) { throw 'Unexpected agent continuation URL; credentials were not forwarded.' }
            $next=$uri.Substring($prefix.Length)
        } elseif ($token) {
            $separator=if ($Path.Contains('?')) { '&' } else { '?' }
            $next="$Path${separator}continuationToken=$([Uri]::EscapeDataString($token))"
        } else { return }
    }
    throw 'Agent enumeration exceeded its pagination limit.'
}

function Assert-AgentRuntime {
    param([string]$BasePath)
    $settings=Invoke-Fabric "$BasePath/settings"
    $experimental=Get-AgentField $settings 'experimental'
    $enabled=Get-AgentField $experimental 'enableExperimentalFeatures'
    $stage=if ($BasePath.EndsWith('/staging',[StringComparison]::Ordinal)) { 'staging' } else { 'published' }
    if ($enabled -isnot [bool] -or -not $enabled) {
        throw "Shared agent $stage must use the Preview runtime. Select Preview in the Fabric authoring portal, then explicitly publish to update the published runtime. Missing runtime metadata is not verification; no runtime was changed."
    }
}

function Invoke-AgentWrite {
    param([hashtable]$Configuration,[string]$ConfigurationPath,[string]$Path,[string]$Method='POST',$Body,
        [ValidateSet('PendingTenantAgentOperation','PendingPlatformAgentOperation')][string]$JournalKey='PendingTenantAgentOperation')
    if ($Configuration.Deployment[$JournalKey]) {
        throw "Reconcile $JournalKey before another agent write; uncertain writes are never replayed."
    }
    $pending=@{ Path=$Path; Method=$Method; StartedAt=[DateTime]::UtcNow.ToString('o'); OperationId='' }
    $Configuration.Deployment[$JournalKey]=$pending
    Save-SafeConfiguration $ConfigurationPath $Configuration
    $label=Get-SetupOperationLabel $Path
    $timer=[Diagnostics.Stopwatch]::StartNew()
    Write-Host "[Agent operation] $label started."
    $headers=@{}; $status=0
    try {
        $result=Invoke-RestMethod -Uri "https://api.fabric.microsoft.com/v1$Path" -Method $Method `
            -Headers @{Authorization="Bearer $(Get-ServiceToken 'https://api.fabric.microsoft.com')"} `
            -ContentType 'application/json' -Body ($Body | ConvertTo-Json -Depth 30 -Compress) `
            -ResponseHeadersVariable headers -StatusCodeVariable status -MaximumRedirection 0 -TimeoutSec 60 -ErrorAction Stop
    } catch { throw "Agent write outcome is uncertain. Inspect $JournalKey and Fabric before an explicit retry; no write was replayed. Sensitive diagnostics were suppressed." }
    if ($status -eq 202) {
        $operation=[Guid]::Parse([string](@($headers['x-ms-operation-id'])[0])).ToString()
        $pending.OperationId=$operation
        Save-SafeConfiguration $ConfigurationPath $Configuration
        Write-Host "[Agent operation] $label accepted: $operation"
        $complete=$false
        for ($attempt=0; $attempt -lt 60; $attempt++) {
            $operationState=Invoke-Fabric "/operations/$operation"
            Write-SetupOperationHeartbeat $Configuration $ConfigurationPath $pending $operationState.status $timer ($attempt+1) $label
            if ($operationState.status -eq 'Succeeded') { $complete=$true; break }
            if ($operationState.status -in @('Failed','Cancelled')) { throw "Agent operation $operation failed. Inspect and reconcile the pending operation; no write was replayed." }
            Start-Sleep -Seconds 5
        }
        if (-not $complete) { throw "Agent operation $operation is not confirmed complete. Inspect the same operation before retrying." }
        Write-SetupOperationHeartbeat $Configuration $ConfigurationPath $pending FetchingResult $timer ($attempt+1) $label
        $result=Invoke-Fabric "/operations/$operation/result"
    } elseif ($status -notin @(200,201,204)) { throw 'Agent write did not return a confirmed completion status; reconcile the pending operation.' }
    $Configuration.Deployment.Remove($JournalKey)
    Save-SafeConfiguration $ConfigurationPath $Configuration
    Write-Host "[Agent operation] $label confirmed in $([Math]::Round($timer.Elapsed.TotalSeconds,1))s."
    return $result
}

function Get-AgentTree {
    param([string]$SourcePath,[string]$RootId='',[string]$ParentPath='',[int]$Depth=0,
        [Collections.Generic.HashSet[string]]$Seen=[Collections.Generic.HashSet[string]]::new(),
        [Diagnostics.Stopwatch]$Timer=[Diagnostics.Stopwatch]::StartNew(),[hashtable]$Statistics=@{Requests=0;Objects=0;NextReport=20})
    if ($Depth -eq 0) { Write-Host "[Agent schema] Starting full $(if ($SourcePath.Contains('/staging/')) {'staging'} else {'published'}) discovery." }
    if ($Depth -gt 8 -or $Seen.Count -gt 2000) { throw 'Agent schema exceeded its traversal limit.' }
    $path="$SourcePath/elements"
    if ($RootId) { $path+="?rootId=$([Uri]::EscapeDataString($RootId))" }
    foreach ($element in @(Get-AgentCollection $path -Statistics $Statistics)) {
        if (-not $element.id -or -not $Seen.Add($element.id)) { throw 'Agent schema contains a missing or repeated element ID.' }
        $name="$ParentPath/$($element.displayName)"
        $Statistics.Objects++
        [pscustomobject]@{ Element=$element; Path=$name }
        if ($element.hasSubElements) { Get-AgentTree $SourcePath $element.id $name ($Depth+1) $Seen $Timer $Statistics }
        if ($Statistics.Requests -ge $Statistics.NextReport) {
            Write-Host "[Agent schema] $($Statistics.Requests) requests, $($Statistics.Objects) objects, $([Math]::Round($Timer.Elapsed.TotalSeconds,1))s elapsed."
            $Statistics.NextReport=$Statistics.Requests+20
        }
    }
    if ($Depth -eq 0) { Write-Host "[Agent schema] Complete: $($Statistics.Requests) requests, $($Statistics.Objects) objects in $([Math]::Round($Timer.Elapsed.TotalSeconds,1))s." }
}

function Assert-AgentSource {
    param($Source,[hashtable]$Configuration)
    if ($Source.type -ne 'FabricItem' -or $Source.fabricItemType -ne 'SQLDatabase' -or
        $Source.itemReference.referenceType -ne 'ById' -or
        $Source.itemReference.itemId -ne $Configuration.Deployment.ManagementDatabaseId -or
        $Source.itemReference.workspaceId -ne $Configuration.App.ManagementWorkspaceId) {
        throw 'Agent source must reference the pinned logical SQLDatabase item, never its analytics endpoint or another source. Reconcile manually; no source was deleted.'
    }
}

function Assert-AgentSelection {
    param([object[]]$Tree,[hashtable]$Schema,[switch]$RequireSelected,
        [ValidateSet('analytics','platform_analytics')][string]$SchemaName='analytics')
    $expected=@{}
    $byPath=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    foreach ($node in $Tree) {
        if ($byPath.ContainsKey($node.Path)) { $byPath[$node.Path]=@($byPath[$node.Path]) + @($node) }
        else { $byPath[$node.Path]=@($node) }
    }
    foreach ($view in $Schema.Keys) {
        $expected["/Schemas/$SchemaName/Views/$view"]='View'
        foreach ($column in $Schema[$view]) { $expected["/Schemas/$SchemaName/Views/$view/$column"]='Column' }
    }
    foreach ($node in $Tree) {
        $element=$node.Element
        $parts=$node.Path.Split('/')
        if ($parts.Length -gt 5 -and $node.Path.StartsWith("/Schemas/$SchemaName/Views/",[StringComparison]::Ordinal) -and
            $Schema.ContainsKey($parts[4]) -and -not $expected.ContainsKey($node.Path)) {
            throw 'An approved view has an unreviewed column. Update the reviewed source schema before selecting or publishing it.'
        }

        if ($element.isSelected -and -not $expected.ContainsKey($node.Path)) {
            $parentPath=$node.Path.Substring(0,$node.Path.LastIndexOf('/'))
            $parent=@(if ($byPath.ContainsKey($parentPath)) { $byPath[$parentPath] })
            # Fabric retains leaf flags beneath explicitly deselected SQL objects.
            $dormantLeaf=$element.type -in @('Column','FunctionParameter','FunctionReturnValue') -and
                $parent.Count -eq 1 -and $parent[0].Element.type -in @('Table','View','Function') -and
                (Get-AgentField $parent[0].Element 'selectionState') -ceq 'None' -and
                $parent[0].Element.isSelected -is [bool] -and -not $parent[0].Element.isSelected
            if (-not $dormantLeaf) {
                throw 'Agent contains an unexpected selected object. Review staging/published scope explicitly; no selection was silently removed.'
            }
        }
        if ($expected.ContainsKey($node.Path) -and ($element.type -ne $expected[$node.Path] -or $element.state -ne 'Available')) {
            throw 'An approved agent view/column is unavailable or has an unexpected type. Check source binding, replication and SQL security.'
        }
    }
    foreach ($path in $expected.Keys) {
        $found=@(if ($byPath.ContainsKey($path)) { $byPath[$path] })
        if ($found.Count -ne 1 -or ($RequireSelected -and -not $found[0].Element.isSelected)) {
            throw "Approved agent element missing or unselected: $path"
        }
    }
}

function Assert-PlatformAgentIsolation {
    param([hashtable]$Configuration)
    $app=$Configuration.App
    foreach ($key in @('PlatformAgentWorkspaceId','PlatformAgentClientId','PlatformAgentObjectId','PlatformAgentSecretName',
        'PlatformAnalyticsReaderGroupId','PlatformAnalyticsReaderGroupName')) {
        if (-not $app[$key]) { throw "Complete dedicated platform analytics setup: missing $key." }
    }
    if ($app.PlatformAgentWorkspaceId -in @($app.ManagementWorkspaceId,$app['AgentWorkspaceId']) -or
        $app.PlatformAgentClientId -in @($app['WebClientId'],$app['RuntimeManagedIdentityClientId'],$app['ProvisioningManagedIdentityClientId']) -or
        $app.PlatformAnalyticsReaderGroupId -eq $app['AnalyticsReaderGroupId'] -or
        $app.PlatformAnalyticsReaderGroupName -eq $app['AnalyticsReaderGroupName'] -or
        $app.PlatformAgentSecretName -in @($app['WebClientSecretName'],$app['SessionSecretName'])) {
        throw 'Platform agent workspace, reader group, principal and credential must be separate from tenant agents and broad application identities.'
    }
    $principal=Invoke-Graph "/servicePrincipals/$($app.PlatformAgentObjectId)?`$select=id,appId"
    if ($principal.id -ne $app.PlatformAgentObjectId -or $principal.appId -ne $app.PlatformAgentClientId) {
        throw 'Dedicated platform service principal/client pins do not match.'
    }
    # Graph v1.0 /members omits service principals; its documented expand path includes them.
    $group=Invoke-Graph "/groups/$($app.PlatformAnalyticsReaderGroupId)?`$expand=members(`$select=id)&`$select=id,displayName,securityEnabled"
    $members=@(Get-AgentField $group 'members')
    if (-not $group.securityEnabled -or $group.displayName -cne $app.PlatformAnalyticsReaderGroupName -or
        $members.Count -ne 1 -or $members[0].id -ne $app.PlatformAgentObjectId -or
        (Get-AgentField $group 'members@odata.nextLink') -or (Get-AgentField $group '@odata.nextLink')) {
        throw 'Platform analytics reader group must contain only the dedicated service principal, with no nested group or other member.'
    }
    $roles=@(Get-AgentCollection "/workspaces/$($app.PlatformAgentWorkspaceId)/roleAssignments")
    $own=@($roles | Where-Object { $_.principal.id -eq $app.PlatformAgentObjectId })
    if ($own.Count -ne 1 -or $own[0].principal.type -ne 'ServicePrincipal' -or $own[0].role -ne 'Contributor' -or
        @($roles | Where-Object { $_.principal.id -ne $app.PlatformAgentObjectId -and $_.principal.type -ne 'User' }).Count) {
        throw 'Protected platform agent workspace requires the dedicated Contributor and explicit human operators only; no tenant principal, other application or workspace group is allowed.'
    }
    if ($app['PlatformDataAgentId'] -and $app.PlatformDataAgentId -eq $app['TenantDataAgentId']) {
        throw 'The platform agent cannot reuse the shared tenant agent.'
    }
}

function Assert-AgentGuidance {
    param([string]$BasePath,$Source,[string]$Instructions,[object[]]$Examples)
    $settings=Invoke-Fabric "$BasePath/settings"
    $expected=$Instructions.Replace("`r`n","`n").Trim()
    if (([string]$settings.aiInstructions).Replace("`r`n","`n").Trim() -cne $expected -or
        ([string]$Source.instructions).Replace("`r`n","`n").Trim() -cne $expected) {
        throw 'Agent/source instructions differ from the reviewed package. Stage and explicitly publish the intended version.'
    }
    $actual=@(Get-AgentCollection "$BasePath/datasources/$($Source.id)/fewshots")
    if ($actual.Count -ne $Examples.Count) { throw 'Agent examples differ from the reviewed package; reconcile extra or missing examples explicitly.' }
    foreach ($example in $Examples) {
        $match=@($actual | Where-Object question -CEQ $example.question)
        if ($match.Count -ne 1 -or $match[0].query -cne $example.query) { throw 'Agent example SQL differs from the reviewed package.' }
    }
}
