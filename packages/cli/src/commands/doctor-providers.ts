import {
  installedProviders,
  noDefaultProviderMessage,
  MAINTAINED_PROVIDER_IDS,
  isMaintainedProvider,
  type ProviderRegistry,
} from '@archon/provider-contract';
import { getRegistration, providerRegistry } from '@archon/providers';
import type { IAgentProvider } from '@archon/providers';
import { PluginRemoteError } from '@archon/provider-contract/plugin';
import { isProviderReceipt } from '@archon/plugin-manifest';
import { scanReceipts } from '@archon/plugin-manifest/store';
import { getPluginsPath, BUNDLED_VERSION, BUNDLED_IS_BINARY } from '@archon/paths';
import type { MergedConfig } from '@archon/core';
import type { CredentialStatus } from '@archon/provider-contract';
import { loadMergedConfig, type CheckResult } from './doctor-check';
import type { ProviderDiagnosticSelections } from './doctor-workflow-providers';

async function loadInstalledProviderInventory() {
  const { receipts, broken } = await scanReceipts(getPluginsPath());
  return {
    versions: new Map(
      receipts
        .filter(isProviderReceipt)
        .map(receipt => [receipt.descriptor.id, receipt.descriptor.version])
    ),
    notices: broken.map(entry => entry.message),
  };
}

export async function checkInstalledProviders(
  registry: ProviderRegistry = providerRegistry,
  loadInventory: () => Promise<{
    versions: ReadonlyMap<string, string>;
    notices: readonly string[];
  }> = loadInstalledProviderInventory,
  allowEmptyProviderInventory = false
): Promise<CheckResult> {
  const label = 'Installed providers';
  try {
    const { versions, notices } = await loadInventory();
    const installed = installedProviders(registry);
    const unavailable = [
      ...new Set([
        ...notices,
        ...[...MAINTAINED_PROVIDER_IDS, ...versions.keys()]
          .map(id => registry.unavailable?.(id))
          .filter((reason): reason is string => reason !== undefined),
      ]),
    ];
    if (allowEmptyProviderInventory && registry.list().length === 0 && unavailable.length === 0)
      return { label, status: 'skip', message: 'Discovered workflows need no provider' };
    const lines = installed.map(provider => {
      const version =
        !BUNDLED_IS_BINARY && isMaintainedProvider(provider.id)
          ? BUNDLED_VERSION
          : (versions.get(provider.id) ??
            (provider.builtIn ? BUNDLED_VERSION : 'version not reported'));
      return `${provider.id} (${version})`;
    });
    // Only deprecated bundled providers remain: they can still run when configured, so
    // the missing selection is a warning rather than a failure.
    const status =
      registry.list().length === 0 || unavailable.length > 0
        ? 'fail'
        : installed.length > 0
          ? 'pass'
          : 'warn';
    return {
      label,
      status,
      message: [
        installed.length > 0 ? lines.join(', ') : noDefaultProviderMessage(registry),
        ...unavailable,
        ...(installed.length > 0 && unavailable.length === 0
          ? []
          : [
              'Adding a provider connects Archon to your agent CLI or SDK; it does not install that CLI.',
            ]),
      ].join('\n    '),
    };
  } catch (error) {
    return {
      label,
      status: 'fail',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

type ProviderSelection = Pick<MergedConfig, 'assistants'> &
  Partial<Pick<MergedConfig, 'assistant'>>;

/** The default assistant, or an `assistants.<id>` entry with settings in it. */
function selectsProvider(config: ProviderSelection, id: string): boolean {
  return config.assistant === id || Object.keys(config.assistants[id] ?? {}).length > 0;
}

export async function checkProviderDiagnostics(
  id: string,
  provider?: Pick<IAgentProvider, 'diagnose'>,
  load: () => Promise<ProviderSelection> = () => loadMergedConfig(process.cwd()),
  signal: AbortSignal = AbortSignal.timeout(20_000),
  selections?: ProviderDiagnosticSelections,
  loadCredentialStatus: (
    vendor: string | undefined
  ) => Promise<CredentialStatus | undefined> = loadArchonCredentialStatus
): Promise<CheckResult[]> {
  const label = `${id} diagnostics`;
  try {
    if (selections !== undefined && !selections.has(id))
      return [{ label, status: 'skip', message: 'present but unused' }];
    let config: ProviderSelection | undefined;
    if (!provider) {
      const registration = getRegistration(id);
      // Without selections, a deprecated provider stays bundled whether or not anyone
      // uses it, so only setup-level selection justifies checking its runtime. With
      // selections, the map above is authoritative across every model surface.
      if (selections === undefined && registration.deprecationNotice) {
        config = await load().catch(() => undefined);
        if (!config || !selectsProvider(config, id)) return [];
      }
      // The factory, not getAgentProvider: a diagnostic is not a run, so it must not
      // report the deprecation notice the Provider support check already shows.
      provider = registration.factory();
    }
    if (!provider.diagnose) return [{ label, status: 'skip', message: 'no diagnostics hook' }];
    config ??= await load();
    const models = selections?.get(id) ?? [undefined];
    const checks: CheckResult[] = [];
    for (const model of models) {
      const assistantConfig =
        model === undefined ? config.assistants[id] : { ...config.assistants[id], model };
      const diagnostics: Awaited<
        ReturnType<NonNullable<Pick<IAgentProvider, 'diagnose'>['diagnose']>>
      > = await provider.diagnose({ assistantConfig, signal });
      checks.push(
        ...diagnostics.checks.map(check => {
          const status: CheckResult['status'] = check.status === 'ok' ? 'pass' : check.status;
          return {
            label: `${id}: ${check.label}`,
            status,
            message: `${check.message}${check.remedy ? ` Remedy: ${check.remedy}` : ''}`,
          };
        })
      );
      const registration = providerRegistry.get(id);
      const vendor =
        registration?.credentials.kind === 'static'
          ? registration.credentials.vendorFor(model)
          : undefined;
      const storedCredential = await loadCredentialStatus(vendor).catch(() => undefined);
      if (storedCredential?.state !== 'usable') continue;
      const credentialIndex = diagnostics.checks.findIndex(
        check => check.id === `${id}-credentials`
      );
      const credentialCheck = diagnostics.checks[credentialIndex];
      if (!credentialCheck) continue;
      checks[credentialIndex] = {
        label: `${id}: ${credentialCheck.label}`,
        status: 'pass',
        message: 'uses the credential connected in Archon',
      };
    }
    return checks;
  } catch (error) {
    if (error instanceof PluginRemoteError && error.code === -32601)
      return [{ label, status: 'skip', message: 'no diagnostics hook' }];
    return [
      { label, status: 'fail', message: error instanceof Error ? error.message : String(error) },
    ];
  }
}

async function loadArchonCredentialStatus(
  vendor: string | undefined
): Promise<CredentialStatus | undefined> {
  if (!vendor) return undefined;
  const cliId = process.env.ARCHON_USER_ID || process.env.USER || process.env.USERNAME;
  if (!cliId) return undefined;
  const { loadProviderDeps } = await import('./doctor-connected-providers');
  const deps = await loadProviderDeps();
  const user = await deps.findOrCreateUserByPlatformIdentity('cli', cliId, cliId);
  return await deps.getStoredCredentialStatus(user.id, vendor);
}
