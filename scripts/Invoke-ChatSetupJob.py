"""Run fixed chat setup checks inside Azure, without exporting credentials."""

import argparse
import base64
import json
from pathlib import Path
import socket
import subprocess
import sys
import time
import uuid

import paramiko


class AzureConsoleError(RuntimeError):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


REMOTE_JOB = r"""
const input = INPUT;
const {config,isProduction}=await import('./src/server/dist/config.js');
const {AzureServices}=await import('./src/server/dist/azure.js');
const {Database}=await import('./src/server/dist/db.js');
const {Repository}=await import('./src/server/dist/repository.js');
const {ClientSecretCredential}=await import('@azure/identity');
const {PlatformAnalytics,refreshPlatformSnapshot,readPlatformSnapshot}=await import('./src/server/dist/platform-analytics.js');
const {AnalyticsProvisioner,analyticsConnection}=await import('./src/server/dist/analytics-security.js');
const {initializePlatformAgentCredential}=await import('./src/server/dist/platform-agent-credential.js');
const {askFabricAgent}=await import('./src/server/dist/fabric-agent.js');
const {createHash,randomUUID}=await import('node:crypto');
let db,stage='Configuration',diagnostic;
const diagnosticIds=[];
const diagnosticRoot='/home/data/chat-setup-diagnostics';
const saveDiagnostic=async()=>{
  const {writeFile}=await import('node:fs/promises');
  await writeFile(`${diagnosticRoot}/${diagnostic.id}.json`,JSON.stringify(diagnostic),{mode:0o600});
};
const askWithEvidence=async(scope,expected,workspace,agent,token,secret,question)=>{
  const {mkdir,chmod,writeFile,lstat,readdir,unlink}=await import('node:fs/promises');
  await mkdir(diagnosticRoot,{recursive:true,mode:0o700});
  if(!(await lstat(diagnosticRoot)).isDirectory())fail('DiagnosticDirectoryInvalid');
  await chmod(diagnosticRoot,0o700);
  for(const name of await readdir(diagnosticRoot)) {
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/.test(name))continue;
    const path=`${diagnosticRoot}/${name}`,info=await lstat(path);
    if(info.isFile()&&info.mtimeMs<Date.now()-7*86400000)await unlink(path);
  }
  diagnostic={id:randomUUID(),createdAt:new Date().toISOString(),scope,expected,question,status:'Pending',answer:null};
  await writeFile(`${diagnosticRoot}/${diagnostic.id}.json`,JSON.stringify(diagnostic),{flag:'wx',mode:0o600});
  diagnosticIds.push(diagnostic.id);
  const answer=await askFabricAgent(workspace,agent,token,question);
  diagnostic.answer=answer.split(token).join('[REDACTED]').split(secret).join('[REDACTED]')
    .replace(/Bearer\s+\S+/gi,'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,'[REDACTED]');
  diagnostic.status='Responded';
  await saveDiagnostic();
  return answer;
};
const fail=code=>{throw Object.assign(new Error('Setup verification failed'),{code});};
try {
  if(!isProduction||!config.RuntimeManagedIdentityClientId||!config.ProvisioningManagedIdentityClientId||
     config.LocalSecretsPath||config.RuntimeManagedIdentityClientId===config.ProvisioningManagedIdentityClientId)
    fail('ProductionIdentitiesInvalid');
  for(const [key,value] of Object.entries(input.pins)) {
    if(!['TenantDataAgentId','PlatformDataAgentId'].includes(key)&&config[key]!==value)
      fail('ProductionConfigurationPending');
  }
  const c={...config,TenantDataAgentId:input.pins.TenantDataAgentId,PlatformDataAgentId:input.pins.PlatformDataAgentId};
  const azure=new AzureServices(c);
  if(input.job!=='Diagnostic'&&c.ManagementCapacityResourceId) {
    stage='ManagementCapacityReadiness';
    const capacity=await azure.capacityResource(c.ManagementCapacityResourceId);
    if(capacity.properties?.state==='Paused')fail('ManagementCapacityPaused');
    if(capacity.properties?.state!=='Active')fail('ManagementCapacityNotReady');
  }
  if(input.job==='Diagnostic') {
    const {readFile,lstat}=await import('node:fs/promises');
    if(!/^[a-f0-9-]{36}$/.test(input.diagnosticId))fail('DiagnosticIdInvalid');
    const path=`${diagnosticRoot}/${input.diagnosticId}.json`;
    const info=await lstat(path);
    if(!info.isFile()||info.size>65536)fail('DiagnosticTooLarge');
    const record=JSON.parse(await readFile(path,'utf8'));
    if(record.id!==input.diagnosticId)fail('DiagnosticIdInvalid');
    console.log(JSON.stringify({ok:true,job:input.job,diagnostic:record}));
  } else if(input.job==='Enabled') {
    stage='ServingProcessPins';
    const {readdir,readFile}=await import('node:fs/promises');
    let serving=false;
    for(const pid of await readdir('/proc')) {
      if(!/^\d+$/.test(pid)||Number(pid)===process.pid)continue;
      try {
        const args=(await readFile(`/proc/${pid}/cmdline`,'utf8')).split('\0');
        if(!args.some(a=>a==='src/server/dist/index.js'||a==='/home/site/wwwroot/src/server/dist/index.js')||args.includes('--initialize-secrets'))continue;
        const env=(await readFile(`/proc/${pid}/environ`,'utf8')).split('\0');
        if(['TenantDataAgentId','PlatformDataAgentId'].every(key=>env.includes(`App__${key}=${input.pins[key]}`)))serving=true;
      } catch {}
    }
    if(!serving)fail('ServingProcessPinsPending');
    stage='ServingProcessReadiness';
    let health;
    try {health=await fetch('http://127.0.0.1:'+config.Port+'/health/ready',{signal:AbortSignal.timeout(15000),redirect:'error'});}
    catch {fail('ServingProcessNotReady');}
    if(!health.ok)fail('ServingProcessNotReady');
    console.log(JSON.stringify({ok:true,job:input.job}));
  } else if(input.job==='Initialize') {
    await initializePlatformAgentCredential(c,input.applicationId,azure);
    db=new Database(azure);
    await refreshPlatformSnapshot(new Repository(db));
    console.log(JSON.stringify({ok:true,job:input.job}));
  } else {
    db=new Database(azure);
    const repo=new Repository(db);
    stage='SnapshotRefresh';
    const snapshot=await refreshPlatformSnapshot(repo);
    stage='PlatformPrincipalVerification';
    await new PlatformAnalytics(repo,azure).verify(snapshot);
    stage='TenantPrincipalVerification';
    const tenants=await db.read("SELECT Id,EmbeddingClientId,SecretName FROM app.Tenants WHERE EmbeddingClientId IS NOT NULL AND EmbeddingObjectId IS NOT NULL ORDER BY Id");
    if(tenants.length>1000)throw new Error('Setup verification limit exceeded');
    const verifier=new AnalyticsProvisioner(repo,azure,undefined);
    for(const tenant of tenants)await verifier.verify(tenant.Id);
    if(input.job==='Answers') {
      const readInteger=answer=>{
        let parsed;
        const payload=answer.trim().replace(/\s+File\(s\) [A-Za-z0-9][A-Za-z0-9._-]*\.csv(?:, [A-Za-z0-9][A-Za-z0-9._-]*\.csv)* were generated as a result of the query\.$/,'');
        try {parsed=JSON.parse(payload.replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''));}
        catch {fail('AgentAnswerJsonInvalid');}
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||Object.keys(parsed).length!==1||
           !Number.isSafeInteger(parsed.count)||parsed.count<0)fail('AgentAnswerShapeInvalid');
        return parsed.count;
      };
      stage='PlatformCredential';
      const platformSecret=await azure.secret(c.PlatformAgentSecretName);
      const platformCredential=new ClientSecretCredential(c.DirectoryTenantId,c.PlatformAgentClientId,platformSecret);
      const platformToken=await platformCredential.getToken('https://api.fabric.microsoft.com/.default');
      stage='PlatformAgentQuestion';
      const answer=await askWithEvidence('Platform',snapshot.tenantRows,c.PlatformAgentWorkspaceId,c.PlatformDataAgentId,platformToken.token,platformSecret,
        `Read-only deployment verification. Snapshot ${snapshot.snapshotId}, computed ${snapshot.computedAt}, covers ${snapshot.from} through ${snapshot.through}. Count all tenant inventory rows in platform_analytics.Tenants for that snapshot version. Coverage is not a question filter. Check the full snapshot row counts. Return only JSON {"count":integer}; no explanation or file reference.`);
      stage='PlatformAnswerValidation';
      if(readInteger(answer)!==snapshot.tenantRows)fail('PlatformAnswerMismatch');
      diagnostic.status='Verified';await saveDiagnostic();
      for(const tenant of tenants) {
        stage='TenantCredential';
        const tenantSecret=await azure.secret(tenant.SecretName);
        const credential=new ClientSecretCredential(c.DirectoryTenantId,tenant.EmbeddingClientId,tenantSecret);
        const pool=await analyticsConnection(c,credential);
        let expected;
        try {expected=Number((await pool.request().query('SELECT COUNT_BIG(*) AS count FROM analytics.Reports')).recordset[0].count);}
        finally {await pool.close();}
        const token=await credential.getToken('https://api.fabric.microsoft.com/.default');
        stage='TenantAgentQuestion';
        const tenantAnswer=await askWithEvidence('Tenant',expected,c.AgentWorkspaceId,c.TenantDataAgentId,token.token,tenantSecret,
          'Read-only deployment verification. How many current rows are in analytics.Reports for the authenticated tenant? Count all rows visible through RLS, not just published reports. Return only JSON {"count":integer}; no explanation or file reference.');
        stage='TenantAnswerValidation';
        if(readInteger(tenantAnswer)!==expected)fail('TenantAnswerMismatch');
        diagnostic.status='Verified';await saveDiagnostic();
      }
      stage='SnapshotRecheck';
      const current=await readPlatformSnapshot(repo);
      if(current.snapshotId.toLowerCase()!==snapshot.snapshotId.toLowerCase())fail('PlatformSnapshotChanged');
    }
    const tenantBinding=createHash('sha256').update(JSON.stringify(tenants.map(t=>[t.Id,t.EmbeddingClientId,t.SecretName]))).digest('hex');
    console.log(JSON.stringify({ok:true,job:input.job,tenantPrincipals:tenants.length,snapshotId:snapshot.snapshotId,tenantBinding,diagnosticIds,
      platformAnswerVerified:input.job==='Answers',tenantAnswersVerified:input.job==='Answers'?tenants.length:0}));
  }
} catch(e) {
  const errorCode=typeof e.code==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(e.code)?e.code:'ChatSetupJobFailed';
  if(diagnostic) {
    diagnostic.status='Failed';diagnostic.stage=stage;diagnostic.errorCode=errorCode;
    await saveDiagnostic().catch(()=>undefined);
  }
  console.log(JSON.stringify({ok:false,job:input.job,stage,errorCode,diagnosticId:diagnostic?.id}));
  process.exitCode=1;
} finally {await db?.close();}
"""

