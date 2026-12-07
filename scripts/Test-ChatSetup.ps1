#requires -Version 7.0
$ErrorActionPreference='Stop'
. "$PSScriptRoot\Common.ps1"
$root=$script:RepositoryRoot
$fixture=Join-Path ([IO.Path]::GetTempPath()) "pbi-chat-setup-$([Guid]::NewGuid().ToString('N'))"
$scripts=Join-Path $fixture 'scripts'
New-Item -ItemType Directory -Path $scripts -Force | Out-Null
foreach ($file in @('Common.ps1','TenantAgent.ps1','ChatSetup.ps1','Setup.ps1')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $scripts
}
. (Join-Path $scripts 'Common.ps1')
. (Join-Path $scripts 'TenantAgent.ps1')
. (Join-Path $scripts 'ChatSetup.ps1')
$names=Get-DeploymentNames -NamePrefix pbitest
$template=@{
    App=@{
        SubscriptionId='11111111-1111-4111-8111-111111111111';DirectoryTenantId='22222222-2222-4222-8222-222222222222'
        ResourceGroup=$names.ResourceGroup;ManagementWorkspaceId='33333333-3333-4333-8333-333333333333'
        ManagementCapacityId='44444444-4444-4444-8444-444444444444';AgentWorkspaceId='55555555-5555-4555-8555-555555555555'
        AnalyticsReaderGroupId='66666666-6666-4666-8666-666666666666';AnalyticsReaderGroupName=$names.AnalyticsReaderGroupName
        AnalyticsEndpointId='77777777-7777-4777-8777-777777777777'
        PlatformAgentWorkspaceId='88888888-8888-4888-8888-888888888888';PlatformAgentClientId='99999999-9999-4999-8999-999999999999'
        PlatformAgentObjectId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';PlatformAnalyticsReaderGroupId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        PlatformAnalyticsReaderGroupName='pbitest-pbiembedded-platform-readers';PlatformAgentSecretName='pbitest-pbiembedded-platform-agent-secret'
        TenantDataAgentId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';PlatformDataAgentId='dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    }
    Deployment=@{}+$names
}
$template.Deployment.ManagementDatabaseId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
$template.Deployment.PlatformAgentApplicationObjectId='ffffffff-ffff-4fff-8fff-ffffffffffff'
$template.Deployment.ChatSetup=@{Version=1;BaseName=$names.BaseName;Phase='AwaitPermissions';PublishAgents=$true
    Steps=@{Prepared='test';Security='test';Initialize='test';TenantPublished='test';PlatformPublished='test'}}
