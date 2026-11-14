import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { resolveModel, writeRunAgentDir, type IraConfig, type ResolvedModel, type Role } from '../config.js';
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
}

export async function createRoleSession(env: AgentEnv, spec: SessionSpec): Promise<AgentSession> {
  const { cfg } = env;
  const think = cfg.thinking[spec.role];
  const model = env.modelRuntime.getModel(env.model.provider, env.model.id)!;

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 3 },
    thinkingBudgets: { minimal: think.budget, low: think.budget, medium: think.budget, high: think.budget },
  });

  const loader = new DefaultResourceLoader({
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
