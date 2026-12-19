import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, clearConfigCache } from '@archon/core';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, providerRegistry, registerProvider } from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { registerCommunityProviders } from '@archon/providers/in-process';
import { descriptor } from '@archon/providers/claude/descriptor';
import type { CheckResult } from './doctor-check';
import { checkInstalledProviders } from './doctor-providers';
import { checkWorkflows } from './doctor-workflow-providers';

const hostCheck = async (): Promise<CheckResult> => ({
  label: 'Host check',
  status: 'skip',
  message: 'isolated from workflow-provider acceptance tests',
});
mock.module('./doctor-database', () => ({ checkDatabase: hostCheck }));
mock.module('./doctor-folder-project', () => ({ checkFolderProject: hostCheck }));
const connectedProviders = await import('./doctor-connected-providers');
mock.module('./doctor-connected-providers', () => ({
  ...connectedProviders,
  checkConnectedProviders: hostCheck,
}));
mock.module('./doctor-install', () => ({
  checkWorkspaceWritable: hostCheck,
  checkBundledDefaults: hostCheck,
  checkTelemetry: hostCheck,
}));
mock.module('./doctor-skill', () => ({ checkArchonSkill: hostCheck }));
mock.module('./doctor-platforms', () => ({
  checkGitHubApp: hostCheck,
  checkSlack: hostCheck,
  checkTelegram: hostCheck,
}));
const providerChecks = await import('./doctor-providers');
let useRealProviderDiagnostics = false;
const realCheckProviderDiagnostics = providerChecks.checkProviderDiagnostics;
mock.module('./doctor-providers', () => ({
  ...providerChecks,
  checkProviderDiagnostics: (...args: Parameters<typeof realCheckProviderDiagnostics>) =>
    useRealProviderDiagnostics ? realCheckProviderDiagnostics(...args) : [],
}));
const { doctorCommand } = await import('./doctor');

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let root: string;
let project: string;
let output: ReturnType<typeof spyOn<Console, 'log'>>;
const configText = 'defaults:\n  loadDefaultWorkflows: false\n  loadDefaultCommands: false\n';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-doctor-workflows-'));
  project = join(root, 'project');
  await mkdir(join(project, '.archon/workflows'), { recursive: true });
  process.env.ARCHON_HOME = join(root, 'home');
  process.env.DEFAULT_AI_ASSISTANT = '';
  process.env.LOG_LEVEL = 'silent';
  process.chdir(project);
  setPlatformPolicies([]);
  clearRegistry();
  clearConfigCache();
  registerBuiltinProviders();
  registerCommunityProviders();
  await writeFile(join(project, '.archon/config.yaml'), configText);
  output = spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  output.mockRestore();
  clearRegistry();
  clearConfigCache();
  process.chdir(savedCwd);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  await removeTempTree(root);
});

async function workflow(body: string, prefix = '', global = false) {
  const folder = global ? join(root, 'home/workflows') : join(project, '.archon/workflows');
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, 'probe.yaml'),
    `name: probe\ndescription: Doctor fixture\n${prefix}nodes:\n${body}`
  );
}

async function focusedDoctor() {
  const checks = await checkWorkflows();
  output.mockClear();
  const exit = await doctorCommand();
  return { ...checks, exit, printed: output.mock.calls.flat().join('\n') };
}

test('missing default fails with the remedy; explicit provider scopes remain supported', async () => {
  expect((await loadConfig(project)).assistant).toBeUndefined();
  for (const body of [
    '  - id: ai\n    prompt: hello\n',
    '  - id: group\n    loop_group:\n      max_iterations: 1\n      until: done\n      nodes:\n        - id: ai\n          prompt: hello\n',
    '  - id: gate\n    approval:\n      message: Review\n      on_reject:\n        prompt: revise\n        max_attempts: 1\n',
  ]) {
    await workflow(body);
    const result = await focusedDoctor();
    expect(result.providers.status).toBe('fail');
    expect(result.exit).toBe(1);
    expect(result.providers.message).toContain('probe');
    expect(output.mock.calls.flat().join('\n')).toContain('archon ai default <provider>');
    expect(output.mock.calls.flat().join('\n')).toContain('archon setup');
    expect(output.mock.calls.flat().join('\n')).toContain('✗ Workflow providers: probe');
  }
  await rm(join(project, '.archon/workflows/probe.yaml'));
  await workflow('  - id: ai\n    prompt: hello\n', '', true);
  expect((await focusedDoctor()).exit).toBe(1);
  await rm(join(root, 'home/workflows/probe.yaml'));
  for (const [body, prefix, extraConfig] of [
    ['  - id: ai\n    provider: codex\n    prompt: hello\n', '', ''],
    ['  - id: ai\n    prompt: hello\n', 'provider: codex\n', ''],
    [
      '  - id: ai\n    model: large\n    prompt: hello\n',
      '',
      'tiers:\n  large:\n    provider: codex\n    model: gpt-5.5\n',
    ],
  ]) {
    await writeFile(join(project, '.archon/config.yaml'), configText + extraConfig);
    await workflow(body, prefix);
    const result = await focusedDoctor();
    expect(result.providers.status).toBe('pass');
    expect(result.allowEmptyProviderInventory).toBe(false);
    expect(result.exit).toBe(0);
  }
});

