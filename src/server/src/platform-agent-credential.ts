import { z } from "zod";
import { AzureServices, remoteJson } from "./azure.js";
import type { AppConfig } from "./config.js";
import { platformAnalyticsConfigured } from "./platform-analytics.js";

export async function initializePlatformAgentCredential(c: AppConfig, applicationObjectId: string,
  services?: Pick<AzureServices, "secretWriter" | "provisioner">) {
  try {
    z.uuid().parse(applicationObjectId);
    if (!platformAnalyticsConfigured(c) || c.LocalSecretsPath || !c.RuntimeManagedIdentityClientId ||
      !c.ProvisioningManagedIdentityClientId || c.RuntimeManagedIdentityClientId === c.ProvisioningManagedIdentityClientId ||
      !/^https:\/\/[a-z0-9-]+\.vault\.azure\.net\/?$/i.test(c.KeyVaultUri)) throw new Error("Invalid production configuration.");
    const azure = services ?? new AzureServices(c);
    try {
      const current = await azure.secretWriter.getSecret(c.PlatformAgentSecretName);
      if (!current.value || current.properties?.enabled === false ||
        (current.properties?.expiresOn && current.properties.expiresOn.getTime() <= Date.now())) throw new Error("Unhealthy existing credential.");
      return;
    } catch (error) {
      if ((error as { code?: string })?.code !== "SecretNotFound") throw error;
    }
    const token = await azure.provisioner.getToken("https://graph.microsoft.com/.default");
    if (!token) throw new Error("Provisioning identity unavailable.");
    const graph = (suffix: string, method = "GET", body?: unknown) =>
      remoteJson(`https://graph.microsoft.com/v1.0/applications/${applicationObjectId}${suffix}`, token.token, method, body);
    const application = z.object({ id: z.uuid(), appId: z.uuid() }).parse(await graph("?$select=id,appId"));
    if (application.id.toLowerCase() !== applicationObjectId.toLowerCase() ||
      application.appId.toLowerCase() !== c.PlatformAgentClientId.toLowerCase()) throw new Error("Application pin mismatch.");
    const expiresOn = new Date();
    expiresOn.setUTCMonth(expiresOn.getUTCMonth() + 6);
    const password = z.object({ keyId: z.uuid(), secretText: z.string().min(1) }).parse(await graph("/addPassword", "POST", {
      passwordCredential: { displayName: "Key Vault platform aggregate agent", endDateTime: expiresOn.toISOString() },
    }));
    try { await azure.secretWriter.setSecret(c.PlatformAgentSecretName, password.secretText, { expiresOn }); }
    catch {
      let current: Awaited<ReturnType<typeof azure.secretWriter.getSecret>> | undefined;
      try { current = await azure.secretWriter.getSecret(c.PlatformAgentSecretName); }
      catch (error) { if ((error as { code?: string })?.code !== "SecretNotFound") throw error; }
      if (current?.value !== password.secretText) {
        await graph("/removePassword", "POST", { keyId: password.keyId });
        throw new Error("Credential was not persisted.");
      }
    }
  } catch {
    throw new Error("Platform credential initialization was not confirmed. Inspect dedicated app ownership/credentials and Key Vault state before retrying; no secret values were returned.");
  }
}
