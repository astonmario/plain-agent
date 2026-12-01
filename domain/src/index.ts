/**
 * Agent Core 统一导出
 */

export { PlainAgent } from './agent';
export type { AgentTurnResult } from './agent';
export { agentLoop } from './loop';
export { callLLM, streamLLM, ToolCallAccumulator } from './llm';
export { SQLiteStorage, MemoryStorage } from './storage';
export {
  getBuiltinTools,
  readFileTool,
  writeFileTool,
  bashTool,
  setSessionPreferencesTool,
} from './tools';
export {
  detectFormatter,
  runFormatter,
  observeWrite,
  runPostEdit,
  resolvePostEditConfig,
  clearFormatterCache,
} from './tools/post-edit';
export type {
  PostEditConfig,
  ResolvedPostEditConfig,
  FormatterPick,
  FormatterOutcome,
  WriteExpectation,
  Observation,
  PostEditResult,
} from './tools/post-edit';
export {
  webFetchTool,
  webSearchTool,
  browserUseTool,
  askQuestionTool,
  useSkillTool,
  createSkillTool,
} from './tools';
export {
  loadMcpTools,
  loadProjectMcp,
  closeIdleConnections,
  resetPool,
  poolStats,
} from './mcp';
export { applyProxyConfig } from './proxy';
export {
  registerInteraction,
  unregisterInteraction,
  submitInteractionAnswer,
  pendingInteractionCount,
  hasPendingInteraction,
} from './interactions';
export {
  discoverSkills,
  skillsCatalogPrompt,
  globalSkillsDir,
  projectSkillsDir,
  SKILL_NAME_RE,
  listUserSkills,
  readUserSkill,
  createUserSkill,
  updateUserSkill,
  deleteUserSkill,
} from './skills';
export {
  GitHubSkillDiscovery,
  LocalSkillIndex,
  CompositeSkillDiscovery,
  createSkillDiscovery,
  installRemoteSkill,
} from './skill-discovery';
export { HistoryManager, estimateTokens } from './history-manager';
export { BackgroundJobService } from './jobs/service';
export type { PendingJobResult } from './jobs/service';
export {
  formatTokenCount,
  formatUsagePercent,
  formatUsageBadge,
} from './usage-format';
export {
  mergeSessionPreferences,
  renderPreferencesPrompt,
  describePreferences,
  hasPreferences,
} from './session-preferences';
export type {
  SessionPreferences,
  SessionTone,
  SessionLanguage,
  SessionDepth,
  SessionPreferenceKey,
} from './session-preferences';
export { AnchorManager } from './anchor';
export { CompressionTrigger } from './compression-trigger';
export { DEFAULT_SYSTEM_PROMPT } from './prompt';
export {
  buildSystemPrompt,
  composeSystemPrompt,
  collectEnvironment,
  renderEnvironmentBlock,
  resolvePromptSections,
  ENVIRONMENT_SECTION_TITLE,
} from './prompt-context';
export type { EnvironmentSnapshot, BuildPromptOptions } from './prompt-context';
export { SubagentRuntime, getSubagentTools } from './subagent';
export { createRuntime, stampEvent, RuntimeHost, MetricsRegistry, metrics } from './runtime';
export type { AgentRuntime, RuntimeSubmitOptions, EventMetaState } from './runtime';
export type { MetricLabels, MetricType } from './runtime';
export {
  Span,
  Tracer,
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
} from './runtime';
export type { SpanRecord, SpanSink, SpanStatus, TracerOptions } from './runtime';
export type { RuntimeHostOptions, RuntimeEvent, StreamFrame } from './runtime';
export { ReplayError, ReplaySession, describeToolCall } from './runtime';
export type {
  ReplayDiff,
  ReplayDiffKind,
  ReplayOptions,
  ReplayResult,
  ReplayStep,
  ReplayToolCallStep,
  ReplayToolMode,
} from './runtime';
export { PathGuard, PathViolationError } from './tools/path-guard';
export type { PathPolicy } from './tools/path-guard';
export {
  CONTAINER_WORKDIR,
  ContainerExecutor,
  DEFAULT_CONTAINER_IMAGE,
  LocalProcessExecutor,
  OSResourceMonitor,
  SandboxViolationError,
  buildContainerArgs,
  buildSandboxEnv,
  createSandboxExecutor,
  detectContainerRuntime,
  hostOf,
  isNetworkAllowed,
  networkDenialMessage,
  resolveSandboxCwd,
  sandboxPolicyFor,
  summarizeTree,
  toPathPolicy,
  withinRoots,
} from './executor';
export type {
  ContainerExecutorOptions,
  ContainerRuntime,
  CreateExecutorOptions,
  ExecRequest,
  ExecResult,
  Executor,
  ResourceMonitor,
  ResourceMonitorFactory,
  ResourceSample,
  SandboxLimits,
  SandboxPermissionMode,
  SandboxPolicy,
} from './executor';
export {
  MemoryTaskStore,
  SQLiteTaskStore,
  TaskOrchestrator,
  collectGitEvidence,
  runVerificationCheck,
  runVerificationFlow,
  resumeVerificationFlow,
  DurableProcessTracker,
  observeTaskProcesses,
  ApprovalRequiredError,
  isApprovalRequiredError,
  describeApproval,
  WakeupCoordinator,
  wakeupPriority,
  TaskStoreQueue,
  WorkerPool,
  WorkerRegistry,
  DEFAULT_WORKER_TTL_MS,
  isWorkerAlive,
  ChildWaitRequiredError,
  isChildWaitRequiredError,
  computeLLMRequestHash,
  snapshotMessages,
} from './tasks';
export type { LLMCallRecord, LLMCallResponse } from './tasks';
export {
  discoverProjectChecks,
  clearProjectChecksCache,
  runVerification,
  formatVerificationReport,
  summarizeReport,
  resolveVerificationConfig,
  verificationLogDir,
  isDocsOnly,
} from './verify';
export type {
  ProjectChecks,
  DiscoverOptions,
  VerifyReport,
  VerifyCheckReport,
  RunVerificationOptions,
  ResolvedVerificationConfig,
} from './verify';

