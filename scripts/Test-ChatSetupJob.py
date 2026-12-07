import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import subprocess
import types
import unittest
from unittest.mock import MagicMock, patch

sys.modules.setdefault("paramiko", types.SimpleNamespace(SSHClient=MagicMock(), AutoAddPolicy=MagicMock()))
spec = importlib.util.spec_from_file_location("chat_setup_job", Path(__file__).with_name("Invoke-ChatSetupJob.py"))
job = importlib.util.module_from_spec(spec)
spec.loader.exec_module(job)


class AzureConsoleJobTests(unittest.TestCase):
    def setUp(self):
        self.configuration = {
            "App": {"SubscriptionId": "11111111-1111-4111-8111-111111111111", "ResourceGroup": "test-rg"},
            "Deployment": {"WebAppName": "test-web", "PlatformAgentApplicationObjectId": "22222222-2222-4222-8222-222222222222"},
        }
        self.process = MagicMock()
        self.process.poll.return_value = None
        self.client = MagicMock()
        stdout, stderr = MagicMock(), MagicMock()
        stdout.read.return_value = b'{"ok":true,"job":"Verify","tenantPrincipals":0}'
        stdout.channel.recv_exit_status.return_value = 0
        stderr.read.return_value = b"private diagnostic"
        self.client.exec_command.return_value = (None, stdout, stderr)
        self.stdout = stdout
        self.reservation = MagicMock()
        self.reservation.__enter__.return_value = self.reservation
        self.reservation.getsockname.return_value = ("127.0.0.1", 12345)

    def run_mocked(self):
        with patch.object(job.subprocess, "Popen", return_value=self.process), \
                patch.object(job.paramiko, "SSHClient", return_value=self.client), \
                patch.object(job.socket, "socket", return_value=self.reservation), \
                patch.object(job.socket, "create_connection", return_value=MagicMock()), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            result = job.run_job(self.configuration, "Verify")
        return result, output.getvalue()

    def test_uses_owned_azure_tunnel_and_only_outputs_safe_completion(self):
        result, output = self.run_mocked()
        self.assertEqual(result, 0)
        self.assertTrue(json.loads(output)["ok"])
        self.assertNotIn("private diagnostic", output)
        self.client.connect.assert_called_once_with(
            "127.0.0.1", port=12345, username="root", password="Docker!",
            timeout=20, allow_agent=False, look_for_keys=False)
        self.client.close.assert_called_once()
        self.process.terminate.assert_called_once()

    def test_stops_owned_tunnel_on_invalid_output_without_exposing_diagnostics(self):
        self.stdout.read.return_value = b"private diagnostic"
        with self.assertRaises(json.JSONDecodeError):
            self.run_mocked()
        self.client.close.assert_called_once()
        self.process.terminate.assert_called_once()

    def test_does_not_connect_when_cli_tunnel_failed(self):
        self.process.poll.return_value = 1
        with self.assertRaises(job.AzureConsoleError) as error:
            self.run_mocked()
        self.assertEqual(error.exception.code, "AzureTunnelStartupFailed")
        self.client.connect.assert_not_called()
        self.process.terminate.assert_not_called()

    def test_rejects_an_unexpected_job_response(self):
        self.stdout.read.return_value = b'{"ok":true,"job":"Answers"}'
        with self.assertRaises(RuntimeError):
            self.run_mocked()
        self.process.terminate.assert_called_once()

    def test_rejects_command_injection_in_resource_names_before_launch(self):
        self.configuration["App"]["ResourceGroup"] = "test-rg;other-command"
        with patch.object(job.subprocess, "Popen") as launch, self.assertRaises(ValueError):
            job.run_job(self.configuration, "Verify")
        launch.assert_not_called()


