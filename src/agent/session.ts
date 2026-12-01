import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { resolveModel, writeRunAgentDir, type IraConfig, type ResolvedModel, type Role, type RoleThinking } from '../config.js';
import type { RunPaths } from '../run.js';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

/** Everything shared by all sessions of one run: model access via a run-local pi agent dir. */
export interface AgentEnv {
  cfg: IraConfig;
  model: ResolvedModel;
  modelRuntime: ModelRuntime;
  paths: RunPaths;
}

export async function createAgentEnv(cfg: IraConfig, paths: RunPaths): Promise<AgentEnv> {
  const model = resolveModel(cfg);
  writeRunAgentDir(paths.agentDir, model.provider);
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(paths.agentDir, 'auth.json'),
    modelsPath: path.join(paths.agentDir, 'models.json'),
    allowModelNetwork: false,
  });
  if (!modelRuntime.getModel(model.provider, model.id)) throw new Error(`Model ${model.provider}/${model.id} is not defined in ${path.join(paths.agentDir, 'models.json')}`);
  return { cfg, model, modelRuntime, paths };
}

export interface SessionSpec {
  role: Role;
  cwd: string;
  systemPrompt: string;
  /** Built-in / extension tool names (custom tools are added automatically). */
  tools: string[];
  customTools: ToolDefinition[];
  extensions: ExtensionFactory[];
  /** Load the web extension (web_search/web_fetch). Only those two tools are ever enabled from it. */
  web: boolean;
  /** Subdirectory name under .ira/sessions for this session's JSONL. */
  name: string;
  /** This session's thinking, instead of the role's (planner top-ups, `plannerTopupThinking`). */
  thinking?: RoleThinking;
}

type Guided = { name: string; promptGuidelines?: string[] };

const BUILTIN_TOOLS: Record<string, (cwd: string) => Guided> = {
  read: createReadToolDefinition,
  bash: createBashToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition,
};

/**
 * pi builds a "rules" section from every enabled tool's promptGuidelines, but leaves it out when a custom system
 * prompt is set, and IRA sets one for every role. So the tools' own guidance (pi's built-ins, the web extension)
 * is appended here, for the tools this session enables only. The tools stay the single source of that guidance;
 * IRA's role prompts carry only IRA policy. Deterministic for a role, so Splash's prefix cache is unaffected.
 */
export function withToolNotes(base: string, enabled: string[], defs: Guided[]): string {
  const byName = new Map(defs.map((d) => [d.name, d]));
  const seen = new Set<string>();
  const rules: string[] = [];
  for (const name of enabled) {
    for (const g of byName.get(name)?.promptGuidelines ?? []) {
      const rule = g.trim();
      if (rule && !seen.has(rule)) {
        seen.add(rule);
        rules.push(`- ${rule}`);
      }
    }
  }
  return rules.length ? `${base}\n\nTool notes (from the tools themselves)\n${rules.join('\n')}` : base;
}

/**
 * Why sessions would have no web tools, or undefined when they would have both. pi leaves out an extension it cannot load and says
 * so only in a list nobody reads: on Dec 1 a type declared twice (which Node and tsx accept) left a run's workers without web_search
 * and web_fetch. They read pages with curl, which no evidence counts, and the search check, which imports search.ts by itself, said "ok".
 */
export async function webToolsProblem(webExtension: string): Promise<string | undefined> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-web-'));
  const notLoaded = (why: unknown) => `the web extension does not load (${String(why).split('\n')[0].trim()})`;
  try {
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager: SettingsManager.inMemory({}),
      noExtensions: true,
      additionalExtensionPaths: [webExtension],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const { extensions, errors } = loader.getExtensions();
    if (errors.length) return notLoaded(errors[0].error);
    const missing = ['web_search', 'web_fetch'].filter((t) => !extensions.some((e) => e.tools.has(t)));
    return missing.length ? `the web extension has no ${missing.join(' and no ')}` : undefined;
  } catch (err: any) {
    return notLoaded(err?.message ?? err);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function createRoleSession(env: AgentEnv, spec: SessionSpec): Promise<AgentSession> {
  const { cfg } = env;
  const think = spec.thinking ?? cfg.thinking[spec.role];
  const model = env.modelRuntime.getModel(env.model.provider, env.model.id)!;

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 3 },
    thinkingBudgets: { minimal: think.budget, low: think.budget, medium: think.budget, high: think.budget },
  });

  const enabled = [...spec.tools, ...spec.customTools.map((t) => t.name)];
  const loader: DefaultResourceLoader = new DefaultResourceLoader({
    cwd: spec.cwd,
    agentDir: env.paths.agentDir,
    settingsManager,
    noExtensions: true, // no discovery: orca/herdr/etc. never load in unattended runs
    additionalExtensionPaths: spec.web ? [cfg.webExtension] : [],
    extensionFactories: spec.extensions,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true, // project instructions are injected explicitly into the run context
    systemPrompt: spec.systemPrompt,
    // Runs inside reload(), after the extensions are loaded, so their tools' guidelines are available here.
    systemPromptOverride: (base) =>
      withToolNotes(base ?? spec.systemPrompt, enabled, [
        ...Object.entries(BUILTIN_TOOLS).filter(([n]) => enabled.includes(n)).map(([, make]) => make(spec.cwd)),
        ...loader.getExtensions().extensions.flatMap((e) => [...e.tools.values()].map((r) => r.definition)),
        ...spec.customTools,
      ]),
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: spec.cwd,
    agentDir: env.paths.agentDir,
    modelRuntime: env.modelRuntime,
    model,
    thinkingLevel: think.level,
    tools: [...spec.tools, ...spec.customTools.map((t) => t.name)],
    customTools: spec.customTools,
    resourceLoader: loader,
    sessionManager: SessionManager.create(spec.cwd, path.join(env.paths.sessions, spec.name)),
    settingsManager,
  });
  return session;
}
