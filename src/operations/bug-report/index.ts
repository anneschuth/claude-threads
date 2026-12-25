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
  // Types
  type RecentEvent,
  type ErrorContext,
  type BugReportContext,
  // Event tracking
  trackEvent,
  getRecentEvents,
  // Sanitization
  sanitizePath,
  sanitizeText,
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