class RemoteAnswerVerificationTests(unittest.TestCase):
    def run_answer(self, answer, *, changed_snapshot=False, agent_failure=False, management_state=None,
                   remote_job="Answers", serving_pins=False, readiness_ok=True):
        settings = json.dumps({"answer": answer, "changedSnapshot": changed_snapshot,
                               "agentFailure": agent_failure, "managementState": management_state,
                               "servingPins": serving_pins, "readinessOk": readiness_ok})
        payload = json.dumps({"job": remote_job, "pins": {
            "TenantDataAgentId": "test-tenant-agent", "PlatformDataAgentId": "test-platform-agent"}})
        remote = job.REMOTE_JOB.replace("INPUT", payload, 1).replace("await import(", "await load(")
        mocks = r"""
const settings=SETTINGS;
let questions=0;
const evidence=new Map();
const output=console.log;
console.log=value=>output(JSON.stringify({...JSON.parse(value),evidence:[...evidence.values()].map(JSON.parse)}));
const snapshot={snapshotId:'snapshot',tenantRows:0};
globalThis.fetch=async()=>({ok:settings.readinessOk});
const load=async path=>{
  if(path==='node:fs/promises')return {
    mkdir:async(_path,options)=>{if(options.mode!==0o700)throw new Error('Directory permissions');},
    chmod:async(_path,mode)=>{if(mode!==0o700)throw new Error('Directory permissions');},
    lstat:async()=>({isDirectory:()=>true}),
    readdir:async path=>path==='/proc'?[String(process.pid+1)]:[],
    readFile:async path=>path.endsWith('/cmdline')?'node\0src/server/dist/index.js\0':
      settings.servingPins?'App__TenantDataAgentId=test-tenant-agent\0App__PlatformDataAgentId=test-platform-agent\0':'',
    writeFile:async(path,data,options)=>{
      if(options.mode!==0o600)throw new Error('File permissions');
      evidence.set(path,data);
    }};
  if(path.endsWith('config.js'))return {config:{RuntimeManagedIdentityClientId:'runtime',ProvisioningManagedIdentityClientId:'provisioner',ManagementCapacityResourceId:settings.managementState?'test-capacity':''},isProduction:true};
  if(path.endsWith('azure.js'))return {AzureServices:class {
    async secret(){return 'private-test-secret';}
    async capacityResource(){return {properties:{state:settings.managementState}};}
  }};
  if(path.endsWith('db.js'))return {Database:class {async read(){return [];}async close(){}}};
  if(path.endsWith('repository.js'))return {Repository:class {}};
  if(path==='@azure/identity')return {ClientSecretCredential:class {async getToken(){return {token:'private-test-token'};}}};
  if(path.endsWith('platform-analytics.js'))return {
    PlatformAnalytics:class {async verify(){}},refreshPlatformSnapshot:async()=>snapshot,
    readPlatformSnapshot:async()=>({...snapshot,snapshotId:settings.changedSnapshot?'changed':'snapshot'})};
  if(path.endsWith('analytics-security.js'))return {AnalyticsProvisioner:class {}};
  if(path.endsWith('platform-agent-credential.js'))return {};
  if(path.endsWith('fabric-agent.js'))return {askFabricAgent:async()=>{
    if(++questions!==1)throw new Error('Question replayed');
    if(settings.agentFailure)throw Object.assign(new Error('private diagnostic'),{code:'AgentQueryFailed'});
    return settings.answer;
  }};
  return import(path);
};
""".replace("SETTINGS", settings, 1)
        result = subprocess.run(
            ["node", "--input-type=module", "-e", mocks + remote], capture_output=True, text=True, check=False)
        self.assertNotIn("private-test", result.stdout)
        self.assertNotIn("private diagnostic", result.stdout)
        self.assertEqual(result.stderr, "")
        return json.loads(result.stdout)

    def test_zero_tenant_platform_count_passes_without_claiming_tenant_answers(self):
        result = self.run_answer('{"count":0}')
        self.assertTrue(result["ok"])
        self.assertEqual(result["tenantPrincipals"], 0)
        self.assertEqual(result["tenantAnswersVerified"], 0)
        self.assertTrue(result["platformAnswerVerified"])

    def test_paused_management_capacity_stops_before_any_question(self):
        result = self.run_answer('{"count":0}', management_state="Paused")
        self.assertEqual(result["errorCode"], "ManagementCapacityPaused")
        self.assertEqual(result["stage"], "ManagementCapacityReadiness")
        self.assertEqual(result["evidence"], [])

    def test_enabled_requires_actual_serving_process_pins_and_readiness(self):
        for pins, ready, code, stage in (
                (False, True, "ServingProcessPinsPending", "ServingProcessPins"),
                (True, False, "ServingProcessNotReady", "ServingProcessReadiness")):
            with self.subTest(pins=pins, ready=ready):
                result = self.run_answer("", remote_job="Enabled", serving_pins=pins, readiness_ok=ready)
                self.assertEqual(result["errorCode"], code)
                self.assertEqual(result["stage"], stage)
                self.assertEqual(result["evidence"], [])
        self.assertTrue(self.run_answer("", remote_job="Enabled", serving_pins=True)["ok"])

    def test_invalid_json_is_distinguished_from_invalid_count_shape(self):
        for answer, code in (
                ("There are no tenant rows.", "AgentAnswerJsonInvalid"),
                ('{"count":null}', "AgentAnswerShapeInvalid"),
                ("null", "AgentAnswerShapeInvalid"),
                ('{"count":0,"explanation":"extra"}', "AgentAnswerShapeInvalid")):
            with self.subTest(answer=answer):
                result = self.run_answer(answer)
                self.assertEqual(result["errorCode"], code)
                self.assertEqual(result["stage"], "PlatformAnswerValidation")
                self.assertEqual(result["evidence"][0]["answer"], answer)
                self.assertEqual(result["evidence"][0]["status"], "Failed")

    def test_captured_answer_redacts_credential_values(self):
        result = self.run_answer("private-test-token private-test-secret Bearer example-token")
        self.assertEqual(result["evidence"][0]["answer"], "[REDACTED] [REDACTED] Bearer [REDACTED]")

    def test_generated_csv_notice_does_not_invalidate_a_verified_json_answer(self):
        for payload in ('{"count":0}', '```json\n{"count":0}\n```'):
            with self.subTest(payload=payload):
                result = self.run_answer(payload + "\n\nFile(s) snapshot-tenant-verification.csv were generated as a result of the query.")
                self.assertTrue(result["ok"])
                self.assertEqual(result["evidence"][0]["status"], "Verified")

    def test_attachment_notice_does_not_authorize_prose_extra_json_or_wrong_count(self):
        notice = "\n\nFile(s) snapshot-tenant-verification.csv were generated as a result of the query."
        for payload, code in (
                ('The count is zero. {"count":0}', "AgentAnswerJsonInvalid"),
                ('{"count":0} {"count":1}', "AgentAnswerJsonInvalid"),
                ('{"count":1}', "PlatformAnswerMismatch"),
                ('{"count":0}\nThe query failed.', "AgentAnswerJsonInvalid")):
            with self.subTest(payload=payload):
                result = self.run_answer(payload + notice)
                self.assertFalse(result["ok"])
                self.assertEqual(result["errorCode"], code)

    def test_sql_count_mismatch_is_not_accepted(self):
        result = self.run_answer('{"count":1}')
        self.assertEqual(result["errorCode"], "PlatformAnswerMismatch")
        self.assertEqual(result["stage"], "PlatformAnswerValidation")

    def test_snapshot_change_invalidates_an_otherwise_correct_answer(self):
        result = self.run_answer('{"count":0}', changed_snapshot=True)
        self.assertEqual(result["errorCode"], "PlatformSnapshotChanged")
        self.assertEqual(result["stage"], "SnapshotRecheck")

    def test_agent_failure_preserves_safe_code_and_question_stage(self):
        result = self.run_answer("", agent_failure=True)
        self.assertEqual(result["errorCode"], "AgentQueryFailed")
        self.assertEqual(result["stage"], "PlatformAgentQuestion")


if __name__ == "__main__":
    unittest.main()