test('script and bash workflows, or no workflows, pass with no providers; broken inventory still fails', async () => {
  clearRegistry();
  for (const body of [
    '  - id: shell\n    bash: "true"\n  - id: code\n    script: console.log(1)\n    runtime: bun\n',
    undefined,
  ]) {
    if (body) await workflow(body);
    else await rm(join(project, '.archon/workflows/probe.yaml'));
    const result = await focusedDoctor();
    expect(result.providers.status).toBe('pass');
    expect(result.exit).toBe(0);
    expect(result.allowEmptyProviderInventory).toBe(true);
    expect(output.mock.calls.flat().join('\n')).toContain(
      '○ Installed providers: Discovered workflows need no provider'
    );
    const broken = await checkInstalledProviders(
      providerRegistry,
      async () => ({
        versions: new Map(),
        notices: ['broken provider receipt'],
      }),
      result.allowEmptyProviderInventory
    );
    expect(broken.status).toBe('fail');
    const unavailable = await checkInstalledProviders(
      {
        ...providerRegistry,
        unavailable: id => (id === 'codex' ? 'codex plugin unavailable' : undefined),
      },
      async () => ({ versions: new Map(), notices: [] }),
      result.allowEmptyProviderInventory
    );
    expect(unavailable.status).toBe('fail');
  }
});

test('a workflow file that does not load fails Workflow files with or without a default provider', async () => {
  const expectBrokenFile = (result: Awaited<ReturnType<typeof focusedDoctor>>) => {
    expect(result.files.status).toBe('fail');
    expect(result.exit).toBe(1);
    expect(result.allowEmptyProviderInventory).toBe(false);
    expect(result.printed).toContain('✗ Workflow files: probe.yaml');
  };
  clearRegistry();
  await workflow('  - id: invalid\n');
  const withoutDefault = await focusedDoctor();
  expectBrokenFile(withoutDefault);
  expect(withoutDefault.providers.status).toBe('skip');

  registerProvider({
    id: 'fixture',
    displayName: 'Fixture',
    builtIn: false,
    capabilities: descriptor.capabilities,
    credentials: { kind: 'static', specs: [], vendorFor: () => undefined },
    parseConfig: raw => raw,
    factory: () => ({
      checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
      getType: () => 'fixture',
      getCapabilities: () => descriptor.capabilities,
      async *sendQuery() {
        throw new Error('unused');
      },
    }),
  });
  for (const extra of ['defaultAssistant: fixture\n', '']) {
    await writeFile(join(project, '.archon/config.yaml'), configText + extra);
    expect((await loadConfig(project)).assistant).toBe('fixture');
    await workflow('  - id: shell\n    bash: "true"\n');
    const loads = await focusedDoctor();
    expect(loads.files.status).toBe('pass');
    expect(loads.providers.status).toBe('skip');
    expect(loads.exit).toBe(0);
    expect(loads.printed).toContain('fixture: not checked');
    await workflow('  - id: invalid\n');
    const withDefault = await focusedDoctor();
    expectBrokenFile(withDefault);
    expect(withDefault.providers.status).toBe('skip');
  }
});

test('provider selections use the run resolver across every selection surface', async () => {
  for (const [, text, expected] of [
    ['default assistant', `${configText}assistant: pi\n`, new Set([undefined])],
    [
      'assistant config',
      `${configText}assistant: codex\nassistants:\n  pi:\n    model: pi/model\n`,
      new Set(['pi/model']),
    ],
    [
      'tier',
      `${configText}assistant: codex\ntiers:\n  large:\n    provider: pi\n    model: pi/model\n`,
      new Set(['pi/model']),
    ],
    [
      'alias',
      `${configText}assistant: codex\naliases:\n  '@pi':\n    provider: pi\n    model: pi/model\n`,
      new Set(['pi/model']),
    ],
  ] as const) {
    await writeFile(join(project, '.archon/config.yaml'), text);
    clearConfigCache();
    await workflow('  - id: ai\n    prompt: hello\n');
    const result = await checkWorkflows();
    expect(result.providerSelections?.get('pi')).toEqual(expected);
  }
  await writeFile(join(project, '.archon/config.yaml'), configText);
  clearConfigCache();
  for (const body of [
    '  - id: ai\n    provider: pi\n    prompt: hello\n',
    '  - id: ai\n    provider: pi\n    model: pi/model\n    prompt: hello\n',
  ]) {
    await workflow(body);
    const result = await checkWorkflows();
    expect(result.providerSelections?.get('pi')).toEqual(
      new Set(body.includes('model:') ? ['pi/model'] : [undefined])
    );
    expect(result.providers.status).toBe('pass');
  }
  await workflow('  - id: ai\n    provider: codex\n    prompt: hello\n');
  const unused = await checkWorkflows();
  expect(unused.providerSelections?.has('pi')).toBe(false);
  expect(unused.providerSelections?.get('codex')).toEqual(new Set([undefined]));
});

