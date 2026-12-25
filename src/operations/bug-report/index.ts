/**
 * Bug Report Module
 *
 * Re-exports all bug report functionality from the handler.
 */

export {
  // Screenshots
  selectScreenshots,
  saveScreenshots,
  withOmittedScreenshots,
  // Event tracking
  trackEvent,
  // Context collection
  collectBugReportContext,
  // Issue formatting
  generateIssueTitle,
  formatIssueBody,
  formatBugPreview,
  // Issue creation
  checkGitHubCli,
  inspectBugReportTarget,
  createGitHubIssue,
  type GhExec,
} from './handler.js';
