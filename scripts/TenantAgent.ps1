function Get-AgentField {
    param($Object,[string]$Name)
    if ($Object -is [Collections.IDictionary]) { return $Object[$Name] }
    if ($null -ne $Object -and $Object.PSObject.Properties[$Name]) { return $Object.$Name }
}

function Get-AgentCollection {
    param([string]$Path)
    $next=$Path
    for ($page=0; $page -lt 100; $page++) {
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
    param([hashtable]$Configuration,[string]$ConfigurationPath,[string]$Path,[string]$Method='POST',$Body)
    if ($Configuration.Deployment['PendingTenantAgentOperation']) {
        throw 'Reconcile PendingTenantAgentOperation before another agent write; uncertain writes are never replayed.'
    }
    $pending=@{ Path=$Path; Method=$Method; StartedAt=[DateTime]::UtcNow.ToString('o'); OperationId='' }
    $Configuration.Deployment.PendingTenantAgentOperation=$pending
    Save-SafeConfiguration $ConfigurationPath $Configuration
    $headers=@{}; $status=0
    try {
        $result=Invoke-RestMethod -Uri "https://api.fabric.microsoft.com/v1$Path" -Method $Method `
            -Headers @{Authorization="Bearer $(Get-ServiceToken 'https://api.fabric.microsoft.com')"} `
            -ContentType 'application/json' -Body ($Body | ConvertTo-Json -Depth 30 -Compress) `
            -ResponseHeadersVariable headers -StatusCodeVariable status -MaximumRedirection 0 -TimeoutSec 60 -ErrorAction Stop
    } catch { throw 'Agent write outcome is uncertain. Inspect PendingTenantAgentOperation and Fabric before an explicit retry; no write was replayed. Sensitive diagnostics were suppressed.' }
    if ($status -eq 202) {
        $operation=[Guid]::Parse([string](@($headers['x-ms-operation-id'])[0])).ToString()
        $pending.OperationId=$operation
        Save-SafeConfiguration $ConfigurationPath $Configuration
        Write-Host "Agent operation accepted: $operation"
        $complete=$false
        for ($attempt=0; $attempt -lt 60; $attempt++) {
            $operationState=Invoke-Fabric "/operations/$operation"
            if ($operationState.status -eq 'Succeeded') { $complete=$true; break }
            if ($operationState.status -in @('Failed','Cancelled')) { throw "Agent operation $operation failed. Inspect and reconcile the pending operation; no write was replayed." }
            Start-Sleep -Seconds 5
        }
        if (-not $complete) { throw "Agent operation $operation is not confirmed complete. Inspect the same operation before retrying." }
        $result=Invoke-Fabric "/operations/$operation/result"
    } elseif ($status -notin @(200,201,204)) { throw 'Agent write did not return a confirmed completion status; reconcile the pending operation.' }
    $Configuration.Deployment.Remove('PendingTenantAgentOperation')
    Save-SafeConfiguration $ConfigurationPath $Configuration
    return $result
}

function Get-AgentTree {
    param([string]$SourcePath,[string]$RootId='',[string]$ParentPath='',[int]$Depth=0,
        [Collections.Generic.HashSet[string]]$Seen=[Collections.Generic.HashSet[string]]::new())
    if ($Depth -gt 8 -or $Seen.Count -gt 2000) { throw 'Agent schema exceeded its traversal limit.' }
    $path="$SourcePath/elements"
    if ($RootId) { $path+="?rootId=$([Uri]::EscapeDataString($RootId))" }
    foreach ($element in @(Get-AgentCollection $path)) {
        if (-not $element.id -or -not $Seen.Add($element.id)) { throw 'Agent schema contains a missing or repeated element ID.' }
        $name="$ParentPath/$($element.displayName)"
        [pscustomobject]@{ Element=$element; Path=$name }
        if ($element.hasSubElements) { Get-AgentTree $SourcePath $element.id $name ($Depth+1) $Seen }
    }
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
    param([object[]]$Tree,[hashtable]$Schema,[switch]$RequireSelected)
    $expected=@{}
    foreach ($view in $Schema.Keys) {
        $expected["/Schemas/analytics/Views/$view"]='View'
        foreach ($column in $Schema[$view]) { $expected["/Schemas/analytics/Views/$view/$column"]='Column' }
    }
    foreach ($node in $Tree) {
        $element=$node.Element
        $parts=$node.Path.Split('/')
        if ($parts.Length -gt 5 -and $node.Path.StartsWith('/Schemas/analytics/Views/',[StringComparison]::Ordinal) -and
            $Schema.ContainsKey($parts[4]) -and -not $expected.ContainsKey($node.Path)) {
            throw 'An approved view has an unreviewed column. Update the reviewed source schema before selecting or publishing it.'
        }
        if ($element.isSelected -and -not $expected.ContainsKey($node.Path)) {
            throw 'Agent contains an unexpected selected object. Review staging/published scope explicitly; no selection was silently removed.'
        }
        if ($expected.ContainsKey($node.Path) -and ($element.type -ne $expected[$node.Path] -or $element.state -ne 'Available')) {
            throw 'An approved agent view/column is unavailable or has an unexpected type. Check source binding, replication and SQL security.'
        }
    }
    foreach ($path in $expected.Keys) {
        $found=@($Tree | Where-Object Path -CEQ $path)
        if ($found.Count -ne 1 -or ($RequireSelected -and -not $found[0].Element.isSelected)) {
            throw "Approved agent element missing or unselected: $path"
        }
    }
}

function Assert-AgentGuidance {
    param([string]$BasePath,$Source,[string]$Instructions,[object[]]$Examples)
    $settings=Invoke-Fabric "$BasePath/settings"
    if ($settings.aiInstructions -cne $Instructions -or $Source.instructions -cne $Instructions) {
        throw 'Agent/source instructions differ from the reviewed package. Stage and explicitly publish the intended version.'
    }
    $actual=@(Get-AgentCollection "$BasePath/datasources/$($Source.id)/fewshots")
    if ($actual.Count -ne $Examples.Count) { throw 'Agent examples differ from the reviewed package; reconcile extra or missing examples explicitly.' }
    foreach ($example in $Examples) {
        $match=@($actual | Where-Object question -CEQ $example.question)
        if ($match.Count -ne 1 -or $match[0].query -cne $example.query) { throw 'Agent example SQL differs from the reviewed package.' }
    }
}
