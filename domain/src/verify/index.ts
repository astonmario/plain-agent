/**
 * 交互式验证（写完就验）
 *
 * 用法：
 *   const { root, checks } = discoverProjectChecks(workspaceRoot);
 *   const report = await runVerification({ root, checks, signal, changedFiles });
 *   if (!report.passed) console.log(formatVerificationReport(report));
 */

export { discoverProjectChecks, clearProjectChecksCache } from './checks';
export type { ProjectChecks, DiscoverOptions } from './checks';
export { runVerification, summarizeReport, formatVerificationReport } from './run';
export type { VerifyReport, VerifyCheckReport, RunVerificationOptions } from './run';
export {
  resolveVerificationConfig,
  verificationLogDir,
  isDocsOnly,
} from './config';
export type { ResolvedVerificationConfig } from './config';