PIN_KEYS = (
    "DirectoryTenantId", "ManagementWorkspaceId", "AgentWorkspaceId",
    "AnalyticsReaderGroupId", "AnalyticsReaderGroupName", "AnalyticsEndpointId",
    "AnalyticsSqlServer", "AnalyticsSqlDatabase", "PlatformAgentWorkspaceId",
    "PlatformAgentClientId", "PlatformAgentObjectId", "PlatformAgentSecretName",
    "PlatformAnalyticsReaderGroupId", "PlatformAnalyticsReaderGroupName",
    "TenantDataAgentId", "PlatformDataAgentId",
)


def run_job(configuration, job, diagnostic_id=None):
    app, deployment = configuration["App"], configuration["Deployment"]
    subscription = str(uuid.UUID(app["SubscriptionId"]))
    application_id = str(uuid.UUID(deployment["PlatformAgentApplicationObjectId"]))
    resource_group, web_app = app["ResourceGroup"], deployment["WebAppName"]
    if any(not value or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789-" for c in value)
           for value in (resource_group, web_app)):
        raise ValueError("Invalid resource names")
    payload = {
        "job": job, "applicationId": application_id,
        "pins": {key: app.get(key, "") for key in PIN_KEYS},
    }
    if job == "Diagnostic":
        payload["diagnosticId"] = str(uuid.UUID(diagnostic_id))
    code = REMOTE_JOB.replace("INPUT", json.dumps(payload), 1)
    encoded = base64.b64encode(code.encode()).decode()
    command = ('bash -lc \'cd /home/site/wwwroot && NODE_ENV=production '
               'node --input-type=module -e "$(printf %s ' + encoded + ' | base64 -d)"\'')
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    process = subprocess.Popen(
        [sys.executable, "-IBm", "azure.cli", "webapp", "create-remote-connection",
         "--subscription", subscription, "--resource-group", resource_group,
         "--name", web_app, "--port", str(port), "--timeout", "900", "--only-show-errors"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    client = paramiko.SSHClient()
    # This loopback-only transport is created by the ARM-authenticated CLI process.
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        deadline = time.monotonic() + 90
        while True:
            if process.poll() is not None:
                raise AzureConsoleError("AzureTunnelStartupFailed")
            try:
                probe = socket.create_connection(("127.0.0.1", port), timeout=1)
                probe.close()
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise AzureConsoleError("AzureTunnelTimeout")
                time.sleep(1)
        client.connect("127.0.0.1", port=port, username="root", password="Docker!",
                       timeout=20, allow_agent=False, look_for_keys=False)
        if process.poll() is not None:
            raise AzureConsoleError("AzureTunnelOwnershipLost")
        _, stdout, stderr = client.exec_command(command, timeout=720)
        output = stdout.read(65537)
        if len(output) > 65536:
            raise RuntimeError("Unexpected job output size")
        stderr.read(4096)  # Do not expose production diagnostics or tokens.
        status = stdout.channel.recv_exit_status()
        result = json.loads(output.decode().strip())
        if result.get("job") != job or not isinstance(result.get("ok"), bool):
            raise RuntimeError("Invalid Azure job completion")
        print(json.dumps(result))
        return 0 if status == 0 and result["ok"] else 1
    finally:
        client.close()
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--configuration", required=True)
    parser.add_argument("--job", choices=("Initialize", "Verify", "Answers", "Enabled", "Diagnostic"), required=True)
    parser.add_argument("--diagnostic-id")
    args = parser.parse_args()
    try:
        configuration = json.loads(Path(args.configuration).read_text(encoding="utf-8-sig"))
        return run_job(configuration, args.job, args.diagnostic_id)
    except Exception as error:
        failure = {"ok": False, "job": args.job, "errorCode": "AzureConsoleJobUnconfirmed"}
        if isinstance(error, AzureConsoleError):
            failure.update(errorCode=error.code, remoteJobStarted=False)
        print(json.dumps(failure))
        return 1


if __name__ == "__main__":
    sys.exit(main())