export type {
  AgentConfig,
  AgentEvent,
  AgentLoopResult,
  ChatMessage,
  LLMConfig,
  Tool,
  ToolSchema,
  ToolContext,
  ToolMeta,
  SessionStorage,
  Session,
  PersistedJob,
  PermissionMode,
  HistoryManagementConfig,
  InteractionQuestion,
  SkillEntry,
  InteractiveVerificationConfig,
  PromptSection,
  PromptContextConfig,
} from './types';

export type { HistoryConfig } from './history-manager';
export type { ConversationAnchor, AnchorSnapshot, AnchorCoverage } from './anchor';
export type { EvidenceEntry, EvidenceKind } from './evidence';
export type { SessionHealth } from './compression-trigger';
export type { SkillCrudResult } from './skills';
export type {
  RemoteSkill,
  RemoteSkillDetail,
  SkillSearchResult,
  SearchOptions,
  SkillDiscoveryClient,
  SkillInstallOptions,
  SkillInstallResult,
} from './skill-discovery';
export type {
  McpServerConfig,
  StdioServerConfig,
  SseServerConfig,
  McpManager,
} from './mcp';
export type {
  SubagentRequest,
  SubagentResult,
  SubagentStatus,
  SubagentRuntime as ISubagentRuntime,
  ToolPolicy,
} from './subagent';
export type {
  TaskStore,
  TaskRecord,
  TaskEventRecord,
  TaskCheckpoint,
  TaskCheckpointPhase,
  TaskCheckpointAction,
  TaskStatus,
  TaskOrchestratorConfig,
  TaskRecoveryResult,
  TaskRunOptions,
  TaskVerificationPolicy,
  TaskVerificationRecord,
  VerificationCheck,
  VerificationCheckOutcome,
  VerificationCheckRecord,
  VerificationCheckSeed,
  VerificationCheckStatus,
  VerificationFlowDeps,
  VerificationFlowResult,
  VerificationStatus,
  VerificationCheckRunner,
  VerificationRunContext,
  TaskProcessRecord,
  TaskProcessIntent,
  TaskProcessStatus,
  TaskProcessObservation,
  ProcessWakeResult,
  TaskApprovalRecord,
  TaskApprovalRequest,
  ApprovalStatus,
  ApprovalKind,
  ApprovalDecision,
  TaskLease,
  WorkQueue,
  ClaimOptions,
  NackOptions,
  WorkerRecord,
  WorkerCapabilities,
  WorkerRegistration,
  WorkerHeartbeatPatch,
  WorkerPoolOptions,
  WorkerRegistryOptions,
} from './tasks';