$metadata="$fixture-state"
New-Item -ItemType Directory -Path $metadata | Out-Null
$file=Join-Path $metadata 'configuration.json'
$global:ChatSetupTest=@{Calls=@();Access=@();FailJob='';Writes=@();Preview=$false;Roles=@()}
function New-TestConfiguration { $template | ConvertTo-Json -Depth 20 | ConvertFrom-Json -AsHashtable }
function Assert-Test($Condition,[string]$Message) { if (-not $Condition) { throw $Message } }
function Assert-Rejected([scriptblock]$Action) {
    $rejected=$false;try { & $Action } catch { $rejected=$true }
    Assert-Test $rejected 'Expected the unsafe/incomplete setup to be rejected.'
}
function Reset-Access {
    $global:ChatSetupTest.Access=@(foreach ($id in @($template.App.AnalyticsReaderGroupId,$template.App.PlatformAnalyticsReaderGroupId)) {
        @{principal=@{id=$id;type='Group'};itemAccessDetails=@{permissions=@('Read');additionalPermissions=@()}}
    })
}
function Invoke-Fabric {
    param($Path)
    $global:ChatSetupTest.Calls+=,$Path
    if ($Path -like '/admin/*') { return @{accessDetails=$global:ChatSetupTest.Access} }
    if ($Path -like '*/staging/settings') { return @{experimental=@{enableExperimentalFeatures=$global:ChatSetupTest.Preview}} }
    if ($Path -like '/workspaces/*') { return @{capacityId=$template.App.ManagementCapacityId} }
    throw 'Unexpected mocked Fabric read.'
}
function Assert-PlatformAgentIsolation { $global:ChatSetupTest.Calls+=,'Isolation' }
function Invoke-NodeCommand { $global:ChatSetupTest.Calls+=,'Security' }
$realJob=(Get-Item Function:\Invoke-ChatSetupJob).ScriptBlock
function Invoke-ChatSetupJob {
    param($Configuration,$ConfigurationPath,$PythonPath,$Job)
    $global:ChatSetupTest.Calls+=,$Job
    if ($global:ChatSetupTest.FailJob -eq $Job) { throw 'Mock job failure' }
    $Configuration.Deployment.ChatSetup["${Job}Result"]=@{ok=$true;job=$Job;tenantPrincipals=0;snapshotId='stable';tenantBinding='stable'}
}
$realCloud=(Get-Item Function:\Set-ChatSetupCloudSettings).ScriptBlock
function Set-ChatSetupCloudSettings {
    param($Configuration,[switch]$Enable)
    Assert-Test $Enable 'The resume flow unexpectedly configured initial resources.'
    $global:ChatSetupTest.Calls+=,'Enable'
    if ($global:ChatSetupTest.FailJob -eq 'Enable') { throw 'Mock settings failure' }
}
$stub=@'
param($ConfigurationPath,$Scope,[switch]$IsolationVerified,[switch]$Publish,[switch]$VerifyOnly,[switch]$Confirm)
if (-not $VerifyOnly -and -not ($IsolationVerified -and $Publish)) { throw 'Publication was not explicitly gated.' }
$global:ChatSetupTest.Calls+=,"Published:$Scope"
'@
Set-Content -LiteralPath (Join-Path $scripts 'Initialize-TenantAgent.ps1') -Value $stub
try {
    $c=New-TestConfiguration
    $text=Get-ChatSetupPermissionInstructions $c $file
    foreach ($expected in @($c.App.DirectoryTenantId,$c.App.SubscriptionId,$c.App.AnalyticsReaderGroupId,
        $c.App.PlatformAnalyticsReaderGroupId,$c.App.AnalyticsReaderGroupName,$c.App.PlatformAnalyticsReaderGroupName,
        '/sqldatabases/','Read only','UNCHECKED','Do NOT choose the SQL analytics endpoint','two hours','-Phase Resume',
        'VERIFY is not proof','NOT enabled','safe to close')) {
        Assert-Test $text.Contains($expected) "Permission dialogue omitted: $expected"
    }
    $global:ChatSetupTest.FaultPath=$file
    function Set-Content {
        param($LiteralPath,$Encoding='utf8',[Parameter(ValueFromPipeline)]$Value)
        process {
            if ($LiteralPath -ceq $global:ChatSetupTest.FaultPath) {
                $global:ChatSetupTest.SaveAttempts++
                if ($global:ChatSetupTest.Faults -gt 0) {
                    $global:ChatSetupTest.Faults--
                    throw [IO.IOException]::new('Mock configuration write failure',$global:ChatSetupTest.FaultCode)
                }
            }
            Microsoft.PowerShell.Management\Set-Content -LiteralPath $LiteralPath -Encoding $Encoding -Value $Value
        }
    }
    $global:ChatSetupTest.SaveAttempts=0;$global:ChatSetupTest.Faults=1;$global:ChatSetupTest.FaultCode=[int]0x80070020
    Save-SafeConfiguration $file $c
    Assert-Test ($global:ChatSetupTest.SaveAttempts -eq 2) 'A transient checkpoint sharing violation was not recovered.'
    $global:ChatSetupTest.SaveAttempts=0;$global:ChatSetupTest.Faults=6
    Assert-Rejected { Save-SafeConfiguration $file $c }
    Assert-Test ($global:ChatSetupTest.SaveAttempts -eq 5) 'Persistent checkpoint sharing violations retried without a bound.'
    $global:ChatSetupTest.SaveAttempts=0;$global:ChatSetupTest.Faults=1;$global:ChatSetupTest.FaultCode=[int]0x80070005
    Assert-Rejected { Save-SafeConfiguration $file $c }
    Assert-Test ($global:ChatSetupTest.SaveAttempts -eq 1) 'A non-sharing checkpoint error was automatically retried.'
    $global:ChatSetupTest.FaultPath=''
    Reset-Access
    Assert-ChatSetupItemAccess $c
    foreach ($mutation in @('Missing','Duplicate','ReadData','ReadAll','Write','NonGroup')) {
        Reset-Access
        switch ($mutation) {
            Missing { $global:ChatSetupTest.Access=@($global:ChatSetupTest.Access[0]) }
            Duplicate { $global:ChatSetupTest.Access+=,$global:ChatSetupTest.Access[1] }
            ReadData { $global:ChatSetupTest.Access[0].itemAccessDetails.additionalPermissions=@('ReadData') }
            ReadAll { $global:ChatSetupTest.Access[1].itemAccessDetails.additionalPermissions=@('ReadAll') }
            Write { $global:ChatSetupTest.Access[1].itemAccessDetails.permissions+=,'Write' }
            NonGroup { $global:ChatSetupTest.Access[1].principal.type='ServicePrincipal' }
        }
        Assert-Rejected { Assert-ChatSetupItemAccess $c }
    }
    $global:ChatSetupTest.Access=@()
    $global:ChatSetupTest.Calls=@()
    Assert-Rejected { Resume-ChatSetup $c $file 'test-only' }
    Assert-Test (-not @($global:ChatSetupTest.Calls | Where-Object {$_ -in @('Initialize','Verify','Answers','Enable')}).Count) 'Missing permissions ran jobs or enabled chat.'

    Reset-Access
    $global:ChatSetupTest.FailJob='Verify';$global:ChatSetupTest.Calls=@()
    Assert-Rejected { Resume-ChatSetup $c $file 'test-only' }
    Assert-Test (-not ($global:ChatSetupTest.Calls -contains 'Enable')) 'Failed real-principal verification enabled chat.'
    $global:ChatSetupTest.FailJob='Answers';$global:ChatSetupTest.Calls=@()
    Assert-Rejected { Resume-ChatSetup $c $file 'test-only' }
    Assert-Test (-not ($global:ChatSetupTest.Calls -contains 'Enable')) 'Failed live answer comparison enabled chat.'
    $global:ChatSetupTest.FailJob='';$global:ChatSetupTest.Calls=@()
    Resume-ChatSetup $c $file 'test-only'
    Assert-Test ($c.Deployment.ChatSetup.Phase -eq 'Complete') 'Resume did not complete.'
    Assert-Test ([Array]::IndexOf($global:ChatSetupTest.Calls,'Enable') -gt [Array]::IndexOf($global:ChatSetupTest.Calls,'Answers')) 'Chat was enabled before answers were verified.'
    Assert-Test ($global:ChatSetupTest.Calls -contains 'Published:Tenant') 'Tenant publication was not verified.'
    Assert-Test ($global:ChatSetupTest.Calls -contains 'Published:Platform') 'Platform publication was not verified.'
    $global:ChatSetupTest.Calls=@()
    Resume-ChatSetup $c $file 'test-only'
    Assert-Test (-not ($global:ChatSetupTest.Calls -contains 'Answers')) 'A completed answer check was automatically replayed.'

    $c=New-TestConfiguration;$c.Deployment.ChatSetup.PublishAgents=$false
    $global:ChatSetupTest.Calls=@()
    Resume-ChatSetup $c $file 'test-only'
    Assert-Test ($c.Deployment.ChatSetup.Phase -eq 'ReadyToPublish') 'Missing publication approval was not preserved.'
    Assert-Test (-not ($global:ChatSetupTest.Calls -contains 'Answers') -and -not ($global:ChatSetupTest.Calls -contains 'Enable')) 'Agents were enabled without explicit publication approval.'

    foreach ($failure in @('Enable','Enabled')) {
        $c=New-TestConfiguration
        $global:ChatSetupTest.FailJob=$failure;$global:ChatSetupTest.Calls=@()
        Assert-Rejected { Resume-ChatSetup $c $file 'test-only' }
        Assert-Test ($c.Deployment.ChatSetup.Steps['Answers'] -and $c.Deployment.ChatSetup.Phase -ne 'Complete') 'Failed final enablement lost answer proof or claimed completion.'
        $global:ChatSetupTest.FailJob=''
        Resume-ChatSetup $c $file 'test-only'
        Assert-Test (@($global:ChatSetupTest.Calls | Where-Object {$_ -ceq 'Answers'}).Count -eq 1) 'Retrying final enablement resubmitted chat questions.'
    }
    $c.Deployment.ChatSetup.AnswersResult.snapshotId='changed'
    $global:ChatSetupTest.Calls=@()
    Assert-Rejected { Resume-ChatSetup $c $file 'test-only' }
    Assert-Test (-not ($global:ChatSetupTest.Calls -contains 'Enable')) 'Changed source proof enabled chat without fresh answer verification.'

    Set-Item Function:\Invoke-ChatSetupJob $realJob
    function Invoke-FakeAzurePython { $global:LASTEXITCODE=0; '{"ok":true,"job":"Verify","tenantPrincipals":0}' }
    $c=New-TestConfiguration;$c.Deployment.ChatSetup.PendingJob=@{Job='Answers'}
    Assert-Rejected { Invoke-ChatSetupJob $c $file 'Invoke-FakeAzurePython' Verify }
    Assert-Test ($c.Deployment.ChatSetup.PendingJob.Job -eq 'Answers') 'An uncertain question journal was discarded.'
    $c.Deployment.ChatSetup.PendingJob=@{Job='Initialize'}
    Assert-Rejected { Invoke-ChatSetupJob $c $file 'Invoke-FakeAzurePython' Verify }
    $c.Deployment.ChatSetup.PendingJob=@{Job='Verify'}
    Invoke-ChatSetupJob $c $file 'Invoke-FakeAzurePython' Verify
    Assert-Test (-not $c.Deployment.ChatSetup.ContainsKey('PendingJob')) 'A read-only verification could not safely resume.'

    function Start-Sleep { param($Seconds,$Milliseconds) }
    function Invoke-FakeRetryAzurePython {
        $global:ChatSetupTest.JobAttempts++
        if ($global:ChatSetupTest.JobAttempts -le $global:ChatSetupTest.JobFailures) {
            $global:LASTEXITCODE=1
            return (@{ok=$false;job=$global:ChatSetupTest.RetryJob;errorCode=$global:ChatSetupTest.RetryCode;
                stage='PlatformAnswerValidation';diagnosticId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'} | ConvertTo-Json -Compress)
        }
        $global:LASTEXITCODE=0
        return (@{ok=$true;job=$global:ChatSetupTest.RetryJob} | ConvertTo-Json -Compress)
    }
    $global:ChatSetupTest.RetryJob='Verify';$global:ChatSetupTest.RetryCode='ELOGIN'
    $global:ChatSetupTest.JobAttempts=0;$global:ChatSetupTest.JobFailures=1
    $c=New-TestConfiguration
    Invoke-ChatSetupJob $c $file 'Invoke-FakeRetryAzurePython' Verify
    Assert-Test ($global:ChatSetupTest.JobAttempts -eq 2 -and -not $c.Deployment.ChatSetup['PendingJob']) 'A transient principal-login failure did not receive its bounded safe recheck.'
    $global:ChatSetupTest.JobAttempts=0;$global:ChatSetupTest.JobFailures=3
    $c=New-TestConfiguration
    Assert-Rejected { Invoke-ChatSetupJob $c $file 'Invoke-FakeRetryAzurePython' Verify }
    Assert-Test ($global:ChatSetupTest.JobAttempts -eq 2 -and $c.Deployment.ChatSetup['PendingJob']) 'Persistent principal-login failures retried without a bound or lost their journal.'
    foreach ($job in @('Initialize','Answers','Verify')) {
        $global:ChatSetupTest.RetryJob=$job
        $global:ChatSetupTest.RetryCode=if ($job -eq 'Verify') { 'Forbidden' } else { 'ELOGIN' }
        $global:ChatSetupTest.JobAttempts=0
        $c=New-TestConfiguration
        Assert-Rejected { Invoke-ChatSetupJob $c $file 'Invoke-FakeRetryAzurePython' $job }
        Assert-Test ($global:ChatSetupTest.JobAttempts -eq 1) 'An initialization, question or non-readiness failure was automatically replayed.'
        $saved=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
        Assert-Test ($saved.Deployment.ChatSetup.LastJobFailure.Stage -ceq 'PlatformAnswerValidation' -and
            $saved.Deployment.ChatSetup.LastJobFailure.DiagnosticId -ceq 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' -and
            $saved.Deployment.ChatSetup.PendingJob.Job -ceq $job) 'Safe failure stage and diagnostic ID were not persisted alongside the uncertain job.'
    }
    foreach ($code in @('ServingProcessPinsPending','ServingProcessNotReady')) {
        $global:ChatSetupTest.RetryJob='Enabled';$global:ChatSetupTest.RetryCode=$code
        $global:ChatSetupTest.JobAttempts=0;$global:ChatSetupTest.JobFailures=1
        $c=New-TestConfiguration
        Invoke-ChatSetupJob $c $file 'Invoke-FakeRetryAzurePython' Enabled
        Assert-Test ($global:ChatSetupTest.JobAttempts -eq 2 -and -not $c.Deployment.ChatSetup['PendingJob']) 'Serving-process readiness did not receive its bounded read-only recheck.'
        $global:ChatSetupTest.JobAttempts=0;$global:ChatSetupTest.JobFailures=3
        $c=New-TestConfiguration
        Assert-Rejected { Invoke-ChatSetupJob $c $file 'Invoke-FakeRetryAzurePython' Enabled }
        Assert-Test ($global:ChatSetupTest.JobAttempts -eq 2 -and $c.Deployment.ChatSetup['PendingJob']) 'Serving-process retries were unbounded or discarded the pending journal.'
    }

    $cloudStub=(Get-Item Function:\Set-ChatSetupCloudSettings).ScriptBlock
    $azOriginal=(Get-Item Function:\Invoke-AzJson).ScriptBlock
    Set-Item Function:\Set-ChatSetupCloudSettings $realCloud
    $c=New-TestConfiguration;$c.App.AnalyticsSqlServer='test.datawarehouse.fabric.microsoft.com';$c.App.AnalyticsSqlDatabase='testdb'
    $global:ChatSetupTest.CloudSettings=@{}
    foreach ($entry in $c.App.GetEnumerator()) { $global:ChatSetupTest.CloudSettings["App__$($entry.Key)"]=[string]$entry.Value }
    $global:ChatSetupTest.CloudWrites=0
    function Invoke-AzJson {
        param([string[]]$Arguments)
        if (($Arguments[0..3] -join ' ') -ceq 'webapp config appsettings list') {
            return @($global:ChatSetupTest.CloudSettings.GetEnumerator() | ForEach-Object { @{name=$_.Key;value=$_.Value} })
        }
        if (($Arguments[0..3] -join ' ') -cne 'webapp config appsettings set') { throw 'Unexpected cloud settings command.' }
        $global:ChatSetupTest.CloudWrites++
        $index=[Array]::IndexOf($Arguments,'--settings')
        foreach ($entry in $Arguments[($index+1)..($Arguments.Length-1)]) {
            $pair=$entry.Split('=',2);$global:ChatSetupTest.CloudSettings[$pair[0]]=$pair[1]
        }
    }
    Set-ChatSetupCloudSettings $c -Enable
    Assert-Test ($global:ChatSetupTest.CloudWrites -eq 0) 'Already-confirmed cloud settings were rewritten, unnecessarily restarting the app.'
    $global:ChatSetupTest.CloudSettings['App__TenantDataAgentId']='changed'
    Set-ChatSetupCloudSettings $c -Enable
    Assert-Test ($global:ChatSetupTest.CloudWrites -eq 1 -and
        $global:ChatSetupTest.CloudSettings['App__TenantDataAgentId'] -ceq $c.App.TenantDataAgentId) 'Different cloud settings were not corrected and verified.'
    Set-Item Function:\Invoke-AzJson $azOriginal
    Set-Item Function:\Set-ChatSetupCloudSettings $cloudStub

    function Invoke-RestMethod {
        param($Uri,$Method,$Headers,$ContentType,$Body,$MaximumRedirection,$TimeoutSec,$ResponseHeadersVariable,$StatusCodeVariable)
        Assert-Test ($MaximumRedirection -eq 0 -and $TimeoutSec -eq 60) 'Setup writes lost bounded no-redirect transport.'
        $global:ChatSetupTest.Writes+=,@{Uri=$Uri;Body=($Body | ConvertFrom-Json -AsHashtable)}
        if ($global:ChatSetupTest.FailJob -eq 'Write') { throw 'sensitive diagnostic that must be suppressed' }
        Set-Variable -Name $StatusCodeVariable -Value 201 -Scope 1
        return @{id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}
    }
    function Get-ServiceToken { 'test-only-token' }
    $c=New-TestConfiguration;$global:ChatSetupTest.Writes=@()
    $null=Invoke-ChatSetupWrite $c $file Graph '/groups' @{displayName='test'}
    Assert-Test ([bool]$c.Deployment['PendingChatSetupOperation']) 'Create journal was cleared before the ID could be pinned.'
    Assert-Rejected { Invoke-ChatSetupWrite $c $file Graph '/groups' @{} }
    Assert-Test ($global:ChatSetupTest.Writes.Count -eq 1) 'An uncertain resource create was replayed.'
    Complete-ChatSetupWrite $c $file
    $global:ChatSetupTest.FailJob='Write'
    Assert-Rejected { Invoke-ChatSetupWrite $c $file Fabric '/workspaces' @{} }
    Assert-Test ([bool]$c.Deployment['PendingChatSetupOperation']) 'An ambiguous write lost its journal.'

    $c=New-TestConfiguration
    foreach ($key in @('PlatformAgentClientId','PlatformAgentObjectId','PlatformAnalyticsReaderGroupId','PlatformAnalyticsReaderGroupName','PlatformAgentWorkspaceId','PlatformAgentSecretName','PlatformDataAgentId')) {
        $c.App.Remove($key)
    }
    $c.Deployment.Remove('PlatformAgentApplicationObjectId')
    $global:ChatSetupTest.FailJob='';$global:ChatSetupTest.Writes=@();$global:ChatSetupTest.Roles=@()
    function Invoke-AzJson {
        param($Arguments)
        if ($Arguments[0] -eq 'ad') { return @{id='12345678-1234-4234-8234-123456781234'} }
        if ($Arguments[0] -eq 'identity') { return @{principalId='23456789-2345-4345-8345-234567892345'} }
        throw 'Unexpected resource provisioning Azure command.'
    }
    function Invoke-Graph {
        param($Path)
        if ($Path.Contains('?') -and ($Path.StartsWith('/applications?') -or $Path.StartsWith('/servicePrincipals?') -or $Path.StartsWith('/groups?'))) { return @{value=@()} }
        return @{id=$template.Deployment.PlatformAgentApplicationObjectId;appId=$template.App.PlatformAgentClientId}
    }
    function Get-AgentCollection {
        param($Path)
        if ($Path.EndsWith('/roleAssignments')) { return $global:ChatSetupTest.Roles }
        return @()
    }
    function Invoke-RestMethod {
        param($Uri,$Method,$Headers,$ContentType,$Body,$MaximumRedirection,$TimeoutSec,$ResponseHeadersVariable,$StatusCodeVariable)
        $bodyObject=$Body | ConvertFrom-Json -AsHashtable
        $global:ChatSetupTest.Writes+=,@{Uri=$Uri;Body=$bodyObject}
        Set-Variable -Name $StatusCodeVariable -Value 201 -Scope 1
        if ($Uri.EndsWith('/applications')) { return @{id=$template.Deployment.PlatformAgentApplicationObjectId;appId=$template.App.PlatformAgentClientId} }
        if ($Uri.EndsWith('/servicePrincipals')) { return @{id=$template.App.PlatformAgentObjectId} }
        if ($Uri.EndsWith('/groups')) { return @{id=$template.App.PlatformAnalyticsReaderGroupId} }
        if ($Uri.EndsWith('/workspaces')) { return @{id=$template.App.PlatformAgentWorkspaceId} }
        if ($Uri.EndsWith('/roleAssignments')) { $global:ChatSetupTest.Roles+=,$bodyObject;return }
        throw 'Unexpected resource creation request.'
    }
    Initialize-ChatSetupResources $c $file
    Assert-Test ($global:ChatSetupTest.Writes.Count -eq 5) 'Dedicated resource preparation did not create exactly the required resources.'
    $groupWrite=@($global:ChatSetupTest.Writes | Where-Object Uri -like '*/groups')[0]
    Assert-Test ($groupWrite.Body['members@odata.bind'].Count -eq 1 -and
        $groupWrite.Body['members@odata.bind'][0].EndsWith($template.App.PlatformAgentObjectId)) 'Platform group received an unintended principal.'
    $ownerWrite=@($global:ChatSetupTest.Writes | Where-Object Uri -like '*/applications')[0]
    Assert-Test ($ownerWrite.Body['owners@odata.bind'] -contains 'https://graph.microsoft.com/v1.0/directoryObjects/23456789-2345-4345-8345-234567892345') 'Provisioning identity did not own the dedicated application.'
    Assert-Test ($global:ChatSetupTest.Roles[0].role -eq 'Contributor') 'The platform principal was not limited to Contributor in its own workspace.'
    Initialize-ChatSetupResources $c $file
    Assert-Test ($global:ChatSetupTest.Writes.Count -eq 5) 'Prepared resources were duplicated on resume.'
    $c.App.PlatformAgentSecretName='existing-platform-secret'
    Initialize-ChatSetupResources $c $file
    Assert-Test ($c.App.PlatformAgentSecretName -ceq 'existing-platform-secret') 'Preparation silently replaced an existing credential name.'

    $c=New-TestConfiguration;$global:ChatSetupTest.Preview=$false;$global:ChatSetupTest.Writes=@()
    $stage=@{'$schema'='https://developer.microsoft.com/json-schemas/fabric/item/dataAgent/definition/stageConfiguration/1.0.0/schema.json'
        aiInstructions='reviewed instructions';experimental=@{otherSetting='preserve'}}
    $global:ChatSetupTest.Definition=@{definition=@{parts=@(
        @{path='Files/Config/draft/stage_config.json';payloadType='InlineBase64'
            payload=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($stage | ConvertTo-Json -Depth 10)))}
        @{path='preserved.json';payloadType='InlineBase64';payload='e30='}
    )}}
    function Invoke-AgentWrite {
        param($Configuration,$ConfigurationPath,$Path,$Method,$Body,$JournalKey)
        $global:ChatSetupTest.Writes+=,@{Path=$Path;Body=$Body}
        if ($Path.EndsWith('/getDefinition')) { return $global:ChatSetupTest.Definition }
        if ($Path.EndsWith('/updateDefinition')) { $global:ChatSetupTest.Preview=$true;return }
        throw 'Unexpected runtime mutation.'
    }
    Enable-ChatSetupPreview $c $file Platform
    $payload=$global:ChatSetupTest.Definition.definition.parts[0].payload
    $saved=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json -AsHashtable
    Assert-Test ($saved.experimental.enableExperimentalFeatures -eq $true -and $saved.experimental.otherSetting -eq 'preserve') 'Runtime update lost existing configuration.'
    Assert-Test ($saved.aiInstructions -eq 'reviewed instructions' -and $global:ChatSetupTest.Definition.definition.parts[1].payload -eq 'e30=') 'Runtime update changed unrelated definition parts.'
    Assert-Test (-not @($global:ChatSetupTest.Writes | Where-Object Path -like '*/staging/settings').Count) 'Runtime was changed through an undocumented settings PATCH.'

    $entryMocks=@'
function Get-ChatSetupPython { return 'mock-python' }
function Initialize-ChatSetupResources { $global:ChatSetupTest.Calls+=,'Resources' }
function Set-ChatSetupCloudSettings { $global:ChatSetupTest.Calls+=,'Pins' }
function Invoke-AzJson {
    return @{id=$global:ChatSetupTest.EntryApp.SubscriptionId;tenantId=$global:ChatSetupTest.EntryApp.DirectoryTenantId}
}
function Resume-ChatSetup {
    param($Configuration,$ConfigurationPath,$PythonPath)
    $global:ChatSetupTest.Calls+=,'Resume'
    $Configuration.Deployment.ChatSetup.Phase='Complete'
    Save-SafeConfiguration $ConfigurationPath $Configuration
}
'@
    Add-Content -LiteralPath (Join-Path $scripts 'ChatSetup.ps1') -Value $entryMocks
    $deployStub=@'
param($NamePrefix,$SolutionName,$Location,$ManagementCapacitySku,$AppServiceSku,$ConfigurationPath,
    $ServicePrincipalGroupId,[switch]$GrantGraphPermissions,[switch]$GrantAdminConsent,[switch]$Confirm)
. "$PSScriptRoot\Common.ps1"
$global:ChatSetupTest.Calls+=,'Deploy'
$c=Get-Content -LiteralPath $ConfigurationPath -Raw | ConvertFrom-Json -AsHashtable
$c.App=@{}+$global:ChatSetupTest.EntryApp
$c.Deployment=Get-DeploymentNames -NamePrefix $NamePrefix -SolutionName $SolutionName
$c.Deployment.ManagementDatabaseId=$global:ChatSetupTest.DatabaseId
Save-SafeConfiguration $ConfigurationPath $c
'@
    Set-Content -LiteralPath (Join-Path $scripts 'Deploy.ps1') -Value $deployStub
    Set-Content -LiteralPath (Join-Path $scripts 'Initialize-Analytics.ps1') -Value @'
param($ConfigurationPath,[switch]$ResourcesOnly,[switch]$GrantGraphPermissions,[switch]$Confirm)
if (-not $ResourcesOnly) { throw 'Prepare attempted SQL setup before the sharing checkpoint.' }
$global:ChatSetupTest.Calls+=,'Analytics'
'@
    $global:ChatSetupTest.EntryApp=@{}+$template.App
    $global:ChatSetupTest.DatabaseId=$template.Deployment.ManagementDatabaseId
    $entryFile=Join-Path $metadata 'entry-configuration.json'
    $entry=Join-Path $scripts 'Setup.ps1'
    $parameters=@{NamePrefix='pbitest';ConfigurationPath=$entryFile;NonInteractive=$true;Confirm=$false}
    $global:ChatSetupTest.Calls=@()
    $dialogue=(& $entry @parameters -Phase Prepare 6>&1 | Out-String)
    $prepared=Get-Content -LiteralPath $entryFile -Raw | ConvertFrom-Json -AsHashtable
    Assert-Test ($prepared.Deployment.ChatSetup.Phase -ceq 'AwaitPermissions' -and $dialogue.Contains('SETUP PAUSED')) 'Noninteractive Prepare did not persist and explain its pause.'
    Assert-Test (-not ($global:ChatSetupTest.Calls -contains 'Resume')) 'Prepare bypassed the permissions checkpoint.'
    $global:ChatSetupTest.Calls=@()
    $null=& $entry @parameters -Phase Prepare 6>&1
    Assert-Test (-not $global:ChatSetupTest.Calls.Count) 'Rerunning Prepare repeated deployment or resource setup.'
    Assert-Rejected { & $entry @parameters -Phase Prepare -ManagementCapacitySku F4 }
    Assert-Test (-not $global:ChatSetupTest.Calls.Count) 'Changed cost options repeated provisioning.'
    $prepared.Deployment.PendingChatSetupOperation=@{Service='Fabric';Path='/workspaces'}
    Save-SafeConfiguration $entryFile $prepared
    Assert-Rejected { & $entry @parameters -Phase Prepare }
    Assert-Test (-not $global:ChatSetupTest.Calls.Count) 'A pending create was replayed by Prepare.'
    $prepared.Deployment.Remove('PendingChatSetupOperation')
    Save-SafeConfiguration $entryFile $prepared
    $lease=[IO.File]::Open("$entryFile.chat-setup.lock",'Open','ReadWrite','None')
    try { Assert-Rejected { & $entry @parameters -Phase Resume } }
    finally { $lease.Dispose() }
    Assert-Test (-not $global:ChatSetupTest.Calls.Count) 'Concurrent setup entered Resume.'
    $null=& $entry @parameters -Phase Status 6>&1
    Assert-Test (-not $global:ChatSetupTest.Calls.Count) 'Status performed setup actions.'
    $null=& $entry @parameters -Phase Resume 6>&1
    $null=& $entry @parameters -Phase Resume 6>&1
    Assert-Test (@($global:ChatSetupTest.Calls | Where-Object {$_ -ceq 'Resume'}).Count -eq 1) 'The completed entry point replayed Resume.'
    Write-Host 'Phased setup permission instructions, strict ACL checks, resume gates, no uncertain replay, explicit publication and preserved Preview definition checks passed; no Azure requests were made.'
} finally {
    Remove-Variable -Name ChatSetupTest -Scope Global -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $fixture -Recurse -Force
    Remove-Item -LiteralPath $metadata -Recurse -Force
}