test('normal doctor wiring skips Pi when Codex alone is selected', async () => {
  useRealProviderDiagnostics = true;
  process.env.CODEX_API_KEY = 'fake-scratch';
  try {
    await writeFile(join(project, '.archon/config.yaml'), `${configText}assistant: codex\n`);
    clearConfigCache();
    const result = await focusedDoctor();
    expect(result.providerSelections?.has('pi')).toBe(false);
    expect(result.exit).toBe(0);
    expect(result.printed).toContain('pi diagnostics: present but unused');
  } finally {
    useRealProviderDiagnostics = false;
  }
});

test('normal doctor wiring fails selected Pi without backend credentials', async () => {
  useRealProviderDiagnostics = true;
  const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousGeminiKey = process.env.GEMINI_API_KEY;
  process.env.PI_CODING_AGENT_DIR = join(root, 'pi-agent');
  delete process.env.GEMINI_API_KEY;
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  await writeFile(join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), '{}');
  try {
    for (const [, extraConfig, body] of [
      ['default assistant', 'assistant: pi\n', '  - id: ai\n    prompt: hello\n'],
      [
        'assistant config',
        'assistant: codex\nassistants:\n  pi:\n    model: google/gemini-2.5-pro\n',
        '  - id: ai\n    prompt: hello\n',
      ],
      [
        'tier',
        'assistant: codex\ntiers:\n  large:\n    provider: pi\n    model: google/gemini-2.5-pro\n',
        '  - id: ai\n    model: large\n    prompt: hello\n',
      ],
      [
        'alias',
        "assistant: codex\naliases:\n  '@pi':\n    provider: pi\n    model: google/gemini-2.5-pro\n",
        "  - id: ai\n    model: '@pi'\n    prompt: hello\n",
      ],
      [
        'node provider',
        'assistant: codex\n',
        '  - id: ai\n    provider: pi\n    model: google/gemini-2.5-pro\n    prompt: hello\n',
      ],
    ] as const) {
      await writeFile(join(project, '.archon/config.yaml'), configText + extraConfig);
      await workflow(body);
      clearConfigCache();
      const result = await focusedDoctor();
      expect(result.providerSelections?.get('pi')).toBeDefined();
      expect(result.exit).toBe(1);
      expect(result.printed).toMatch(
        /pi: Pi backend credentials:.*status: (not_connected|check_failed)/s
      );
      expect(result.printed).toContain('Remedy: Configure a Pi model and its backend credentials');
      expect(result.printed).not.toContain('pi diagnostics: present but unused');
    }
  } finally {
    if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
    if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGeminiKey;
    useRealProviderDiagnostics = false;
  }
});

test('incomplete workflow discovery keeps installed-provider diagnostics as fallback', async () => {
  useRealProviderDiagnostics = true;
  process.env.CODEX_API_KEY = 'fake-scratch';
  try {
    await writeFile(join(project, '.archon/config.yaml'), `${configText}assistant: codex\n`);
    await workflow('  - id: ai\n    provider: codex\n    prompt: hello\n');
    await rm(join(project, '.archon/workflows/probe.yaml'));
    await writeFile(join(project, '.archon/workflows/broken.yaml'), 'not workflow yaml: [\n');
    clearConfigCache();
    const result = await focusedDoctor();
    expect(result.files.status).toBe('fail');
    expect(result.exit).toBe(1);
    expect(result.printed).toContain('pi: Pi backend credentials');
    expect(result.printed).not.toContain('pi diagnostics: present but unused');
  } finally {
    useRealProviderDiagnostics = false;
  }
});

test('the source launcher resolves project-local provider selections', async () => {
  const launcher = join(root, 'source-launcher');
  const sourceRoot = join(savedCwd, '..', '..');
  const { scripts } = JSON.parse(await readFile(join(sourceRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  await mkdir(join(launcher, '.archon/workflows'), { recursive: true });
  await mkdir(join(launcher, 'packages'), { recursive: true });
  await symlink(join(sourceRoot, 'packages', 'cli'), join(launcher, 'packages', 'cli'));
  await writeFile(
    join(launcher, 'package.json'),
    JSON.stringify({ name: 'archon-source-launcher', private: true, scripts: { cli: scripts.cli } })
  );
  await writeFile(join(launcher, '.archon/config.yaml'), `${configText}assistant: codex\n`);
  await writeFile(
    join(launcher, '.archon/workflows/probe.yaml'),
    'name: probe\ndescription: Doctor fixture\nnodes:\n  - id: ai\n    provider: pi\n    prompt: hello\n'
  );
  const run = Bun.spawnSync({
    cmd: ['bun', 'run', 'cli', 'doctor'],
    cwd: launcher,
    env: {
      ...process.env,
      ARCHON_HOME: join(root, 'home'),
      CODEX_API_KEY: 'fake-scratch',
      LOG_LEVEL: 'silent',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const printed = `${run.stdout.toString()}${run.stderr.toString()}`;
  expect(run.exitCode).toBe(1);
  expect(printed).toContain('Pi provider requires a model');
  expect(printed).toContain('Remedy: Configure a Pi model and its backend credentials');
});
